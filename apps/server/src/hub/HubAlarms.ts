import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { HubNode } from "@t3tools/contracts/hub";
import { WS_METHODS } from "@t3tools/contracts/rpc";
import * as Clock from "effect/Clock";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Predicate from "effect/Predicate";
import * as Schedule from "effect/Schedule";
import * as Schema from "effect/Schema";

import * as ProcessRunner from "../processRunner.ts";
import { decodeMirrorShell, MIRROR_KEYS, type MirrorShell } from "./HubMirror.ts";
import * as HubNodes from "./HubNodes.ts";
import * as HubStore from "./HubStore.ts";

const TICK = "30 seconds";
/** A wake takes about a minute and a half, and the machine's own scheduler does the rest. */
const TASK_LEAD_MS = 150_000;
/** Longer than a machine that stopped can still look connected. */
const TASK_START_MS = 60_000;
const WAKE_RETRY_MS = 5 * 60_000;
const PULL_REQUEST_INTERVAL_MS = 2 * 60_000;
/** What happened this shortly before a machine went away, it may not have seen. */
const UNSEEN_MARGIN_MS = 3 * 60_000;
/** Where the hub cannot read a pull request itself, the machine gets a look this often. */
const BLIND_WAKE_MS = 60 * 60_000;

const Tasks = Schema.Struct({
  tasks: Schema.Array(
    Schema.Struct({
      id: Schema.String,
      enabled: Schema.Boolean,
      nextRunAt: Schema.NullOr(Schema.String),
      blockedByPolicy: Schema.optionalKey(Schema.String),
    }),
  ),
});
const decodeTasks = Schema.decodeUnknownOption(Tasks);

/**
 * When its tasks run next, as "task@time". One in the past counts too: only the machine's own
 * scheduler moves a missed slot on.
 */
function plannedSlots(saved: unknown): ReadonlyArray<string> {
  const { tasks } = Option.getOrElse(decodeTasks(saved), () => ({ tasks: [] }));
  return tasks.flatMap(({ id, enabled, blockedByPolicy, nextRunAt }) =>
    enabled && blockedByPolicy === undefined && nextRunAt !== null ? [`${id}@${nextRunAt}`] : [],
  );
}
const slotTime = (slot: string) => Date.parse(slot.slice(slot.lastIndexOf("@") + 1));

/** The pull requests that threads there watch. */
function watchedPullRequests(shell: MirrorShell): ReadonlyArray<string> {
  const urls = shell.threads.flatMap((thread) =>
    (Array.isArray(thread.pullRequests) ? thread.pullRequests : []).flatMap((link: unknown) =>
      Predicate.isObject(link) &&
      "watch" in link &&
      Predicate.isObject(link.watch) &&
      "url" in link &&
      typeof link.url === "string"
        ? [link.url]
        : [],
    ),
  );
  return [...new Set(urls)];
}

const PullRequest = Schema.fromJsonString(
  Schema.Struct({
    state: Schema.String,
    headRefOid: Schema.String,
    updatedAt: Schema.String,
    reviewDecision: Schema.NullOr(Schema.String),
    mergeable: Schema.String,
    comments: Schema.Array(Schema.Unknown),
    reviews: Schema.Array(Schema.Unknown),
    statusCheckRollup: Schema.NullOr(
      Schema.Array(
        Schema.Struct({
          status: Schema.optional(Schema.NullOr(Schema.String)),
          conclusion: Schema.optional(Schema.NullOr(Schema.String)),
          state: Schema.optional(Schema.NullOr(Schema.String)),
          completedAt: Schema.optional(Schema.NullOr(Schema.String)),
        }),
      ),
    ),
  }),
);
const decodePullRequest = Schema.decodeUnknownOption(PullRequest);

interface PullRequestMark {
  /** Changes exactly when something happened that a watching thread would want to hear. */
  readonly text: string;
  /** The checks' result, or null while some still run. */
  readonly checks: string | null;
  readonly lastEventAt: number;
}

function pullRequestMark(output: string): PullRequestMark | undefined {
  const pullRequest = Option.getOrUndefined(decodePullRequest(output));
  if (pullRequest === undefined) return undefined;
  const checks = (pullRequest.statusCheckRollup ?? []).map((check) =>
    (check.conclusion || check.state || check.status || "PENDING").toUpperCase(),
  );
  const failed = checks.some((check) =>
    ["FAILURE", "ERROR", "TIMED_OUT", "CANCELLED", "ACTION_REQUIRED", "STARTUP_FAILURE"].includes(
      check,
    ),
  );
  const pending = checks.some((check) =>
    ["PENDING", "EXPECTED", "QUEUED", "IN_PROGRESS", "WAITING", "REQUESTED"].includes(check),
  );
  const times = [
    pullRequest.updatedAt,
    ...(pullRequest.statusCheckRollup ?? []).map((check) => check.completedAt ?? ""),
  ].map((time) => Date.parse(time) || 0);
  return {
    text: [
      pullRequest.state,
      pullRequest.reviewDecision ?? "",
      pullRequest.mergeable === "CONFLICTING" ? "conflicts" : "",
      pullRequest.comments.length,
      pullRequest.reviews.length,
    ].join("|"),
    checks: failed
      ? `${pullRequest.headRefOid} failed`
      : pending
        ? null
        : `${pullRequest.headRefOid} passed`,
    lastEventAt: Math.max(...times),
  };
}

const make = Effect.gen(function* () {
  const nodes = yield* HubNodes.HubNodes;
  const store = yield* HubStore.HubStore;
  const runner = yield* ProcessRunner.ProcessRunner;
  const wokenFor = new Map<string, number>();
  /**
   * Slots a machine was started for. Once it was up past the slot's time it is handled, and one the
   * machine leaves in place all the same must not start it again and again.
   */
  const slots = new Map<string, { readonly machine: EnvironmentId; handled: boolean }>();
  const marks = new Map<
    string,
    { readonly mark: PullRequestMark | undefined; readonly at: number }
  >();
  /** What a machine has to be told, kept until it is up: boat can refuse a start. */
  const news = new Map<EnvironmentId, string>();

  const saved = (environmentId: EnvironmentId, key: string) =>
    store.read(environmentId, key).pipe(Effect.map(Option.map(({ value }) => value)));

  const readMark = (url: string) =>
    runner
      .run({
        command: "gh",
        args: [
          "pr",
          "view",
          url,
          "--json",
          "state,headRefOid,updatedAt,reviewDecision,mergeable,comments,reviews,statusCheckRollup",
        ],
        timeout: "30 seconds",
      })
      .pipe(
        Effect.map((output) => (output.code === 0 ? pullRequestMark(output.stdout) : undefined)),
        Effect.orElseSucceed(() => undefined),
      );

  const wakeFor = Effect.fn("HubAlarms.wakeFor")(function* (node: HubNode, reason: string) {
    const now = yield* Clock.currentTimeMillis;
    const key = `${node.environmentId} ${reason}`;
    if (now - (wokenFor.get(key) ?? 0) < WAKE_RETRY_MS) return;
    for (const [old, at] of wokenFor) if (now - at >= WAKE_RETRY_MS) wokenFor.delete(old);
    wokenFor.set(key, now);
    yield* Effect.logInfo("The hub wakes a sandbox for work it scheduled", {
      environmentId: node.environmentId,
      reason,
    });
    yield* nodes.wake(node.environmentId);
  });

  const checkPullRequests = Effect.fn("HubAlarms.checkPullRequests")(function* (node: HubNode) {
    const shell = Option.flatMap(
      yield* saved(node.environmentId, MIRROR_KEYS.shell),
      decodeMirrorShell,
    );
    if (Option.isNone(shell)) return;
    const seenAt = node.savedAt === null ? 0 : DateTime.toEpochMillis(node.savedAt);
    for (const url of watchedPullRequests(shell.value)) {
      const key = `${node.environmentId} ${url}`;
      const now = yield* Clock.currentTimeMillis;
      const last = marks.get(key);
      if (last !== undefined && last.mark !== undefined && now - last.at < PULL_REQUEST_INTERVAL_MS)
        continue;
      if (last !== undefined && last.mark === undefined && now - last.at < BLIND_WAKE_MS) continue;
      const read = yield* readMark(url);
      // Running checks are no news, so the last result stands until they end.
      const mark =
        read === undefined
          ? undefined
          : { ...read, checks: read.checks ?? last?.mark?.checks ?? null };
      marks.set(key, { mark, at: now });
      const changed =
        last === undefined
          ? mark !== undefined && mark.lastEventAt > seenAt - UNSEEN_MARGIN_MS
          : mark === undefined || mark.text !== last.mark?.text || mark.checks !== last.mark.checks;
      if (changed) news.set(node.environmentId, `pull request ${url}`);
    }
    const reason = news.get(node.environmentId);
    if (reason !== undefined) yield* wakeFor(node, reason);
  });

  const checkTasks = Effect.gen(function* () {
    for (const node of yield* nodes.nodes) {
      if (!node.wakeable) continue;
      const now = yield* Clock.currentTimeMillis;
      if (node.status === "live") {
        for (const [slot, state] of slots) {
          if (state.machine === node.environmentId && slotTime(slot) + TASK_START_MS <= now)
            state.handled = true;
        }
        continue;
      }
      if (node.status !== "asleep") continue;
      const tasks = yield* saved(
        node.environmentId,
        MIRROR_KEYS.stream(WS_METHODS.scheduledTasksSubscribe),
      );
      const planned = Option.isSome(tasks) ? plannedSlots(tasks.value) : [];
      for (const [slot, { machine }] of slots) {
        if (machine === node.environmentId && !planned.includes(slot)) slots.delete(slot);
      }
      const due = planned.find(
        (slot) => slotTime(slot) - TASK_LEAD_MS <= now && slots.get(slot)?.handled !== true,
      );
      if (due === undefined) continue;
      slots.set(due, { machine: node.environmentId, handled: false });
      yield* wakeFor(node, `scheduled task ${due}`);
    }
  }).pipe(Effect.withSpan("HubAlarms.checkTasks"));

  const checkWatches = Effect.gen(function* () {
    for (const node of yield* nodes.nodes) {
      if (!node.wakeable) continue;
      if (node.status === "asleep") yield* checkPullRequests(node);
      else if (node.status === "live") {
        // The machine watches for itself while it is up, so the next sleep starts a new baseline.
        for (const key of marks.keys()) if (key.startsWith(node.environmentId)) marks.delete(key);
        news.delete(node.environmentId);
      }
    }
  }).pipe(Effect.withSpan("HubAlarms.checkWatches"));

  // Reading pull requests can take minutes, and a task's time does not wait for that.
  yield* Effect.forEach([checkTasks, checkWatches], (check) =>
    check.pipe(
      Effect.catchCause((cause) => Effect.logWarning("The hub's alarms failed", { cause })),
      Effect.repeat(Schedule.spaced(TICK)),
      Effect.forkScoped,
    ),
  );
});

/** Starts a sleeping sandbox for its own scheduled tasks and watched pull requests. */
export const layer = Layer.effectDiscard(make);
