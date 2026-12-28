import { WS_METHODS } from "@t3tools/contracts/rpc";
import * as Option from "effect/Option";
import * as Predicate from "effect/Predicate";
import * as Schema from "effect/Schema";

import { canonicalJson } from "./HubWire.ts";

export const MIRRORED_BRANCHES = 100;

/** Where each saved value of a machine lives in `HubStore`. */
export const MIRROR_KEYS = {
  descriptor: "descriptor",
  config: "config",
  shell: "shell",
  threadVersions: "thread-versions",
  settingsBase: "settings-base",
  /** When the machine was last connected. */
  seen: "seen",
  thread: (threadId: string) => `thread:${threadId}`,
  history: (threadId: string, cursor: string) => `history:${threadId}:${cursor}`,
  /** The last value of a subscription that sends its whole state each time. */
  stream: (tag: string) => `stream-${tag}`,
  /** The first page of a project's branches, asked for as the branch picker does. */
  branches: (cwd: string) =>
    `rpc:${WS_METHODS.vcsListRefs}:${canonicalJson({ cwd, limit: MIRRORED_BRANCHES })}`,
  rpc: (tag: string, payload: unknown) => `rpc:${tag}:${canonicalJson(payload)}`,
} as const;

const Row = Schema.StructWithRest(Schema.Struct({ id: Schema.String }), [
  Schema.Record(Schema.String, Schema.Unknown),
]);
export type MirrorRow = typeof Row.Type;

/** A shell snapshot as sent, checked only as far as the hub reads it. */
const MirrorShell = Schema.StructWithRest(
  Schema.Struct({
    snapshotSequence: Schema.Number,
    projects: Schema.Array(Row),
    threads: Schema.Array(Row),
    archivedThreads: Schema.Array(Row),
  }),
  [Schema.Record(Schema.String, Schema.Unknown)],
);
export type MirrorShell = typeof MirrorShell.Type;
export const decodeMirrorShell = Schema.decodeUnknownOption(MirrorShell);
const decodeRow = Schema.decodeUnknownOption(Row);

const without = (rows: ReadonlyArray<MirrorRow>, id: unknown) =>
  rows.filter((row) => row.id !== id);
const upsert = (rows: ReadonlyArray<MirrorRow>, row: MirrorRow) => {
  const index = rows.findIndex((candidate) => candidate.id === row.id);
  return index === -1 ? [...rows, row] : rows.with(index, row);
};

const keepIdentity = (rows: ReadonlyArray<MirrorRow>, project: MirrorRow): MirrorRow => {
  const known = rows.find(({ id }) => id === project.id);
  return project.repositoryIdentity == null &&
    known?.repositoryIdentity != null &&
    known.workspaceRoot === project.workspaceRoot
    ? { ...project, repositoryIdentity: known.repositoryIdentity }
    : project;
};

/** Applies one item of a plain `subscribeShell` stream. Unknown items only move the cursor. */
export function applyShellItem(
  shell: MirrorShell | undefined,
  item: unknown,
): MirrorShell | undefined {
  if (!Predicate.isObject(item) || !("kind" in item)) return shell;
  if (item.kind === "snapshot" && "snapshot" in item) {
    const sent = Option.getOrUndefined(decodeMirrorShell(item.snapshot));
    if (sent === undefined || shell === undefined) return sent ?? shell;
    if (!("resolvedRepositoryIdentityRoots" in item)) {
      return {
        ...sent,
        projects: sent.projects.map((project) => keepIdentity(shell.projects, project)),
      };
    }
    // This one only carries repository identities; its thread list is empty.
    const resolved = Array.isArray(item.resolvedRepositoryIdentityRoots)
      ? new Set<unknown>(item.resolvedRepositoryIdentityRoots)
      : new Set<unknown>();
    return {
      ...shell,
      projects: shell.projects.map((project) => {
        const named = sent.projects.find(
          ({ id, workspaceRoot }) => id === project.id && workspaceRoot === project.workspaceRoot,
        );
        return named !== undefined &&
          (named.repositoryIdentity != null || resolved.has(project.workspaceRoot))
          ? { ...project, repositoryIdentity: named.repositoryIdentity }
          : project;
      }),
    };
  }
  if (shell === undefined || !("sequence" in item) || typeof item.sequence !== "number") {
    return shell;
  }
  const next = { ...shell, snapshotSequence: Math.max(shell.snapshotSequence, item.sequence) };
  switch (item.kind) {
    case "project.updated": {
      const project = "project" in item ? decodeRow(item.project) : Option.none();
      return Option.isSome(project)
        ? { ...next, projects: upsert(shell.projects, keepIdentity(shell.projects, project.value)) }
        : next;
    }
    case "project.removed":
      return "projectId" in item
        ? { ...next, projects: without(shell.projects, item.projectId) }
        : next;
    case "thread.updated": {
      const thread = "thread" in item ? decodeRow(item.thread) : Option.none();
      if (Option.isNone(thread)) return next;
      const { id } = thread.value;
      return "location" in item && item.location === "archive"
        ? { ...next, threads: without(shell.threads, id) }
        : { ...next, threads: upsert(shell.threads, thread.value) };
    }
    case "thread.removed":
      return "threadId" in item
        ? { ...next, threads: without(shell.threads, item.threadId) }
        : next;
    default:
      return next;
  }
}

/** A saved task list outlives its session, and a webhook's address starts work for whoever has it. */
export function withoutWebhooks(list: unknown): unknown {
  if (!Predicate.isObject(list) || !("tasks" in list) || !Array.isArray(list.tasks)) return list;
  const tasks = list.tasks.map((task: unknown) => {
    if (!Predicate.isObject(task) || !("webhook" in task)) return task;
    const { webhook: _webhook, ...rest } = task;
    return rest;
  });
  return { ...list, tasks };
}

const RUNNING = new Set<unknown>(["preparing", "starting", "running"]);
export const isRunning = (thread: MirrorRow) => RUNNING.has(thread.activityRunStatus);

const versionOf = (thread: MirrorRow) =>
  `${String(thread.updatedAt)} ${String(thread.itemCount)} ${String(thread.activityRunStatus)}`;

/** The newest threads whose saved transcript is out of date, with the version to save it under. */
export function staleThreads(
  shell: MirrorShell,
  versions: ReadonlyMap<string, string>,
  limit: number,
): ReadonlyArray<{ readonly thread: MirrorRow; readonly version: string }> {
  return shell.threads
    .toSorted((left, right) => String(right.updatedAt).localeCompare(String(left.updatedAt)))
    .slice(0, limit)
    .map((thread) => ({ thread, version: versionOf(thread) }))
    .filter(({ thread, version }) => versions.get(thread.id) !== version);
}
