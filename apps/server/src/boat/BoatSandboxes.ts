import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import {
  BoatSandboxError,
  type BoatExtendSleepResult,
  type BoatSandboxListResult,
  type BoatSandboxPower,
  type BoatSandboxStatus,
} from "@t3tools/contracts/boatSandbox";
import * as KeyedLock from "@t3tools/shared/KeyedLock";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import type * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Ref from "effect/Ref";
import * as Schedule from "effect/Schedule";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientRequest from "effect/http/HttpClientRequest";

import * as ServerConfig from "../config.ts";
import {
  type BoatApiSandbox,
  makeBoatApi,
  sandboxError,
  sandboxLastActiveAt,
  sandboxPower,
  sandboxStopError,
  sandboxStoppedAt,
  sandboxStopsAt,
} from "./BoatApi.ts";
import {
  BOAT_DEADLINE_MARGIN_MS,
  BOAT_MAX_DEADLINE_SECONDS,
  type BoatManagedSandbox,
  idleStopMinutes,
  readBoatConfig,
  writeIdleStopMinutes,
} from "./BoatConfig.ts";

/** boat is ready in ~20 s and b4-code answers about a minute later; allow for a slow host. */
const WAKE_TIMEOUT = "6 minutes";
/** An exact stop saves for minutes, and boat retries a failing one for five before it gives up. */
const STOP_TIMEOUT = "15 minutes";
const POLL_INTERVAL = "2 seconds";
/** A sandbox that answered this recently is not probed again before a forwarded call. */
const ANSWERED_FRESH_MS = 30_000;

/**
 * Powers the boat.dev sandboxes listed in this server's `boat.json`, each the
 * host of another environment. Clients and agents here wake one before they
 * act there, since a stopped sandbox cannot answer for itself.
 */
export class BoatSandboxes extends Context.Service<
  BoatSandboxes,
  {
    readonly list: Effect.Effect<BoatSandboxListResult, BoatSandboxError>;
    /** Resumes a stopped sandbox and returns once its server answers. */
    readonly wake: (
      environmentId: EnvironmentId,
    ) => Effect.Effect<BoatSandboxStatus, BoatSandboxError>;
    readonly stop: (
      environmentId: EnvironmentId,
    ) => Effect.Effect<BoatSandboxStatus, BoatSandboxError>;
    /** What boat says now, or none when this server does not power `environmentId`. */
    readonly power: (
      environmentId: EnvironmentId,
    ) => Effect.Effect<Option.Option<BoatSandboxPower>, BoatSandboxError>;
    /** Wakes `environmentId` when it is a sandbox this server powers; any other is left alone. */
    readonly ensureAwake: (environmentId: EnvironmentId) => Effect.Effect<void, BoatSandboxError>;
    readonly sandboxFor: (
      environmentId: EnvironmentId,
    ) => Effect.Effect<Option.Option<BoatManagedSandbox>, BoatSandboxError>;
    /** The idle window of the sandbox this server runs on, or null when it is not one. */
    readonly idleStop: Effect.Effect<number | null, BoatSandboxError>;
    readonly setIdleStop: (minutes: number) => Effect.Effect<number, BoatSandboxError>;
    /** Runs before a sandbox is stopped from here, while its server still answers. */
    readonly beforeStops: (
      hook: (environmentId: EnvironmentId) => Effect.Effect<void>,
    ) => Effect.Effect<void>;
    /** Runs first in every wake from here. */
    readonly beforeWakes: (
      hook: (environmentId: EnvironmentId) => Effect.Effect<void>,
    ) => Effect.Effect<void>;
    /** Epoch ms until which `extendSleep` keeps this sandbox from stopping on idle. */
    readonly extendedStopAt: Effect.Effect<number>;
    /** Adds `minutes` to this sandbox's current sleep deadline (clamped at boat's maximum). */
    readonly extendSleep: (
      minutes: number,
    ) => Effect.Effect<BoatExtendSleepResult, BoatSandboxError>;
  }
>()("t3/boat/BoatSandboxes") {}

const notManaged = (environmentId: EnvironmentId) =>
  new BoatSandboxError({
    message: `Environment ${environmentId} is not a boat sandbox this server powers. Add it with \`node fork/b4.ts boat configure\`.`,
  });

const without = <A>(map: ReadonlyMap<string, A>, key: string): ReadonlyMap<string, A> => {
  const next = new Map(map);
  next.delete(key);
  return next;
};

const make = Effect.gen(function* () {
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const serverConfig = yield* ServerConfig.ServerConfig;
  const httpClient = yield* HttpClient.HttpClient;
  const scope = yield* Effect.scope;
  const wakes = yield* Ref.make<
    ReadonlyMap<string, Deferred.Deferred<BoatSandboxStatus, BoatSandboxError>>
  >(new Map());
  const answeredAt = yield* Ref.make<ReadonlyMap<string, number>>(new Map());
  const extendedStopAtMs = yield* Ref.make(0);
  const beforeStop = yield* Ref.make<(environmentId: EnvironmentId) => Effect.Effect<void>>(
    () => Effect.void,
  );

  const beforeWake = yield* Ref.make<(environmentId: EnvironmentId) => Effect.Effect<void>>(
    () => Effect.void,
  );
  /** A wake that read the sandbox during a stop would take it for running. */
  const stopping = yield* KeyedLock.make<EnvironmentId>();

  const provided = <A, E>(
    effect: Effect.Effect<
      A,
      E,
      FileSystem.FileSystem | Path.Path | ServerConfig.ServerConfig | HttpClient.HttpClient
    >,
  ) =>
    effect.pipe(
      Effect.provideService(FileSystem.FileSystem, fileSystem),
      Effect.provideService(Path.Path, path),
      Effect.provideService(ServerConfig.ServerConfig, serverConfig),
      Effect.provideService(HttpClient.HttpClient, httpClient),
    );

  const loadConfig = provided(readBoatConfig());

  const resolve = Effect.fn("BoatSandboxes.resolve")(function* (environmentId: EnvironmentId) {
    const config = yield* loadConfig;
    if (Option.isNone(config)) return Option.none();
    const sandbox = config.value.sandboxes?.find(
      (candidate) => candidate.environmentId === environmentId,
    );
    if (sandbox === undefined) return Option.none();
    const api = yield* provided(makeBoatApi(config.value));
    return Option.some({ sandbox, api });
  });

  const require = (environmentId: EnvironmentId) =>
    resolve(environmentId).pipe(
      Effect.flatMap(
        Option.match({
          onNone: () => Effect.fail(notManaged(environmentId)),
          onSome: Effect.succeed,
        }),
      ),
    );

  const serverAnswers = Effect.fn("BoatSandboxes.serverAnswers")(function* (
    sandbox: BoatManagedSandbox,
  ) {
    const url = `${sandbox.url.replace(/\/+$/, "")}/.well-known/t3/environment`;
    const answered = yield* httpClient.execute(HttpClientRequest.get(url)).pipe(
      Effect.map((response) => response.status < 500),
      Effect.timeout("4 seconds"),
      Effect.orElseSucceed(() => false),
    );
    return answered;
  });

  /** Only once boat was seen not to be stopping it, since calls go ahead on this for a while. */
  const rememberAnswer = (environmentId: EnvironmentId) =>
    Clock.currentTimeMillis.pipe(
      Effect.flatMap((now) =>
        Ref.update(answeredAt, (map) => new Map(map).set(environmentId, now)),
      ),
    );

  const forgetAnswer = (environmentId: EnvironmentId) =>
    Ref.update(answeredAt, (map) => without(map, environmentId));

  const statusOf = (
    sandbox: BoatManagedSandbox,
    remote: BoatApiSandbox,
    serverAnswering: boolean,
  ): BoatSandboxStatus => ({
    environmentId: sandbox.environmentId,
    sandboxId: sandbox.id,
    label: sandbox.label,
    power: sandboxPower(remote),
    serverAnswering,
    stopsAt: sandboxStopsAt(remote),
    stoppedAt: sandboxStoppedAt(remote),
    lastActiveAt: sandboxLastActiveAt(remote),
    error: sandboxError(remote),
  });

  const readStatus = Effect.fn("BoatSandboxes.readStatus")(function* (
    sandbox: BoatManagedSandbox,
    api: Effect.Success<ReturnType<typeof makeBoatApi>>,
  ) {
    const remote = yield* api.get(sandbox.id);
    const answering = sandboxPower(remote) === "running" ? yield* serverAnswers(sandbox) : false;
    yield* answering ? rememberAnswer(sandbox.environmentId) : forgetAnswer(sandbox.environmentId);
    return statusOf(sandbox, remote, answering);
  });

  const list = Effect.gen(function* () {
    const config = yield* loadConfig;
    if (Option.isNone(config)) return { sandboxes: [] };
    const api = yield* provided(makeBoatApi(config.value));
    const sandboxes = yield* Effect.forEach(
      config.value.sandboxes ?? [],
      (sandbox) => readStatus(sandbox, api),
      { concurrency: "unbounded" },
    );
    return { sandboxes };
  }).pipe(Effect.withSpan("BoatSandboxes.list"));

  const pollUntil = <A>(
    read: Effect.Effect<A, BoatSandboxError>,
    done: (value: A) => boolean,
    what: string,
    timeout: Duration.Input = WAKE_TIMEOUT,
  ) =>
    read.pipe(
      // One unanswered request should not end a wait of minutes.
      Effect.retry({ times: 5, schedule: Schedule.spaced(POLL_INTERVAL) }),
      Effect.repeat({ until: done, schedule: Schedule.spaced(POLL_INTERVAL) }),
      Effect.timeoutOrElse({
        duration: timeout,
        orElse: () =>
          Effect.fail(new BoatSandboxError({ message: `Timed out waiting for ${what}.` })),
      }),
    );

  const stoppedAgain = (sandbox: BoatManagedSandbox) =>
    new BoatSandboxError({ message: `${sandbox.label} was stopped again before it was up.` });

  const runWake = Effect.fn("BoatSandboxes.runWake")(function* (environmentId: EnvironmentId) {
    const { sandbox, api } = yield* require(environmentId);
    yield* Effect.annotateCurrentSpan({ "boat.sandbox_id": sandbox.id });
    yield* (yield* Ref.get(beforeWake))(environmentId);
    let remote = yield* stopping.withLock(environmentId, api.get(sandbox.id));
    if (sandboxPower(remote) === "stopping") {
      remote = yield* pollUntil(
        api.get(sandbox.id),
        (next) => sandboxPower(next) !== "stopping",
        `${sandbox.label} to finish stopping`,
        STOP_TIMEOUT,
      );
    }
    const power = sandboxPower(remote);
    if (power === "failed") {
      return yield* new BoatSandboxError({
        message: `${sandbox.label} is in boat's ${remote.state} state: ${sandboxError(remote) ?? "no reason given"}.`,
      });
    }
    const stopFailed = sandboxStopError(remote) !== null;
    if (power === "stopped") yield* api.resume(sandbox.id);
    // boat keeps trying to stop it after a failed stop, until it is resumed. It is up either way.
    if (stopFailed) yield* api.resume(sandbox.id).pipe(Effect.ignore({ log: true }));
    if (power !== "running" || stopFailed) {
      remote = yield* pollUntil(
        api.get(sandbox.id),
        (next) => sandboxPower(next) === "running" || sandboxPower(next) === "failed",
        `${sandbox.label} to start`,
      );
      if (sandboxPower(remote) === "failed") {
        return yield* new BoatSandboxError({
          message: `${sandbox.label} failed to start: ${sandboxError(remote) ?? remote.state}.`,
        });
      }
    }
    const up = yield* pollUntil(
      Effect.all({ answered: serverAnswers(sandbox), remote: api.get(sandbox.id) }),
      ({ answered, remote }) => answered || sandboxPower(remote) !== "running",
      `${sandbox.label}'s server to answer`,
    );
    remote = up.remote;
    if (sandboxPower(remote) !== "running") {
      return yield* stoppedAgain(sandbox);
    }
    yield* rememberAnswer(environmentId);
    return statusOf(sandbox, remote, true);
  });

  // One wake per sandbox: later callers share it, and it outlives a caller that gives up.
  const wake = Effect.fn("BoatSandboxes.wake")(function* (environmentId: EnvironmentId) {
    const created = yield* Deferred.make<BoatSandboxStatus, BoatSandboxError>();
    const pending = yield* Ref.modify(wakes, (map) => {
      const existing = map.get(environmentId);
      return existing === undefined
        ? [created, new Map(map).set(environmentId, created)]
        : [existing, map];
    });
    if (pending === created) {
      yield* runWake(environmentId).pipe(
        // A stop answers it early.
        Effect.raceFirst(Deferred.await(created)),
        Effect.exit,
        // Before the answer, so whoever tries again on a failure does not get the same one.
        Effect.tap(
          Ref.update(wakes, (map) =>
            map.get(environmentId) === created ? without(map, environmentId) : map,
          ),
        ),
        Effect.flatMap((exit) => Deferred.done(created, exit)),
        Effect.forkIn(scope),
      );
    }
    return yield* Deferred.await(pending);
  });

  const stop = Effect.fn("BoatSandboxes.stop")(function* (environmentId: EnvironmentId) {
    const { sandbox, api } = yield* require(environmentId);
    yield* Effect.annotateCurrentSpan({ "boat.sandbox_id": sandbox.id });
    yield* stopping.withLock(
      environmentId,
      Effect.gen(function* () {
        const remote = yield* api.get(sandbox.id);
        if (sandboxPower(remote) !== "running" && sandboxPower(remote) !== "starting") return;
        yield* forgetAnswer(environmentId);
        // A wake asked for after this stop has to start the sandbox again, not share an older one.
        const dropped = yield* Ref.modify(wakes, (map) => [
          map.get(environmentId),
          without(map, environmentId),
        ]);
        if (dropped !== undefined) yield* Deferred.fail(dropped, stoppedAgain(sandbox));
        yield* (yield* Ref.get(beforeStop))(environmentId);
        yield* api.stop(sandbox.id);
      }),
    );
    yield* forgetAnswer(environmentId);
    return statusOf(sandbox, yield* api.get(sandbox.id), false);
  });

  const ensureAwake = Effect.fn("BoatSandboxes.ensureAwake")(function* (
    environmentId: EnvironmentId,
  ) {
    const resolved = yield* resolve(environmentId);
    if (Option.isNone(resolved)) return;
    if ((yield* Ref.get(wakes)).has(environmentId)) {
      yield* wake(environmentId);
      return;
    }
    const last = (yield* Ref.get(answeredAt)).get(environmentId);
    if (last !== undefined && (yield* Clock.currentTimeMillis) - last < ANSWERED_FRESH_MS) return;
    const { sandbox, api } = resolved.value;
    // Not while a stop is saving its last changes, when boat still calls it running.
    const isUp = yield* stopping.withLock(
      environmentId,
      Effect.gen(function* () {
        if (!(yield* serverAnswers(sandbox))) return false;
        const remote = yield* api.get(sandbox.id).pipe(Effect.option);
        // Nothing better to go by while boat is down, so ask it again before the next call.
        if (Option.isNone(remote)) return true;
        // It answers until it is frozen, and what it took by then could be lost.
        if (sandboxPower(remote.value) !== "running") return false;
        yield* rememberAnswer(environmentId);
        return true;
      }),
    );
    if (!isUp) yield* wake(environmentId);
  });

  return BoatSandboxes.of({
    list,
    wake,
    stop,
    power: Effect.fn("BoatSandboxes.power")(function* (environmentId) {
      const resolved = yield* resolve(environmentId);
      if (Option.isNone(resolved)) return Option.none();
      const { sandbox, api } = resolved.value;
      return Option.some(sandboxPower(yield* api.get(sandbox.id)));
    }),
    ensureAwake,
    sandboxFor: Effect.fn("BoatSandboxes.sandboxFor")(function* (environmentId) {
      return Option.map(yield* resolve(environmentId), ({ sandbox }) => sandbox);
    }),
    idleStop: loadConfig.pipe(
      Effect.map((config) =>
        Option.isSome(config) && config.value.self !== undefined
          ? idleStopMinutes(config.value.self)
          : null,
      ),
      Effect.withSpan("BoatSandboxes.idleStop"),
    ),
    setIdleStop: Effect.fn("BoatSandboxes.setIdleStop")(function* (minutes) {
      return yield* provided(writeIdleStopMinutes(minutes));
    }),
    beforeStops: Effect.fn("BoatSandboxes.beforeStops")((hook) => Ref.set(beforeStop, hook)),
    beforeWakes: Effect.fn("BoatSandboxes.beforeWakes")((hook) => Ref.set(beforeWake, hook)),
    extendedStopAt: Ref.get(extendedStopAtMs),
    extendSleep: Effect.fn("BoatSandboxes.extendSleep")(function* (minutes) {
      const config = yield* loadConfig;
      if (Option.isNone(config) || config.value.self === undefined) {
        return yield* new BoatSandboxError({
          message: "This server does not run on a boat sandbox that stops itself.",
        });
      }
      const self = config.value.self;
      const api = yield* provided(makeBoatApi(config.value));
      const remote = yield* api.get(self.id);
      const now = yield* Clock.currentTimeMillis;
      const remoteStopsAt = sandboxStopsAt(remote);
      const remoteStopMs =
        remoteStopsAt !== null
          ? DateTime.toEpochMillis(remoteStopsAt) - BOAT_DEADLINE_MARGIN_MS
          : now;
      const heldStopMs = yield* Ref.get(extendedStopAtMs);
      const baseStopMs = Math.max(now, remoteStopMs, heldStopMs);
      const maxStopMs = now + BOAT_MAX_DEADLINE_SECONDS * 1000 - BOAT_DEADLINE_MARGIN_MS;
      const nextStopMs = Math.min(maxStopMs, baseStopMs + minutes * 60_000);
      const deadlineMs = nextStopMs + BOAT_DEADLINE_MARGIN_MS;
      const ttlSeconds = Math.min(
        Math.max(60, Math.ceil((deadlineMs - now) / 1000)),
        BOAT_MAX_DEADLINE_SECONDS,
      );
      yield* api.extend(self.id, ttlSeconds);
      yield* Ref.set(extendedStopAtMs, nextStopMs);
      return { stopsAt: DateTime.makeUnsafe(deadlineMs) };
    }),
  });
});

export const layer = Layer.effect(BoatSandboxes, make);
