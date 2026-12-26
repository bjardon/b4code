import { EnvironmentId, TrimmedNonEmptyString } from "@t3tools/contracts/baseSchemas";
import { BOAT_MAX_AWAKE_MINUTES, BoatSandboxError } from "@t3tools/contracts/boatSandbox";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";

import * as ServerConfig from "../config.ts";

/** A sandbox this server powers for clients and agents, and the environment it runs. */
export const BoatManagedSandbox = Schema.Struct({
  id: TrimmedNonEmptyString,
  environmentId: EnvironmentId,
  label: TrimmedNonEmptyString,
  /** The sandbox server's base URL, polled after a resume until it answers. */
  url: TrimmedNonEmptyString,
  /** `user@host` for moving work there over SSH (Tailscale SSH on boatbox). */
  ssh: Schema.optional(TrimmedNonEmptyString),
  /** Where its server keeps worktrees. Defaults to `~/.b4-code/worktrees`. */
  worktreesDir: Schema.optional(TrimmedNonEmptyString),
});
export type BoatManagedSandbox = typeof BoatManagedSandbox.Type;

/** Set on the sandbox's own server, which stops the sandbox once it idles. */
export const BoatSelfSandbox = Schema.Struct({
  id: TrimmedNonEmptyString,
  idleStopMinutes: Schema.optional(Schema.Number),
});
export type BoatSelfSandbox = typeof BoatSelfSandbox.Type;

const DEFAULT_IDLE_STOP_MINUTES = 20;

/** Boat's deadline trails the idle stop, so this server's exact stop comes first. */
export const BOAT_DEADLINE_MARGIN_MS = 2 * 60_000;
/** A sandbox that is never extended still stops within a day. */
export const BOAT_MAX_DEADLINE_SECONDS = BOAT_MAX_AWAKE_MINUTES * 60;

export const idleStopMinutes = (self: BoatSelfSandbox) =>
  Math.min(self.idleStopMinutes ?? DEFAULT_IDLE_STOP_MINUTES, BOAT_MAX_AWAKE_MINUTES);

export const BoatConfigFile = Schema.Struct({
  apiKey: TrimmedNonEmptyString,
  apiUrl: Schema.optional(TrimmedNonEmptyString),
  sandboxes: Schema.optional(Schema.Array(BoatManagedSandbox)),
  self: Schema.optional(BoatSelfSandbox),
});
export type BoatConfigFile = typeof BoatConfigFile.Type;

const decodeConfig = Schema.decodeUnknownEffect(Schema.fromJsonString(BoatConfigFile));
const JsonObject = Schema.fromJsonString(Schema.Record(Schema.String, Schema.Unknown));
const decodeObject = Schema.decodeUnknownEffect(JsonObject);
const encodeObject = Schema.encodeEffect(JsonObject);

const boatConfigPath = Effect.gen(function* () {
  const { baseDir } = yield* ServerConfig.ServerConfig;
  // Beside `userdata`, written by `node fork/b4.ts boat configure`.
  return (yield* Path.Path).join(baseDir, "boat.json");
});

/** Re-read on each use, so `boat configure` applies without a restart. None when absent. */
export const readBoatConfig = Effect.fn("BoatConfig.read")(function* () {
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* boatConfigPath;
  const text = yield* fileSystem.readFileString(path).pipe(Effect.option);
  if (Option.isNone(text)) return Option.none<BoatConfigFile>();
  return Option.some(
    yield* decodeConfig(text.value).pipe(
      Effect.mapError(
        (cause) => new BoatSandboxError({ message: `${path} is not valid: ${cause.message}` }),
      ),
    ),
  );
});

/** Saves the idle window of the sandbox this server runs on; its idle check reads it on the next tick. */
export const writeIdleStopMinutes = Effect.fn("BoatConfig.writeIdleStopMinutes")(function* (
  minutes: number,
) {
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* boatConfigPath;
  const config = yield* readBoatConfig();
  if (Option.isNone(config) || config.value.self === undefined) {
    return yield* new BoatSandboxError({
      message: "This server does not run on a boat sandbox that stops itself.",
    });
  }
  const fail = (cause: { readonly message: string }) =>
    new BoatSandboxError({ message: `Could not save ${path}: ${cause.message}` });
  // Keep fields this server does not know, so a newer `boat configure` loses nothing.
  const raw = yield* fileSystem
    .readFileString(path)
    .pipe(Effect.flatMap(decodeObject), Effect.mapError(fail));
  const self = { ...config.value.self, idleStopMinutes: minutes };
  const text = yield* encodeObject({ ...raw, self }).pipe(Effect.mapError(fail));
  yield* fileSystem.writeFileString(path, `${text}\n`, { mode: 0o600 }).pipe(Effect.mapError(fail));
  return minutes;
});
