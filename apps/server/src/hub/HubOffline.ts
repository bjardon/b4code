import {
  type AuthEnvironmentScope,
  AuthStandardClientScopes,
  EnvironmentAuthorizationError,
} from "@t3tools/contracts/auth";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { HubNode } from "@t3tools/contracts/hub";
import {
  ORCHESTRATION_V2_WS_METHODS,
  OrchestrationV2DispatchCommandError,
  OrchestrationV2ThreadLaunchError,
} from "@t3tools/contracts/orchestrationV2";
import { WS_METHODS, WsRpcGroup } from "@t3tools/contracts/rpc";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Option from "effect/Option";
import * as Predicate from "effect/Predicate";
import * as Schema from "effect/Schema";

import { requiredScopesForRpcCall, rpcAuthorizationError } from "../auth/RpcAuthorization.ts";
import { decodeMirrorShell, MIRROR_KEYS, type MirrorRow } from "./HubMirror.ts";
import * as HubNodes from "./HubNodes.ts";
import { SHARED_SETTINGS } from "./HubSettings.ts";
import * as HubStore from "./HubStore.ts";
import {
  awayExit,
  dieExit,
  type EncodedExit,
  exitMessage,
  failExit,
  type RequestFrame,
} from "./HubWire.ts";

/**
 * Reads worth keeping from what passes through the proxy, so the same question can be answered
 * while the machine is off. File contents stay out: they may be secrets, and the hub keeps this
 * for as long as it has room.
 */
export const SAVED_READS: ReadonlySet<string> = new Set([
  ORCHESTRATION_V2_WS_METHODS.getTurnDiff,
  ORCHESTRATION_V2_WS_METHODS.getFullThreadDiff,
  ORCHESTRATION_V2_WS_METHODS.getArchivedShellSnapshot,
  ORCHESTRATION_V2_WS_METHODS.getThreadFamily,
  ORCHESTRATION_V2_WS_METHODS.getThreadProjection,
  ORCHESTRATION_V2_WS_METHODS.getWorkflowScript,
  ORCHESTRATION_V2_WS_METHODS.getNativeChildWork,
  ORCHESTRATION_V2_WS_METHODS.getTurnItem,
  WS_METHODS.toolsList,
  WS_METHODS.mcpServerIcons,
  WS_METHODS.mcpGatewayServers,
  WS_METHODS.peerLinksNames,
  WS_METHODS.workflowsCounts,
  WS_METHODS.workflowsGet,
  WS_METHODS.workflowsAbout,
  WS_METHODS.pullRequestsList,
  WS_METHODS.pullRequestsListStats,
  WS_METHODS.pullRequestsSummary,
  WS_METHODS.pullRequestsStack,
  WS_METHODS.pullRequestsLinkedThreads,
  WS_METHODS.pullRequestsDetail,
  WS_METHODS.pullRequestsChecks,
  WS_METHODS.pullRequestsActivity,
  WS_METHODS.issuesList,
  WS_METHODS.issuesSummaries,
  WS_METHODS.issuesDetail,
  WS_METHODS.issuesComments,
  WS_METHODS.issuesLinkedThreads,
  WS_METHODS.vcsListRefs,
]);

/** Commands that ask for work, so a sandbox starts for them. */
const WAKING_COMMANDS: ReadonlySet<string> = new Set([
  "message.dispatch",
  "thread.fork",
  "thread.merge_back",
  "queued-run.start",
  "queue.resume",
  "runtime-request.respond",
  "provider.switch",
  "checkpoint.rollback",
  "delegated_task.request",
]);

/** Bookkeeping that can wait until the machine is up for another reason. */
const WAITING_COMMANDS: ReadonlySet<string> = new Set([
  "thread.create",
  "thread.archive",
  "thread.unarchive",
  "thread.delete",
  "thread.settle",
  "thread.unsettle",
  "thread.snooze",
  "thread.unsnooze",
  "thread.auto-settle.set",
  "thread.pin",
  "thread.unpin",
  "thread.pin.reorder",
  "thread.active.reorder",
  "thread.tag.set",
  "thread.group.set",
  "thread.tool-overrides.set",
  "thread.visit",
  "thread.mark-unread",
  "thread.metadata.update",
  "thread.pull-request.link",
  "thread.pull-request.unlink",
  "thread.pull-request.watch",
  "thread.issue.link",
  "thread.issue.unlink",
  "thread.runtime-mode.set",
  "thread.interaction-mode.set",
  "thread.model-selection.set",
  "thread.user-input.dismiss",
  "queued-run.reorder",
  "queued-run.cancel",
  "queued-run.edit",
]);

/** Settings that can wait here for a machine. The rest may hold keys, which are not kept on disk. */
const WAITING_SETTINGS: ReadonlySet<string> = new Set([
  ...SHARED_SETTINGS,
  "environmentName",
  "environmentIcon",
  "environmentColor",
]);

/** Requests a person waits on. A sandbox starts for them, and the answer follows. */
const HELD_REQUESTS: ReadonlySet<string> = new Set([
  WS_METHODS.assetsPersistChatAttachments,
  WS_METHODS.attachmentsCreateUploadUrl,
  WS_METHODS.projectsMutate,
  WS_METHODS.projectsCreateNew,
  WS_METHODS.projectsCreateFromThread,
  WS_METHODS.threadsMoveWorkspace,
  WS_METHODS.scheduledTasksUpsert,
  WS_METHODS.scheduledTasksSetEnabled,
  WS_METHODS.scheduledTasksDelete,
  WS_METHODS.scheduledTasksRunNow,
]);

export type HubOffline = Effect.Success<typeof make>;

/** What a request gets while its machine is not there. A stream's values come before its end. */
export type OfflineAnswer =
  | { readonly type: "exit"; readonly exit: EncodedExit }
  /** The subscription stays open after these; the machine's return ends it. */
  | { readonly type: "stream"; readonly values: ReadonlyArray<unknown> }
  | { readonly type: "wait"; readonly exit: Effect.Effect<EncodedExit> };

const succeed = (value: unknown): OfflineAnswer => ({
  type: "exit",
  exit: { _tag: "Success", value },
});
const refuse = (exit: EncodedExit): OfflineAnswer => ({ type: "exit", exit });

const encodeAuthorizationError = Schema.encodeSync(
  Schema.toCodecJson(EnvironmentAuthorizationError),
);
const encodeLaunchError = Schema.encodeSync(Schema.toCodecJson(OrchestrationV2ThreadLaunchError));
const encodeCommandError = Schema.encodeSync(
  Schema.toCodecJson(OrchestrationV2DispatchCommandError),
);

const LaunchFields = Schema.Struct({
  commandId: OrchestrationV2ThreadLaunchError.fields.commandId,
  projectId: OrchestrationV2ThreadLaunchError.fields.projectId,
  title: Schema.String,
  threadId: Schema.optionalKey(Schema.String),
  initialMessage: Schema.optionalKey(Schema.Struct({ text: Schema.String })),
});
const decodeLaunch = Schema.decodeUnknownOption(LaunchFields);
const CommandFields = Schema.Struct({
  type: Schema.String,
  commandId: OrchestrationV2DispatchCommandError.fields.commandId,
  threadId: Schema.optionalKey(Schema.String),
  text: Schema.optionalKey(Schema.String),
  watching: Schema.optionalKey(Schema.Boolean),
});
const decodeCommand = Schema.decodeUnknownOption(CommandFields);

const SUMMARY_LENGTH = 160;
const summarize = (text: string) => {
  const line = text.trim().replaceAll(/\s+/g, " ");
  return line.length > SUMMARY_LENGTH ? `${line.slice(0, SUMMARY_LENGTH - 1)}…` : line;
};

const payloadDecoders = new Map(
  [...WsRpcGroup.requests.values()].map((rpc) => [
    rpc._tag as string,
    Schema.decodeUnknownSync(Schema.toCodecJson(rpc.payloadSchema)),
  ]),
);

/**
 * Whether this caller may make the request, by the rules the machine itself applies. The payload
 * is decoded as the machine would, so a malformed one is refused now instead of on delivery.
 */
const authorizeCall = Effect.fnUntraced(function* (
  frame: RequestFrame,
  scopes: ReadonlyArray<AuthEnvironmentScope>,
) {
  const decode = payloadDecoders.get(frame.tag);
  if (decode === undefined) return Option.some(dieExit(`Unknown request ${frame.tag}.`));
  const required = yield* Effect.exit(
    Effect.sync(() => decode(frame.payload)).pipe(
      Effect.map((payload) => requiredScopesForRpcCall(frame.tag, payload)),
    ),
  );
  if (Exit.isFailure(required)) return Option.some(dieExit("The request could not be read."));
  const missing = required.value.find((scope) => !scopes.includes(scope));
  return missing === undefined
    ? Option.none<EncodedExit>()
    : Option.some(failExit(encodeAuthorizationError(rpcAuthorizationError(missing))));
});

/** Saved answers came from the hub's own session, so only a client with all of its access gets them. */
export const mayReadSaved = (scopes: ReadonlyArray<AuthEnvironmentScope>) =>
  AuthStandardClientScopes.every((scope) => scopes.includes(scope));

const rowsUnder = (threads: ReadonlyArray<MirrorRow>, path: string) =>
  threads.filter(
    ({ worktreePath }) =>
      typeof worktreePath === "string" &&
      (worktreePath === path || worktreePath.startsWith(`${path}/`)),
  );

const rootOf = (thread: MirrorRow | undefined) =>
  thread !== undefined && Predicate.isObject(thread.lineage) && "rootThreadId" in thread.lineage
    ? thread.lineage.rootThreadId
    : undefined;

/**
 * A provider check that failed, often because the machine was still starting, says nothing about
 * the next start, and nobody can repeat it now. A missing program or sign-in still counts.
 */
const withoutFailedCheck = (provider: unknown): unknown => {
  if (
    !Predicate.isObject(provider) ||
    !("status" in provider && provider.status === "error") ||
    !("installed" in provider && provider.installed === true) ||
    ("auth" in provider &&
      Predicate.isObject(provider.auth) &&
      "status" in provider.auth &&
      provider.auth.status === "unauthenticated")
  ) {
    return provider;
  }
  return Object.fromEntries(
    Object.entries({ ...provider, status: "ready" }).filter(([key]) => key !== "message"),
  );
};

/** Answers any branch question from the page saved for the whole project. */
const searchBranches = (saved: unknown, payload: ReadonlyMap<string, unknown>) => {
  if (
    payload.has("cursor") ||
    !Predicate.isObject(saved) ||
    !("refs" in saved) ||
    !Array.isArray(saved.refs)
  ) {
    return Option.none();
  }
  const query = String(payload.get("query") ?? "").toLowerCase();
  const kind = payload.get("refKind") ?? "all";
  const refs = saved.refs.filter(
    (ref: unknown) =>
      Predicate.isObject(ref) &&
      "name" in ref &&
      String(ref.name).toLowerCase().includes(query) &&
      (kind === "all" || (kind === "remote") === ("isRemote" in ref && ref.isRemote === true)),
  );
  const limit = payload.get("limit");
  return Option.some({
    ...saved,
    refs: typeof limit === "number" ? refs.slice(0, limit) : refs,
    nextCursor: null,
    totalCount: refs.length,
  });
};

export const offlineMessage = (node: HubNode) =>
  node.wakeable
    ? `${node.label} is asleep. Send something to it, or wake it, to use this.`
    : `${node.label} is offline.`;

export const make = Effect.gen(function* () {
  const store = yield* HubStore.HubStore;
  const nodes = yield* HubNodes.HubNodes;

  const saved = (environmentId: EnvironmentId, key: string) =>
    store.read(environmentId, key).pipe(Effect.map(Option.map(({ value }) => value)));

  const readShell = (environmentId: EnvironmentId) =>
    saved(environmentId, MIRROR_KEYS.shell).pipe(Effect.map(Option.flatMap(decodeMirrorShell)));

  const readConfig = Effect.fnUntraced(function* (environmentId: EnvironmentId) {
    const config = yield* saved(environmentId, MIRROR_KEYS.config);
    // Clients set their clock by this, and the saved one is as old as the copy.
    return yield* Effect.map(DateTime.now, (now) =>
      Option.map(config, (value) =>
        Predicate.isObject(value) && "serverTime" in value
          ? {
              ...value,
              serverTime: DateTime.formatIso(now),
              ...("providers" in value && Array.isArray(value.providers)
                ? { providers: value.providers.map(withoutFailedCheck) }
                : {}),
            }
          : value,
      ),
    );
  });

  const shellStream = Effect.fnUntraced(function* (environmentId: EnvironmentId, payload: unknown) {
    const shell = yield* readShell(environmentId);
    if (Option.isNone(shell)) return Option.none<ReadonlyArray<unknown>>();
    return Option.some(
      resume(payload, shell.value, { snapshot: shell.value }, shell.value.snapshotSequence - 1),
    );
  });

  /** The snapshot unless the client is past it, then the marker it waits for. */
  const resume = (
    payload: unknown,
    held: { readonly snapshotSequence: number; readonly eventLogId?: unknown },
    snapshot: Readonly<Record<string, unknown>>,
    from: number,
  ): ReadonlyArray<unknown> => {
    const input: Readonly<Record<string, unknown>> = Predicate.isObject(payload)
      ? Object.fromEntries(Object.entries(payload))
      : {};
    const sameLog = input.eventLogId === held.eventLogId;
    const ahead = typeof input.afterSequence === "number" && input.afterSequence > from;
    const marker = {
      kind: "synchronized",
      ...(sameLog || typeof held.eventLogId !== "string" ? {} : { eventLogId: held.eventLogId }),
    };
    return ahead && sameLog
      ? [{ kind: "synchronized" }]
      : [{ kind: "snapshot", ...snapshot }, marker];
  };

  const readThread = Effect.fnUntraced(function* (environmentId: EnvironmentId, threadId: unknown) {
    if (typeof threadId !== "string") return Option.none();
    const snapshot = yield* saved(environmentId, MIRROR_KEYS.thread(threadId));
    return Option.filter(
      Option.filter(snapshot, Predicate.isObject),
      (
        value,
      ): value is {
        readonly snapshotSequence: number;
        readonly projection: unknown;
        readonly eventLogId?: unknown;
      } =>
        "snapshotSequence" in value &&
        typeof value.snapshotSequence === "number" &&
        "projection" in value,
    );
  });

  const answerRead = Effect.fnUntraced(function* (
    node: HubNode,
    frame: RequestFrame,
  ): Effect.fn.Return<OfflineAnswer> {
    const { environmentId } = node;
    const asleep = refuse(awayExit(offlineMessage(node)));
    const payload = new Map<string, unknown>(
      Predicate.isObject(frame.payload) ? Object.entries(frame.payload) : [],
    );
    const orDie = (value: Option.Option<unknown>) =>
      Option.match(value, { onNone: () => asleep, onSome: succeed });
    switch (frame.tag) {
      case WS_METHODS.serverGetConfig:
        return orDie(yield* readConfig(environmentId));
      case WS_METHODS.serverGetSettings: {
        const config = yield* readConfig(environmentId);
        return orDie(
          Option.flatMap(config, (value) =>
            Predicate.isObject(value) && "settings" in value
              ? Option.some(value.settings)
              : Option.none(),
          ),
        );
      }
      case WS_METHODS.subscribeServerConfig: {
        const config = yield* readConfig(environmentId);
        return Option.isNone(config)
          ? asleep
          : { type: "stream", values: [{ version: 1, type: "snapshot", config: config.value }] };
      }
      case ORCHESTRATION_V2_WS_METHODS.subscribeShell: {
        const values = yield* shellStream(environmentId, frame.payload);
        return Option.isNone(values) ? asleep : { type: "stream", values: values.value };
      }
      case ORCHESTRATION_V2_WS_METHODS.subscribeThread: {
        const thread = yield* readThread(environmentId, payload.get("threadId"));
        if (Option.isSome(thread)) {
          const { eventLogId: _log, ...snapshot } = thread.value;
          // Equal is not enough here: the saved history pages continue this very snapshot.
          return {
            type: "stream",
            values: resume(frame.payload, thread.value, snapshot, snapshot.snapshotSequence),
          };
        }
        // The client's own copy is the only one there is.
        return payload.has("afterSequence")
          ? { type: "stream", values: [{ kind: "synchronized" }] }
          : refuse(awayExit(`${node.label} is off, and this thread was not saved on the hub.`));
      }
      case ORCHESTRATION_V2_WS_METHODS.getThreadProjection: {
        const thread = yield* readThread(environmentId, payload.get("threadId"));
        if (Option.isSome(thread)) return succeed(thread.value.projection);
        break;
      }
      case ORCHESTRATION_V2_WS_METHODS.getThreadTitles:
      case ORCHESTRATION_V2_WS_METHODS.getThreadLinkMetadata:
      case ORCHESTRATION_V2_WS_METHODS.getThreadFamily:
      case ORCHESTRATION_V2_WS_METHODS.getWorktreeThreadIds:
      case ORCHESTRATION_V2_WS_METHODS.getOlderSettledThreads:
      case ORCHESTRATION_V2_WS_METHODS.searchThreads: {
        const shell = yield* readShell(environmentId);
        if (Option.isNone(shell)) return asleep;
        const { threads, snapshotSequence } = shell.value;
        const byId = new Map(threads.map((thread) => [thread.id, thread]));
        switch (frame.tag) {
          case ORCHESTRATION_V2_WS_METHODS.getThreadTitles: {
            const ids = payload.get("threadIds");
            const known = (Array.isArray(ids) ? ids : []).flatMap((id: unknown) => {
              const thread = typeof id === "string" ? byId.get(id) : undefined;
              return thread === undefined ? [] : [[thread.id, thread.title] as const];
            });
            return succeed(Object.fromEntries(known));
          }
          case ORCHESTRATION_V2_WS_METHODS.getThreadLinkMetadata: {
            const ids = payload.get("threadIds");
            const known = (Array.isArray(ids) ? ids : []).flatMap((id: unknown) => {
              const thread = typeof id === "string" ? byId.get(id) : undefined;
              return thread === undefined
                ? []
                : [[thread.id, { title: thread.title, projectId: thread.projectId }] as const];
            });
            return succeed(Object.fromEntries(known));
          }
          case ORCHESTRATION_V2_WS_METHODS.getThreadFamily: {
            const root = rootOf(byId.get(String(payload.get("threadId"))));
            return succeed({
              snapshotSequence,
              threads: threads.filter((thread) => root !== undefined && rootOf(thread) === root),
            });
          }
          case ORCHESTRATION_V2_WS_METHODS.getWorktreeThreadIds:
            return succeed({
              threadIds: rowsUnder(threads, String(payload.get("worktreePath"))).map(
                (thread) => thread.id,
              ),
            });
          case ORCHESTRATION_V2_WS_METHODS.getOlderSettledThreads:
            // The saved shell already holds every thread.
            return succeed({ snapshotSequence, threads: [], counts: [] });
          default:
            // Titles are matched by the client from the shell it holds; bodies are on the machine.
            return succeed({ matches: [] });
        }
      }
      default:
        break;
    }
    const exact = yield* saved(environmentId, MIRROR_KEYS.rpc(frame.tag, frame.payload));
    if (Option.isSome(exact)) return succeed(exact.value);
    // The hub saves some answers in the plain form, which every client reads.
    const plain = Object.fromEntries(
      [...payload].filter(([key]) => !/^(?:accept[A-Z]|compact[A-Z])/.test(key)),
    );
    const unflagged = yield* saved(environmentId, MIRROR_KEYS.rpc(frame.tag, plain));
    if (Option.isSome(unflagged)) return succeed(unflagged.value);
    if (frame.tag === WS_METHODS.vcsListRefs) {
      const branches = yield* saved(
        environmentId,
        MIRROR_KEYS.branches(String(payload.get("cwd"))),
      );
      return orDie(Option.flatMap(branches, (value) => searchBranches(value, payload)));
    }
    if (/subscribe|^terminal\.(?:attach|observe)$/i.test(frame.tag)) {
      const last = yield* saved(environmentId, MIRROR_KEYS.stream(frame.tag));
      return { type: "stream", values: Option.toArray(last) };
    }
    return asleep;
  });

  /** Queues the action and waits for the machine's own answer. */
  const hold = (action: HubNodes.NewAction, onError: (message: string) => EncodedExit) =>
    nodes.submitAndWait(action).pipe(
      // None means it just came up. The client's socket closes and it asks again there.
      Effect.flatMap(Option.match({ onNone: () => Effect.never, onSome: Effect.succeed })),
      Effect.catch((error) => Effect.succeed(onError(error.message))),
    );

  const answerCommand = Effect.fnUntraced(function* (
    node: HubNode,
    frame: RequestFrame,
  ): Effect.fn.Return<OfflineAnswer> {
    const decoded = decodeCommand(frame.payload);
    if (Option.isNone(decoded)) return refuse(dieExit("The command could not be read."));
    const command = decoded.value;
    const fail = (message: string) =>
      failExit(
        encodeCommandError(
          new OrchestrationV2DispatchCommandError({
            commandId: command.commandId,
            commandType: command.type,
            message,
          }),
        ),
      );
    // The hub reads the pull requests the machine watches, so the machine has to know of it first.
    const startsWatch = command.type === "thread.pull-request.watch" && command.watching === true;
    const wakes = startsWatch || WAKING_COMMANDS.has(command.type);
    if (!wakes && !WAITING_COMMANDS.has(command.type)) {
      return refuse(fail(offlineMessage(node)));
    }
    const queued = yield* nodes
      .submit({
        id: command.commandId,
        environmentId: node.environmentId,
        kind: command.type === "message.dispatch" ? "message" : "command",
        tag: frame.tag,
        payload: frame.payload,
        threadId: command.threadId ?? null,
        projectId: null,
        summary: command.type === "message.dispatch" ? summarize(command.text ?? "") : command.type,
        wakes,
      })
      .pipe(Effect.result);
    if (queued._tag === "Failure") return refuse(fail(queued.failure.message));
    if (!queued.success) return { type: "wait", exit: Effect.never };
    const shell = yield* readShell(node.environmentId);
    // One past the saved cursor: clients show the change as pending until the machine confirms it.
    return succeed({
      sequence: Option.match(shell, { onNone: () => 0, onSome: (it) => it.snapshotSequence + 1 }),
    });
  });

  const answerLaunch = (node: HubNode, frame: RequestFrame): OfflineAnswer => {
    const decoded = decodeLaunch(frame.payload);
    if (Option.isNone(decoded)) return refuse(dieExit("The launch could not be read."));
    const launch = decoded.value;
    const fail = (message: string) =>
      failExit(
        encodeLaunchError(
          new OrchestrationV2ThreadLaunchError({
            commandId: launch.commandId,
            projectId: launch.projectId,
            message,
          }),
        ),
      );
    const held = hold(
      {
        id: launch.commandId,
        environmentId: node.environmentId,
        kind: "launch",
        tag: frame.tag,
        payload: frame.payload,
        threadId: launch.threadId ?? null,
        projectId: launch.projectId,
        summary: summarize(launch.initialMessage?.text ?? launch.title),
        wakes: true,
      },
      fail,
    );
    return {
      type: "wait",
      // A cancelled launch must read as this method's own failure, so the draft comes back.
      exit: held.pipe(
        Effect.map((exit) =>
          exit._tag === "Failure" && exit.cause.every(isDefect) ? fail(exitMessage(exit)) : exit,
        ),
      ),
    };
  };

  const answerSettings = Effect.fnUntraced(function* (
    node: HubNode,
    frame: RequestFrame,
    requestKey: string,
  ): Effect.fn.Return<OfflineAnswer> {
    const config = yield* saved(node.environmentId, MIRROR_KEYS.config);
    const patch =
      Predicate.isObject(frame.payload) && "patch" in frame.payload
        ? frame.payload.patch
        : undefined;
    if (
      Option.isNone(config) ||
      !Predicate.isObject(config.value) ||
      !("settings" in config.value) ||
      !Predicate.isObject(config.value.settings) ||
      !Predicate.isObject(patch) ||
      Object.keys(frame.payload ?? {}).some((key) => key !== "patch")
    ) {
      return refuse(awayExit(offlineMessage(node)));
    }
    const current = config.value.settings;
    const values = Object.entries(patch);
    // Only whole values can be shown before the machine applied them itself.
    const canWait = ([key, value]: readonly [string, unknown]) =>
      WAITING_SETTINGS.has(key) && Object.hasOwn(current, key) && !isPartial(value);
    if (values.length === 0 || !values.every(canWait)) {
      return refuse(awayExit(offlineMessage(node)));
    }
    const settings = { ...current, ...patch };
    const queued = yield* nodes
      .submit({
        id: requestKey,
        environmentId: node.environmentId,
        kind: "command",
        tag: frame.tag,
        payload: frame.payload,
        threadId: null,
        projectId: null,
        summary: `settings: ${values.map(([key]) => key).join(", ")}`,
        wakes: false,
      })
      .pipe(Effect.result);
    if (queued._tag === "Failure") return refuse(dieExit(queued.failure.message));
    if (!queued.success) return { type: "wait", exit: Effect.never };
    yield* store.saveRead(node.environmentId, MIRROR_KEYS.config, { ...config.value, settings });
    return succeed(settings);
  });

  return {
    readThread,
    readShell,
    saved,
    /** `requestKey` is unique to this request on this hub. */
    answer: Effect.fn("HubOffline.answer")(function* (
      node: HubNode,
      frame: RequestFrame,
      scopes: ReadonlyArray<AuthEnvironmentScope>,
      requestKey: string,
    ): Effect.fn.Return<OfflineAnswer> {
      if (frame.tag === WS_METHODS.serverProbe) return succeed({});
      const refused = yield* authorizeCall(frame, scopes);
      if (Option.isSome(refused)) return refuse(refused.value);
      if (frame.tag === ORCHESTRATION_V2_WS_METHODS.dispatchCommand) {
        return yield* answerCommand(node, frame);
      }
      if (frame.tag === ORCHESTRATION_V2_WS_METHODS.launchThread) return answerLaunch(node, frame);
      if (frame.tag === WS_METHODS.serverUpdateSettings) {
        return yield* answerSettings(node, frame, requestKey);
      }
      if (HELD_REQUESTS.has(frame.tag)) {
        if (!node.wakeable) return refuse(awayExit(offlineMessage(node)));
        const held = hold(
          {
            id: requestKey,
            environmentId: node.environmentId,
            kind: "command",
            tag: frame.tag,
            payload: frame.payload,
            threadId: null,
            projectId: null,
            summary: frame.tag,
            wakes: true,
          },
          dieExit,
        );
        // Nobody is left to use the answer, and a second try would come under another key.
        return {
          type: "wait",
          exit: held.pipe(Effect.onInterrupt(() => nodes.cancel(requestKey))),
        };
      }
      return yield* answerRead(node, frame);
    }),
  };
});

const isDefect = (reason: unknown) =>
  Predicate.isObject(reason) && "_tag" in reason && reason._tag === "Die";
const isPartial = (value: unknown) => Predicate.isObject(value) && !Array.isArray(value);
