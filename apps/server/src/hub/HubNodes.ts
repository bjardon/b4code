import { type AuthEnvironmentScope, AuthStandardClientScopes } from "@t3tools/contracts/auth";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { MessageId, ProjectId, ThreadId } from "@t3tools/contracts/baseSchemas";
import {
  HUB_WS_METHODS,
  HubAttachEvent,
  HubError,
  type HubNode,
  HubNodeResponse,
  type HubQueuedAction,
} from "@t3tools/contracts/hub";
import {
  ORCHESTRATION_PROTOCOL_HEADER,
  ORCHESTRATION_PROTOCOL_QUERY_PARAM,
  ORCHESTRATION_PROTOCOL_VERSION,
  ORCHESTRATION_PROTOCOL_VERSION_TEXT,
} from "@t3tools/contracts/environment";
import { ORCHESTRATION_V2_WS_METHODS } from "@t3tools/contracts/orchestrationV2";
import { WS_METHODS } from "@t3tools/contracts/rpc";
import type { PeerLinkSummary } from "@t3tools/contracts/peerLink";
import * as KeyedLock from "@t3tools/shared/KeyedLock";
import { isLocalLoopbackHost } from "@t3tools/shared/hostClassification";
import { parseUrl } from "@t3tools/shared/url";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Equal from "effect/Equal";
import * as FiberMap from "effect/FiberMap";
import * as Latch from "effect/Latch";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Predicate from "effect/Predicate";
import * as Schedule from "effect/Schedule";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";
import * as Stream from "effect/Stream";
import * as SubscriptionRef from "effect/SubscriptionRef";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientRequest from "effect/http/HttpClientRequest";
import type * as SqlError from "effect/sql/SqlError";

import * as BoatSandboxes from "../boat/BoatSandboxes.ts";
import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import * as PeerLinks from "../peer/PeerLinks.ts";
import {
  applyShellItem,
  decodeMirrorShell,
  isRunning,
  MIRROR_KEYS,
  MIRRORED_BRANCHES,
  type MirrorRow,
  type MirrorShell,
  staleThreads,
  withoutWebhooks,
} from "./HubMirror.ts";
import { connectRpc, type HubRpcConnection } from "./HubRpcClient.ts";
import * as HubSettings from "./HubSettings.ts";
import * as HubStore from "./HubStore.ts";
import * as HubUpstream from "./HubUpstream.ts";
import { dieExit, type EncodedExit, exitMessage } from "./HubWire.ts";

const ROSTER_INTERVAL = "30 seconds";
/** How often a machine that is not answering is asked again, by what it is waiting for. */
const RETRY_MS = { waking: 2_000, queued: 5_000, idle: 15_000 } as const;
/** With the flush after it, within what a sandbox waits before it stops itself. */
const LAST_DELIVERY_TIMEOUT = "5 seconds";
const FLUSH_TIMEOUT = "13 seconds";
const STOPPING_MS = 60_000;
const STOP_SETTLE_MS = 8_000;
/** How often boat is asked whether a machine that still answers is done stopping. */
const STOP_RECHECK_MS = 15_000;
/** Unanswered questions to boat before a machine that was stopping is tried all the same. */
const STOP_BLIND_CHECKS = 60;
/** How long a sandbox that just started gets to answer before the hub asks boat again. */
const STARTING_MS = 60_000;
const MIRROR_TICK = "5 seconds";
const SHELL_SAVE_MS = 15_000;
/** A transcript that is still growing is saved this often; a finished one at the next tick. */
const RUNNING_SAVE_MS = 60_000;
const SEEN_SAVE_MS = 60_000;
/** How long to wait before asking the hub's own database again after it failed. */
const STORAGE_RETRY = Schedule.spaced("5 seconds").pipe(Schedule.upTo({ times: 12 }));
const MIRRORED_THREADS = 50;
const MIRRORED_HISTORY_PAGES = 3;
const REQUEST_TIMEOUT = "30 seconds";
/** A launch prepares its worktree before it answers. */
const DELIVERY_TIMEOUT = "10 minutes";

export type NewAction = Omit<HubStore.StoredAction, "status" | "error" | "createdAt">;

/**
 * One loop per linked machine. While the machine answers, it keeps a saved copy current; when it
 * comes back, it delivers what was queued before clients may write to it directly again.
 */
export class HubNodes extends Context.Service<
  HubNodes,
  {
    readonly nodes: Effect.Effect<ReadonlyArray<HubNode>>;
    readonly nodeChanges: Stream.Stream<ReadonlyArray<HubNode>>;
    readonly node: (environmentId: EnvironmentId) => Effect.Effect<Option.Option<HubNode>>;
    /** Where a live machine answers. */
    readonly origin: (environmentId: EnvironmentId) => Effect.Effect<Option.Option<string>>;
    /** Resolves once the machine has gone live, or stopped being live. */
    readonly awaitTurn: (environmentId: EnvironmentId, live: boolean) => Effect.Effect<void>;
    readonly queue: Effect.Effect<ReadonlyArray<HubQueuedAction>>;
    readonly queueChanges: Stream.Stream<ReadonlyArray<HubQueuedAction>>;
    /** False when the machine is live, so the caller should send it there instead. */
    readonly submit: (action: NewAction) => Effect.Effect<boolean, HubError>;
    /**
     * As `submit`, then waits for the machine's answer, or a failure when someone cancelled it or
     * the sandbox did not start. None when the machine is live.
     */
    readonly submitAndWait: (
      action: NewAction,
    ) => Effect.Effect<Option.Option<EncodedExit>, HubError>;
    readonly cancel: (id: string) => Effect.Effect<boolean>;
    readonly retry: (id: string) => Effect.Effect<void, HubError>;
    /** Starts a sandbox if it is off. Does nothing for a machine the hub cannot start. */
    readonly wake: (environmentId: EnvironmentId) => Effect.Effect<void>;
    /** What the machine lists now: its projects and threads. None while it is away. */
    readonly shell: (environmentId: EnvironmentId) => Effect.Effect<Option.Option<MirrorShell>>;
    /** Asks a live machine directly. */
    readonly request: (
      environmentId: EnvironmentId,
      tag: string,
      payload: unknown,
    ) => Effect.Effect<EncodedExit, HubError>;
    /** Asks a machine now whether it still answers. */
    readonly recheck: (environmentId: EnvironmentId) => Effect.Effect<void>;
  }
>()("t3/hub/HubNodes") {}

const decodeAttachEvent = Schema.decodeUnknownOption(Schema.toCodecJson(HubAttachEvent));
const encodeResponse = Schema.encodeSync(Schema.toCodecJson(HubNodeResponse));
const HUB_SCOPES: ReadonlyArray<AuthEnvironmentScope> = AuthStandardClientScopes;

const rpcSocketUrl = (httpUrl: string) => {
  const url = new URL("/ws", httpUrl);
  url.protocol = url.protocol === "http:" ? "ws:" : "wss:";
  url.searchParams.set(ORCHESTRATION_PROTOCOL_QUERY_PARAM, String(ORCHESTRATION_PROTOCOL_VERSION));
  return url.toString();
};

/** Loopback is this server's machine to anyone who is told it. */
const isOwnAddress = (url: string) => {
  const parsed = parseUrl(url);
  return parsed !== null && !isLocalLoopbackHost(parsed.hostname);
};

/** Whether `newer` makes `older` pointless: a launch sent again, or a later read mark. */
const supersedes = (newer: NewAction, older: HubStore.StoredAction) =>
  newer.id !== older.id &&
  newer.environmentId === older.environmentId &&
  newer.threadId !== null &&
  newer.threadId === older.threadId &&
  newer.kind === older.kind &&
  (newer.kind === "launch" ||
    (newer.kind === "command" &&
      newer.summary === "thread.visit" &&
      older.summary === "thread.visit"));

const LaunchAttempt = Schema.Record(Schema.String, Schema.Unknown);
const decodeLaunchAttempt = Schema.decodeUnknownOption(LaunchAttempt);
const isRecord = Schema.is(LaunchAttempt);
/** Whether two launches ask for the same, whatever ids their attempts got. */
const sameLaunch = (left: unknown, right: unknown) => {
  const content = (payload: unknown) =>
    Option.map(decodeLaunchAttempt(payload), ({ commandId: _command, initialMessage, ...rest }) => {
      if (!isRecord(initialMessage)) return { rest, message: initialMessage };
      const { messageId: _message, ...message } = initialMessage;
      return { rest, message };
    });
  return Option.isSome(content(left)) && Equal.equals(content(left), content(right));
};

const toQueued = (action: HubStore.StoredAction): HubQueuedAction => ({
  id: action.id,
  environmentId: action.environmentId,
  kind: action.kind,
  threadId: action.threadId === null ? null : ThreadId.make(action.threadId),
  projectId: action.projectId === null ? null : ProjectId.make(action.projectId),
  messageId:
    action.kind === "message" &&
    Predicate.isObject(action.payload) &&
    "messageId" in action.payload &&
    typeof action.payload.messageId === "string"
      ? MessageId.make(action.payload.messageId)
      : null,
  summary: action.summary,
  status: action.status,
  error: action.error,
  createdAt: DateTime.makeUnsafe(action.createdAt),
});

const make = Effect.gen(function* () {
  const store = yield* HubStore.HubStore;
  const upstream = yield* HubUpstream.HubUpstream;
  const links = yield* PeerLinks.PeerLinks;
  const sandboxes = yield* BoatSandboxes.BoatSandboxes;
  /** Opens once the links were read, so no client takes an unread list for an empty fleet. */
  const listed = yield* Latch.make();
  const settings = yield* HubSettings.HubSettings;
  const environment = yield* ServerEnvironment.ServerEnvironment;
  const httpClient = yield* HttpClient.HttpClient;
  const scope = yield* Effect.scope;
  const self = yield* environment.getEnvironmentId;

  const nodesRef = yield* SubscriptionRef.make<ReadonlyMap<EnvironmentId, HubNode>>(new Map());
  const queueRef = yield* SubscriptionRef.make<ReadonlyArray<HubQueuedAction>>([]);
  const loops = yield* FiberMap.make<EnvironmentId, void, never>();
  /** The wake boat has not answered yet. A stop takes it out, so the next one starts over. */
  const wakes = new Map<EnvironmentId, symbol>();
  const locks = yield* KeyedLock.make<EnvironmentId>();
  /** One delivery at a time per machine, whoever started it, so the order holds. */
  const deliveryLocks = yield* KeyedLock.make<EnvironmentId>();
  /** A configuration read before a settings push would undo that push if it were used after it. */
  const configLocks = yield* KeyedLock.make<EnvironmentId>();
  const pokes = new Map<EnvironmentId, Latch.Latch>();
  const connections = new Map<EnvironmentId, HubRpcConnection>();
  const origins = new Map<EnvironmentId, string>();
  /** Saves everything there is to save on a machine that is about to stop. */
  const flushes = new Map<EnvironmentId, Effect.Effect<void>>();
  const shells = new Map<EnvironmentId, Effect.Effect<Option.Option<MirrorShell>>>();
  const drops = new Map<EnvironmentId, Latch.Latch>();
  /** A stopping sandbox answers until its last second, so it is left alone until boat is asked. */
  const stoppingUntil = new Map<EnvironmentId, number>();
  /** Stops that boat has not said are over. */
  const openStops = new Set<EnvironmentId>();
  /** Sandboxes boat reports as started that the hub has not connected to since. */
  const startingUntil = new Map<EnvironmentId, number>();
  const deliveries = new Map<string, Set<Deferred.Deferred<EncodedExit>>>();

  const getNode = (environmentId: EnvironmentId) =>
    SubscriptionRef.getUnsafe(nodesRef).get(environmentId);
  const patchNode = (environmentId: EnvironmentId, patch: Partial<HubNode>) =>
    SubscriptionRef.updateSome(nodesRef, (nodes) => {
      const node = nodes.get(environmentId);
      return node === undefined
        ? Option.none()
        : Option.some(new Map(nodes).set(environmentId, { ...node, ...patch }));
    });
  const publishQueue = store.queue.pipe(
    Effect.flatMap((queue) => SubscriptionRef.set(queueRef, queue.map(toQueued))),
    Effect.catch((error) => Effect.logWarning("The hub could not read its queue", { error })),
  );
  /** The queue decides what runs and in which order, so a delivery ends if this keeps failing. */
  const persist = <A>(effect: Effect.Effect<A, SqlError.SqlError>) =>
    effect.pipe(
      Effect.tapError((error) =>
        Effect.logWarning("The hub could not update its queue", { error }),
      ),
      Effect.retry(STORAGE_RETRY),
    );
  const queuedWakes = store.queue.pipe(
    Effect.map((queue) => queue.filter((action) => action.wakes && action.status === "queued")),
    Effect.orElseSucceed((): ReadonlyArray<HubStore.StoredAction> => []),
  );
  const pokeOf = (environmentId: EnvironmentId) => {
    const existing = pokes.get(environmentId);
    if (existing !== undefined) return existing;
    const created = Latch.makeUnsafe(false);
    pokes.set(environmentId, created);
    return created;
  };
  const recheck: HubNodes["Service"]["recheck"] = (environmentId) =>
    Effect.sync(() => pokeOf(environmentId).openUnsafe());

  /** Whether anyone was waiting for it. */
  const settle = (id: string, exit: EncodedExit) =>
    Effect.suspend(() => {
      const waiting = deliveries.get(id) ?? new Set();
      deliveries.delete(id);
      return Effect.forEach(waiting, (one) => Deferred.succeed(one, exit), { discard: true }).pipe(
        Effect.as(waiting.size > 0),
      );
    });

  const isWaking = (environmentId: EnvironmentId, now: number) =>
    wakes.has(environmentId) || (startingUntil.get(environmentId) ?? 0) > now;

  /** Under the lock deliveries are claimed with, so nothing on its way is taken for waiting. */
  const failWake = Effect.fn("HubNodes.failWake")(
    function* (environmentId: EnvironmentId, wakeId: symbol, message: string) {
      const now = yield* Clock.currentTimeMillis;
      // A newer wake has taken over what waits, or has already brought it up.
      if (wakes.get(environmentId) !== wakeId && isWaking(environmentId, now)) return;
      // What is queued once this lets go of the lock needs a wake of its own.
      wakes.delete(environmentId);
      // It came up all the same, so what waits for it is being delivered.
      if (connections.has(environmentId) && !stoppingUntil.has(environmentId)) return;
      yield* patchNode(environmentId, { status: "asleep", error: message });
      for (const action of yield* queuedWakes) {
        if (action.environmentId !== environmentId) continue;
        // Someone still waiting gets their draft back instead of a queued copy of it.
        const heard = yield* settle(action.id, dieExit(message));
        yield* persist(
          heard
            ? store.dequeue(action.id, false)
            : store.move(action.id, "queued", "failed", message),
        ).pipe(Effect.ignore);
      }
      yield* publishQueue;
    },
    (effect, environmentId) => locks.withLock(environmentId, effect),
  );

  /** What queues something calls this under the same lock, so an older wake cannot fail it. */
  const wake: HubNodes["Service"]["wake"] = Effect.fn("HubNodes.wake")(function* (environmentId) {
    const node = getNode(environmentId);
    if (node === undefined || !node.wakeable || node.status === "live") return;
    // Connected and taking what was queued, unless it is on its way down.
    if (connections.has(environmentId) && !stoppingUntil.has(environmentId)) return;
    const now = yield* Clock.currentTimeMillis;
    if (isWaking(environmentId, now)) return;
    const wakeId = Symbol();
    wakes.set(environmentId, wakeId);
    yield* patchNode(environmentId, { status: "waking", error: null });
    // One that is stopping still answers, and what it got now could be lost with it.
    if (!stoppingUntil.has(environmentId)) yield* recheck(environmentId);
    yield* sandboxes.wake(environmentId).pipe(
      Effect.andThen(Clock.currentTimeMillis),
      Effect.tap((now) =>
        Effect.sync(() => {
          if (wakes.get(environmentId) !== wakeId) return;
          stoppingUntil.delete(environmentId);
          openStops.delete(environmentId);
          if (!connections.has(environmentId)) startingUntil.set(environmentId, now + STARTING_MS);
        }),
      ),
      Effect.andThen(recheck(environmentId)),
      Effect.catch((error) => failWake(environmentId, wakeId, error.message)),
      Effect.ensuring(
        Effect.sync(() => {
          if (wakes.get(environmentId) === wakeId) wakes.delete(environmentId);
        }),
      ),
      Effect.forkIn(scope),
    );
  }, Effect.uninterruptible);

  // Wakes also start elsewhere: the Wake button, agents, and the alarms ask boat directly.
  yield* sandboxes.beforeWakes(
    Effect.fnUntraced(function* (environmentId) {
      const stoppedAt = (stoppingUntil.get(environmentId) ?? 0) - STOPPING_MS;
      yield* wake(environmentId);
      // A sandbox that is about to stop still looks up; asked now, it would not be started.
      yield* Effect.sleep(
        Math.max(0, stoppedAt + STOP_SETTLE_MS - (yield* Clock.currentTimeMillis)),
      );
    }),
  );

  /** Sends what is queued, in order, and opens the machine to clients once nothing is left. */
  const deliverQueued = Effect.fn("HubNodes.deliverQueued")(function* (
    environmentId: EnvironmentId,
    connection: HubRpcConnection,
  ) {
    yield* persist(store.release(environmentId));
    for (;;) {
      const claimed = yield* locks.withLock(
        environmentId,
        Effect.suspend(() =>
          // What a machine on its way down got now could be lost with it.
          connections.get(environmentId) !== connection || stoppingUntil.has(environmentId)
            ? Effect.succeedNone
            : persist(store.claim(environmentId)).pipe(
                Effect.tap((next) =>
                  Option.isNone(next)
                    ? patchNode(environmentId, { status: "live", error: null })
                    : Effect.void,
                ),
              ),
        ),
      );
      if (Option.isNone(claimed)) return;
      const action = claimed.value;
      yield* publishQueue;
      const exit = yield* connection.request(action.tag, action.payload).pipe(
        Effect.timeoutOrElse({
          duration: DELIVERY_TIMEOUT,
          orElse: () => Effect.succeed(dieExit("The machine did not answer in time.")),
        }),
        Effect.onError(() =>
          // The next delivery releases it too, so a failure here loses nothing.
          (HubStore.isRepeatable(action)
            ? store.move(action.id, "delivering", "queued", null)
            : settle(
                action.id,
                dieExit("The connection dropped before the answer. Check whether it went through."),
              ).pipe(Effect.andThen(store.dequeue(action.id, true)))
          ).pipe(Effect.ignore({ log: true }), Effect.andThen(publishQueue)),
        ),
      );
      const heard = yield* settle(action.id, exit);
      if (exit._tag === "Success" || heard) yield* persist(store.dequeue(action.id, true));
      else yield* persist(store.move(action.id, "delivering", "failed", exitMessage(exit)));
      yield* publishQueue;
    }
  });
  const deliverThenOpen = (environmentId: EnvironmentId, connection: HubRpcConnection) =>
    deliveryLocks.withLock(environmentId, deliverQueued(environmentId, connection));

  const syncSettings = (
    environmentId: EnvironmentId,
    connection: HubRpcConnection,
    config: unknown,
  ) =>
    Predicate.isObject(config) && "settings" in config
      ? settings.sync(environmentId, config.settings, (patch) =>
          connection.request(WS_METHODS.serverUpdateSettings, { patch }).pipe(
            Effect.map((exit) => exit._tag === "Success"),
            Effect.orElseSucceed(() => false),
          ),
        )
      : Effect.void;

  const readConfig = Effect.fn("HubNodes.readConfig")(
    function* (environmentId: EnvironmentId, connection: HubRpcConnection) {
      const exit = yield* connection
        .request(WS_METHODS.serverGetConfig, {})
        .pipe(Effect.timeout(REQUEST_TIMEOUT));
      if (exit._tag === "Failure") return;
      yield* store.saveRead(environmentId, MIRROR_KEYS.config, exit.value);
      yield* syncSettings(environmentId, connection, exit.value);
    },
    (effect, environmentId) => configLocks.withLock(environmentId, effect),
  );

  /** Keeps the saved copy current for as long as the connection lasts. */
  const mirror = Effect.fn("HubNodes.mirror")(function* (
    environmentId: EnvironmentId,
    url: string,
    token: string,
    connection: HubRpcConnection,
  ) {
    const saved = yield* store.read(environmentId, MIRROR_KEYS.threadVersions);
    const kept = yield* store.savedKeys(environmentId, MIRROR_KEYS.thread(""));
    const versions = new Map<string, string>(
      Option.isSome(saved) && Predicate.isObject(saved.value.value)
        ? Object.entries(saved.value.value).flatMap(([id, version]) =>
            typeof version === "string" && kept.has(MIRROR_KEYS.thread(id))
              ? [[id, version] as const]
              : [],
          )
        : [],
    );
    /** A slow save that ends after a newer one would leave the older copy. */
    const saving = yield* Semaphore.make(1);
    let seenSavedAt = 0;
    const runningSavedAt = new Map<string, number>();
    let shell: MirrorShell | undefined;
    const listed = yield* Deferred.make<void>();
    shells.set(
      environmentId,
      Deferred.await(listed).pipe(
        Effect.timeoutOption(REQUEST_TIMEOUT),
        Effect.map(() => Option.fromNullishOr(shell)),
      ),
    );
    let savedShell: MirrorShell | undefined;
    let shellSavedAt = 0;

    const get = Effect.fn("HubNodes.get")(function* (path: string) {
      const response = yield* httpClient.execute(
        HttpClientRequest.get(`${url}${path}`).pipe(
          HttpClientRequest.bearerToken(token),
          HttpClientRequest.setHeader(
            ORCHESTRATION_PROTOCOL_HEADER,
            ORCHESTRATION_PROTOCOL_VERSION_TEXT,
          ),
        ),
      );
      if (response.status !== 200) return Option.none<unknown>();
      return Option.some<unknown>(yield* response.json);
    }, Effect.timeout(REQUEST_TIMEOUT));

    const saveThread = Effect.fn("HubNodes.saveThread")(
      function* (thread: MirrorRow, version: string) {
        const path = `/api/orchestration/threads/${encodeURIComponent(thread.id)}`;
        const snapshot = yield* get(`${path}/bounded`);
        if (Option.isNone(snapshot)) return;
        if (
          !(yield* store.saveRead(environmentId, MIRROR_KEYS.thread(thread.id), snapshot.value))
        ) {
          return;
        }
        versions.set(thread.id, version);
        // A transcript that is still moving gets new cursors by the time it is read.
        if (isRunning(thread)) return;
        let page: unknown = snapshot.value;
        for (let index = 0; index < MIRRORED_HISTORY_PAGES; index += 1) {
          const cursor: unknown = Predicate.isObject(page)
            ? "historyCursor" in page
              ? page.historyCursor
              : "nextCursor" in page
                ? page.nextCursor
                : undefined
            : undefined;
          if (typeof cursor !== "string") return;
          const key = MIRROR_KEYS.history(thread.id, cursor);
          const known = yield* store.read(environmentId, key);
          if (Option.isSome(known)) {
            page = known.value.value;
            continue;
          }
          const next = yield* get(`${path}/history?cursor=${encodeURIComponent(cursor)}`);
          if (Option.isNone(next)) return;
          yield* store.saveRead(environmentId, key, next.value);
          page = next.value;
        }
      },
      Effect.catchCause((cause) => Effect.logDebug("A transcript was not saved", { cause })),
    );

    const saveChanges = Effect.fn("HubNodes.saveChanges")(function* (everything: boolean) {
      if (shell === undefined) return;
      const now = yield* Clock.currentTimeMillis;
      const current = shell;
      const listedIds = new Set(current.threads.map(({ id }) => id));
      for (const id of versions.keys()) if (!listedIds.has(id)) versions.delete(id);
      const due = staleThreads(current, versions, MIRRORED_THREADS).filter(({ thread }) => {
        if (everything || !isRunning(thread)) return true;
        if (now - (runningSavedAt.get(thread.id) ?? 0) < RUNNING_SAVE_MS) return false;
        runningSavedAt.set(thread.id, now);
        return true;
      });
      yield* Effect.forEach(due, ({ thread, version }) => saveThread(thread, version), {
        concurrency: 3,
        discard: true,
      });
      if (due.length > 0) {
        yield* store.saveRead(
          environmentId,
          MIRROR_KEYS.threadVersions,
          Object.fromEntries(versions),
        );
      }
      if (current !== savedShell && (everything || now - shellSavedAt >= SHELL_SAVE_MS)) {
        yield* store.saveRead(environmentId, MIRROR_KEYS.shell, current);
        savedShell = current;
        shellSavedAt = now;
      }
      if (now - seenSavedAt >= SEEN_SAVE_MS) {
        yield* store.saveRead(environmentId, MIRROR_KEYS.seen, now);
        seenSavedAt = now;
      }
    });
    const saveAll = (everything: boolean) => saving.withPermit(saveChanges(everything));
    /** The list as it is now, because the last changes may still be on their way here. */
    const readShellNow = get("/api/orchestration/shell").pipe(
      Effect.map((sent) => {
        const next = Option.flatMap(sent, decodeMirrorShell);
        if (Option.isNone(next)) return;
        if (shell !== undefined && next.value.snapshotSequence < shell.snapshotSequence) return;
        shell = applyShellItem(shell, { kind: "snapshot", snapshot: next.value });
      }),
      Effect.ignore,
    );

    const watchShell = connection
      .stream(ORCHESTRATION_V2_WS_METHODS.subscribeShell, { requestCompletionMarker: true })
      .pipe(
        Stream.runForEach((item) =>
          Effect.suspend(() => {
            shell = applyShellItem(shell, item);
            return shell === undefined ? Effect.void : Deferred.succeed(listed, undefined);
          }),
        ),
      );
    /** A new worktree needs a branch to start from, also while the machine is off. */
    const saveBranches = Deferred.await(listed).pipe(
      Effect.andThen(
        Effect.suspend(() =>
          Effect.forEach(
            new Set((shell?.projects ?? []).map(({ workspaceRoot }) => workspaceRoot)),
            (cwd) =>
              typeof cwd !== "string"
                ? Effect.void
                : connection
                    .request(WS_METHODS.vcsListRefs, { cwd, limit: MIRRORED_BRANCHES })
                    .pipe(
                      Effect.timeout(REQUEST_TIMEOUT),
                      Effect.flatMap((exit) =>
                        exit._tag === "Success"
                          ? store.saveRead(environmentId, MIRROR_KEYS.branches(cwd), exit.value)
                          : Effect.void,
                      ),
                      Effect.ignore,
                    ),
            { discard: true },
          ),
        ),
      ),
    );
    const watchConfig = connection.stream(WS_METHODS.subscribeServerConfig, {}).pipe(
      Stream.debounce("2 seconds"),
      Stream.runForEach(() => readConfig(environmentId, connection)),
    );
    const watchWhole = (tag: string) =>
      connection
        .stream(tag, {})
        .pipe(
          Stream.runForEach((value) =>
            store.saveRead(environmentId, MIRROR_KEYS.stream(tag), withoutWebhooks(value)),
          ),
        );
    const answerNode = connection.stream(HUB_WS_METHODS.attach, { environmentId: self }).pipe(
      Stream.runForEach((value) => {
        const event = Option.getOrUndefined(decodeAttachEvent(value));
        if (event === undefined || event.type !== "flush") return Effect.void;
        return standDown(environmentId).pipe(
          Effect.flatMap(() =>
            connection.request(HUB_WS_METHODS.respond, {
              id: event.id,
              response: encodeResponse({ type: "flushed" }),
            }),
          ),
          Effect.andThen(dropConnection(environmentId)),
          Effect.ignore,
          Effect.forkScoped,
        );
      }),
      Effect.scoped,
    );

    flushes.set(
      environmentId,
      Effect.forEach(
        [
          readConfig(environmentId, connection),
          readShellNow.pipe(Effect.andThen(saveAll(true))),
          saveBranches,
        ],
        (task) => Effect.ignore(task),
        {
          concurrency: "unbounded",
          discard: true,
        },
      ),
    );
    yield* Effect.addFinalizer(() => {
      flushes.delete(environmentId);
      shells.delete(environmentId);
      const current = shell;
      return Effect.gen(function* () {
        const now = yield* Clock.currentTimeMillis;
        yield* store.saveRead(environmentId, MIRROR_KEYS.seen, now);
        if (current !== undefined && current !== savedShell) {
          yield* store.saveRead(environmentId, MIRROR_KEYS.shell, current);
        }
        yield* patchNode(environmentId, { savedAt: DateTime.makeUnsafe(now) });
      });
    });
    yield* Effect.forEach(
      [
        readConfig(environmentId, connection),
        watchShell,
        watchConfig,
        watchWhole(WS_METHODS.scheduledTasksSubscribe),
        watchWhole(WS_METHODS.homeWidgetsSubscribe),
        answerNode,
        saveBranches,
        saveAll(false).pipe(Effect.repeat(Schedule.spaced(MIRROR_TICK))),
        connection
          .request(ORCHESTRATION_V2_WS_METHODS.getArchivedShellSnapshot, {})
          .pipe(
            Effect.flatMap((exit) =>
              exit._tag === "Success"
                ? store.saveRead(
                    environmentId,
                    MIRROR_KEYS.rpc(ORCHESTRATION_V2_WS_METHODS.getArchivedShellSnapshot, {}),
                    exit.value,
                  )
                : Effect.void,
            ),
          ),
      ],
      (task) => Effect.ignore(task),
      { concurrency: "unbounded", discard: true },
    );
  });

  const dropConnection = (environmentId: EnvironmentId) =>
    Effect.sync(() => drops.get(environmentId)?.openUnsafe());

  /** Saves a machine's last changes and stops relying on it, because it is about to go. */
  const standDown = Effect.fn("HubNodes.standDown")(
    function* (environmentId: EnvironmentId) {
      const stopFrom = (now: number) =>
        Effect.sync(() => stoppingUntil.set(environmentId, now + STOPPING_MS));
      wakes.delete(environmentId);
      // No delivery takes another action from here on, and the one under way gets to end.
      yield* locks.withLock(environmentId, Clock.currentTimeMillis.pipe(Effect.flatMap(stopFrom)));
      if (!connections.has(environmentId)) return;
      yield* deliveryLocks
        .withLock(environmentId, Effect.void)
        .pipe(Effect.timeoutOption(LAST_DELIVERY_TIMEOUT));
      const flush = flushes.get(environmentId) ?? Effect.void;
      if (Option.isNone(yield* flush.pipe(Effect.timeoutOption(FLUSH_TIMEOUT)))) {
        yield* Effect.logWarning("The hub ran out of time to save a stopping machine", {
          environmentId,
        });
      }
      const now = yield* Clock.currentTimeMillis;
      yield* stopFrom(now);
      // From here on clients read what was just saved.
      yield* locks.withLock(
        environmentId,
        patchNode(environmentId, { status: "asleep", savedAt: DateTime.makeUnsafe(now) }),
      );
    },
    (effect, environmentId) =>
      // Whoever asked for the stop left before it came, and a new connection takes the queue up again.
      Effect.onInterrupt(effect, () =>
        Effect.sync(() => stoppingUntil.delete(environmentId)).pipe(
          Effect.andThen(dropConnection(environmentId)),
        ),
      ),
  );
  yield* sandboxes.beforeStops((environmentId) =>
    Effect.sync(() => startingUntil.delete(environmentId)).pipe(
      Effect.andThen(standDown(environmentId)),
      Effect.andThen(dropConnection(environmentId)),
    ),
  );

  /** One connection to a machine, from the first answer to the last. */
  const session = Effect.fn("HubNodes.session")(function* (
    environmentId: EnvironmentId,
    route: HubUpstream.HubRoute,
  ) {
    yield* store.saveRead(environmentId, MIRROR_KEYS.descriptor, route.descriptor);
    const token = yield* upstream.token(environmentId, HUB_SCOPES);
    const connection = yield* connectRpc(rpcSocketUrl(route.url), {
      authorization: `Bearer ${token}`,
    }).pipe(
      Effect.tapError(() => upstream.verify(environmentId, HUB_SCOPES, token)),
      Effect.mapError(
        (error) => new HubError({ message: `The hub could not connect: ${error.message}` }),
      ),
    );
    // The stop began while this was connecting, too early for it to be dropped.
    if (stoppingUntil.has(environmentId)) return;
    const dropped = Latch.makeUnsafe(false);
    drops.set(environmentId, dropped);
    connections.set(environmentId, connection);
    startingUntil.delete(environmentId);
    origins.set(environmentId, route.url);
    yield* Effect.addFinalizer(() =>
      Effect.sync(() => {
        if (connections.get(environmentId) === connection) connections.delete(environmentId);
      }),
    );
    yield* mirror(environmentId, route.url, token, connection).pipe(Effect.forkScoped);
    yield* deliverThenOpen(environmentId, connection).pipe(
      Effect.catch((error) =>
        error._tag === "SqlError"
          ? Effect.fail(new HubError({ message: `The hub's queue failed: ${error.message}` }))
          : Effect.void,
      ),
    );
    yield* Effect.raceFirst(connection.closed, dropped.await);
  }, Effect.scoped);

  /** Whether boat is stopping it, or none when boat does not say. */
  const stoppingAtBoat = (environmentId: EnvironmentId) =>
    getNode(environmentId)?.wakeable === true
      ? sandboxes.power(environmentId).pipe(
          Effect.map((power) => Option.getOrNull(power) === "stopping"),
          Effect.option,
        )
      : Effect.succeedSome(false);

  const loop = Effect.fn("HubNodes.loop")(function* (environmentId: EnvironmentId) {
    const poke = pokeOf(environmentId);
    let blindChecks = 0;
    /** Where to connect, or none while the machine is away or on its way down. */
    const findRoute = Effect.gen(function* () {
      const until = stoppingUntil.get(environmentId);
      if (until !== undefined && until > (yield* Clock.currentTimeMillis)) return Option.none();
      if (until !== undefined) openStops.add(environmentId);
      const route = yield* upstream.route(environmentId);
      let stopping = false;
      if (Option.isSome(route) || openStops.has(environmentId)) {
        const answer = yield* stoppingAtBoat(environmentId);
        blindChecks = Option.isNone(answer) ? blindChecks + 1 : 0;
        stopping = Option.getOrElse(
          answer,
          () => openStops.has(environmentId) && blindChecks < STOP_BLIND_CHECKS,
        );
      }
      // Another stop or a finished wake may have come in between.
      if (stoppingUntil.get(environmentId) !== until) return Option.none();
      if (!stopping) {
        openStops.delete(environmentId);
        stoppingUntil.delete(environmentId);
        return route;
      }
      openStops.add(environmentId);
      stoppingUntil.set(environmentId, (yield* Clock.currentTimeMillis) + STOP_RECHECK_MS);
      return Option.none();
    });
    for (;;) {
      poke.closeUnsafe();
      const route = yield* findRoute;
      if (Option.isSome(route)) {
        yield* session(environmentId, route.value).pipe(
          Effect.catch((error) => patchNode(environmentId, { error: error.message })),
        );
        // A dropped connection to a machine that still answers is no outage.
        if (
          !stoppingUntil.has(environmentId) &&
          Option.isSome(yield* upstream.route(environmentId))
        ) {
          const node = getNode(environmentId);
          if (node?.error === null) {
            yield* Effect.sleep("500 millis");
            continue;
          }
        }
      }
      const node = getNode(environmentId);
      if (node === undefined) return;
      const waking = isWaking(environmentId, yield* Clock.currentTimeMillis);
      yield* patchNode(environmentId, {
        status: waking ? "waking" : node.wakeable ? "asleep" : "offline",
      });
      const queued = SubscriptionRef.getUnsafe(queueRef).filter(
        (action) => action.environmentId === environmentId && action.status === "queued",
      );
      // It went away before it got everything, so what is left asks for it again.
      if (node.wakeable && !waking && !stoppingUntil.has(environmentId) && queued.length > 0) {
        const pending = yield* queuedWakes;
        if (pending.some((action) => action.environmentId === environmentId)) {
          yield* wake(environmentId);
        }
      }
      const wait = waking ? RETRY_MS.waking : queued.length > 0 ? RETRY_MS.queued : RETRY_MS.idle;
      yield* poke.await.pipe(Effect.timeoutOption(wait));
    }
  });

  const refreshRoster = Effect.fn("HubNodes.refreshRoster")(function* () {
    const rows = yield* links.list;
    const known = SubscriptionRef.getUnsafe(nodesRef);
    const describe = Effect.fnUntraced(function* (link: PeerLinkSummary) {
      const sandbox = yield* sandboxes
        .sandboxFor(link.environmentId)
        .pipe(Effect.orElseSucceed(Option.none));
      const existing = known.get(link.environmentId);
      const saved =
        existing === undefined
          ? yield* store.read(link.environmentId, MIRROR_KEYS.seen)
          : Option.none();
      const wakeable = Option.isSome(sandbox);
      const node: HubNode = {
        ...(existing ?? {
          status: wakeable ? "asleep" : "offline",
          savedAt: Option.isSome(saved) ? DateTime.makeUnsafe(saved.value.savedAt) : null,
          error: null,
        }),
        environmentId: link.environmentId,
        label: link.label,
        url: origins.get(link.environmentId) ?? link.urls.find(isOwnAddress) ?? null,
        wakeable,
        linkExpiresAt: link.expiresAt,
      };
      return [link.environmentId, node] as const;
    });
    const next = new Map(yield* Effect.forEach(rows, describe));
    // Statuses may have moved while the links were read.
    yield* SubscriptionRef.updateSome(nodesRef, (current) => {
      for (const [id, node] of next) {
        const latest = current.get(id);
        if (latest === undefined) continue;
        const { status, savedAt, error } = latest;
        next.set(id, { ...node, status, savedAt, error });
      }
      // Every client goes through the whole roster again when it is published.
      return Equal.equals([...current.values()], [...next.values()])
        ? Option.none()
        : Option.some(next);
    });
    yield* listed.open;
    for (const id of next.keys()) {
      yield* FiberMap.run(loops, id, loop(id), { onlyIfMissing: true });
    }
    for (const id of known.keys()) if (!next.has(id)) yield* FiberMap.remove(loops, id);
  });

  const submit: HubNodes["Service"]["submit"] = Effect.fn("HubNodes.submit")(function* (action) {
    const queued = yield* locks.withLock(
      action.environmentId,
      Effect.gen(function* () {
        const node = getNode(action.environmentId);
        if (node === undefined) {
          return yield* new HubError({ message: "This hub does not know that machine." });
        }
        if (node.status === "live") return false;
        const earlier = (yield* store.queue).filter((other) => supersedes(action, other));
        const underway = earlier.find(({ status }) => status === "delivering");
        if (underway !== undefined && action.kind === "launch") {
          if (!sameLaunch(action.payload, underway.payload)) {
            return yield* new HubError({
              message: "The machine is already starting this thread with your earlier message.",
            });
          }
          // The machine takes a thread's launch once, so this one gets the first one's answer.
          const waiting = deliveries.get(underway.id) ?? new Set();
          for (const one of deliveries.get(action.id) ?? []) waiting.add(one);
          deliveries.delete(action.id);
          deliveries.set(underway.id, waiting);
          if (action.wakes) yield* wake(action.environmentId);
          return true;
        }
        const replaced = earlier.filter(({ status }) => status !== "delivering");
        const result = yield* store.enqueue(
          { ...action, status: "queued", error: null, createdAt: yield* Clock.currentTimeMillis },
          replaced.map(({ id }) => id),
        );
        if (result === "taken") {
          return yield* new HubError({ message: "Another request already has this id." });
        }
        for (const { id } of replaced) {
          yield* settle(id, dieExit("A newer request took its place."));
        }
        if (action.wakes) yield* wake(action.environmentId);
        return true;
      }).pipe(
        Effect.catchTags({
          SqlError: (error) =>
            new HubError({ message: `The hub could not queue it: ${error.message}` }),
        }),
      ),
    );
    if (!queued) return false;
    yield* publishQueue;
    return true;
  });

  const submitAndWait: HubNodes["Service"]["submitAndWait"] = Effect.fn("HubNodes.submitAndWait")(
    function* (action) {
      const answer = yield* Deferred.make<EncodedExit>();
      const waiting = deliveries.get(action.id) ?? new Set();
      deliveries.set(action.id, waiting.add(answer));
      return yield* submit(action).pipe(
        Effect.flatMap((queued) =>
          queued ? Effect.asSome(Deferred.await(answer)) : Effect.succeedNone,
        ),
        Effect.ensuring(
          Effect.sync(() => {
            // It may wait for an equal launch by now.
            for (const [id, answers] of deliveries) {
              if (answers.delete(answer) && answers.size === 0) deliveries.delete(id);
            }
          }),
        ),
      );
    },
  );

  const cancel: HubNodes["Service"]["cancel"] = Effect.fn("HubNodes.cancel")(function* (id) {
    const cancelled = yield* store.dequeue(id, false).pipe(Effect.orElseSucceed(() => false));
    if (cancelled) {
      yield* settle(id, dieExit("Cancelled before it was delivered."));
      yield* publishQueue;
    }
    return cancelled;
  });

  const retry: HubNodes["Service"]["retry"] = Effect.fn("HubNodes.retry")(function* (id) {
    const storageFailed = (error: SqlError.SqlError) =>
      new HubError({ message: `The hub could not update its queue: ${error.message}` });
    const action = (yield* store.queue.pipe(Effect.mapError(storageFailed))).find(
      (candidate) => candidate.id === id,
    );
    if (action === undefined) {
      return yield* new HubError({ message: "That action is no longer queued." });
    }
    const { environmentId } = action;
    const connection = yield* locks.withLock(
      environmentId,
      Effect.gen(function* () {
        yield* store.move(id, "failed", "queued", null).pipe(Effect.mapError(storageFailed));
        if (getNode(environmentId)?.status === "live") {
          const live = connections.get(environmentId);
          if (live !== undefined) return live;
        }
        yield* wake(environmentId);
        return undefined;
      }),
    );
    yield* publishQueue;
    if (connection !== undefined) {
      yield* deliverThenOpen(environmentId, connection).pipe(
        // A new connection puts back whatever this one still held.
        Effect.catch(() => dropConnection(environmentId)),
        Effect.forkIn(scope),
      );
      return;
    }
    yield* recheck(environmentId);
  });

  const request: HubNodes["Service"]["request"] = Effect.fn("HubNodes.request")(
    function* (environmentId, tag, payload) {
      const connection = connections.get(environmentId);
      if (connection === undefined) {
        return yield* new HubError({
          message: `${getNode(environmentId)?.label ?? "The machine"} is not connected.`,
        });
      }
      return yield* connection
        .request(tag, payload)
        .pipe(Effect.mapError((error) => new HubError({ message: error.message })));
    },
  );

  const readShell: HubNodes["Service"]["shell"] = Effect.fn("HubNodes.shell")((environmentId) =>
    Effect.suspend(() => {
      const current = shells.get(environmentId);
      return current === undefined ? Effect.succeedNone : current;
    }),
  );

  const refresh = refreshRoster().pipe(
    Effect.catchCause((cause) => Effect.logWarning("The hub could not list machines", { cause })),
  );
  /** What was queued before a restart still deserves its sandbox. */
  const resumeQueued = queuedWakes.pipe(
    Effect.flatMap((queue) =>
      Effect.forEach(new Set(queue.map(({ environmentId }) => environmentId)), wake, {
        discard: true,
      }),
    ),
  );
  yield* publishQueue;
  yield* refresh.pipe(
    Effect.andThen(resumeQueued),
    Effect.andThen(Effect.sleep(ROSTER_INTERVAL)),
    Effect.andThen(refresh.pipe(Effect.repeat(Schedule.spaced(ROSTER_INTERVAL)))),
    Effect.forkScoped,
  );
  yield* settings.changes.pipe(
    Stream.debounce("500 millis"),
    Stream.runForEach(() =>
      Effect.forEach(
        [...connections],
        ([environmentId, connection]) => readConfig(environmentId, connection).pipe(Effect.ignore),
        { concurrency: "unbounded", discard: true },
      ),
    ),
    Effect.forkScoped,
  );

  const node: HubNodes["Service"]["node"] = Effect.fn("HubNodes.node")((environmentId) =>
    listed.await.pipe(Effect.map(() => Option.fromNullishOr(getNode(environmentId)))),
  );
  const origin: HubNodes["Service"]["origin"] = Effect.fn("HubNodes.origin")((environmentId) =>
    Effect.sync(() =>
      getNode(environmentId)?.status === "live"
        ? Option.fromNullishOr(origins.get(environmentId))
        : Option.none(),
    ),
  );
  const awaitTurn: HubNodes["Service"]["awaitTurn"] = Effect.fn("HubNodes.awaitTurn")(
    (environmentId, live) =>
      SubscriptionRef.changes(nodesRef).pipe(
        Stream.filter((nodes) => (nodes.get(environmentId)?.status === "live") === live),
        Stream.take(1),
        Stream.runDrain,
      ),
  );

  return HubNodes.of({
    nodes: listed.await.pipe(
      Effect.andThen(SubscriptionRef.get(nodesRef)),
      Effect.map((nodes) => [...nodes.values()]),
    ),
    nodeChanges: Stream.unwrap(
      Effect.as(
        listed.await,
        SubscriptionRef.changes(nodesRef).pipe(Stream.map((nodes) => [...nodes.values()])),
      ),
    ),
    node,
    origin,
    awaitTurn,
    queue: SubscriptionRef.get(queueRef),
    queueChanges: SubscriptionRef.changes(queueRef),
    submit,
    submitAndWait,
    cancel,
    retry,
    wake,
    shell: readShell,
    request,
    recheck,
  });
});

export const layer = Layer.effect(HubNodes, make);
