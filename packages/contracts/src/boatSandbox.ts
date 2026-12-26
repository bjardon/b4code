import * as Rpc from "effect/rpc/Rpc";
import * as Schema from "effect/Schema";

import { EnvironmentAuthorizationError } from "./auth.ts";
import { EnvironmentId, ProjectId, ThreadId, TrimmedNonEmptyString } from "./baseSchemas.ts";

/**
 * A boat.dev sandbox that runs another environment's server. The server that
 * holds its boat API key powers it on and off for clients and agents.
 */
export const BoatSandboxPower = Schema.Literals([
  "stopped",
  "starting",
  "running",
  "stopping",
  "failed",
]);
export type BoatSandboxPower = typeof BoatSandboxPower.Type;

export const BoatSandboxStatus = Schema.Struct({
  environmentId: EnvironmentId,
  sandboxId: TrimmedNonEmptyString,
  label: Schema.String,
  power: BoatSandboxPower,
  /** True once the sandbox's own server answers, which trails `running` by about a minute. */
  serverAnswering: Schema.Boolean,
  /** When boat stops it on its own, or null with auto-stop off or while stopped. */
  stopsAt: Schema.NullOr(Schema.DateTimeUtc),
  /** When the sandbox last turned off, from boat.dev, or null if never stopped. */
  stoppedAt: Schema.optional(Schema.NullOr(Schema.DateTimeUtc)),
  /** Last activity time reported by boat.dev while running, or null when unavailable. */
  lastActiveAt: Schema.optional(Schema.NullOr(Schema.DateTimeUtc)),
  /** boat's reason when `power` is `failed`. */
  error: Schema.NullOr(Schema.String),
});
export type BoatSandboxStatus = typeof BoatSandboxStatus.Type;

export const BoatSandboxListResult = Schema.Struct({
  sandboxes: Schema.Array(BoatSandboxStatus),
});
export type BoatSandboxListResult = typeof BoatSandboxListResult.Type;

export const BoatSandboxTarget = Schema.Struct({ environmentId: EnvironmentId });
export type BoatSandboxTarget = typeof BoatSandboxTarget.Type;

/** The machine the work is on now; the environment that is asked when absent. */
const sourceEnvironmentId = Schema.optionalKey(EnvironmentId);

export const BoatSandboxMoveThreadInput = Schema.Struct({
  sourceEnvironmentId,
  /** A thread there, with a git checkout. */
  threadId: ThreadId,
  /** The environment to continue it in. */
  environmentId: EnvironmentId,
});
export type BoatSandboxMoveThreadInput = typeof BoatSandboxMoveThreadInput.Type;

export const BoatSandboxMoveThreadResult = Schema.Struct({
  environmentId: EnvironmentId,
  threadId: ThreadId,
  projectId: ProjectId,
  worktreePath: Schema.String,
  branch: Schema.String,
});
export type BoatSandboxMoveThreadResult = typeof BoatSandboxMoveThreadResult.Type;

export const BoatSandboxSetupProjectInput = Schema.Struct({
  sourceEnvironmentId,
  /** A project there whose checkout has an `origin` remote. */
  projectId: ProjectId,
  environmentId: EnvironmentId,
});
export type BoatSandboxSetupProjectInput = typeof BoatSandboxSetupProjectInput.Type;

export const BoatSandboxSetupProjectResult = Schema.Struct({
  environmentId: EnvironmentId,
  projectId: ProjectId,
  workspaceRoot: Schema.String,
  /** False when the sandbox already had the project, so nothing was cloned. */
  cloned: Schema.Boolean,
  copiedFiles: Schema.Array(Schema.String),
  /** The setup command that ran, or null when the project has none. */
  setupCommand: Schema.NullOr(Schema.String),
});
export type BoatSandboxSetupProjectResult = typeof BoatSandboxSetupProjectResult.Type;

/** The longest a sandbox may be told to stay up in one go, idle or not. */
export const BOAT_MAX_AWAKE_MINUTES = 24 * 60;

/** Minutes without a running turn before a sandbox's own server stops it. */
export const BoatIdleStopMinutes = Schema.Int.check(
  Schema.isBetween({ minimum: 5, maximum: BOAT_MAX_AWAKE_MINUTES }),
);
export type BoatIdleStopMinutes = typeof BoatIdleStopMinutes.Type;

export const BoatIdleStopInput = Schema.Struct({ minutes: BoatIdleStopMinutes });
export type BoatIdleStopInput = typeof BoatIdleStopInput.Type;

/** Minutes to add to the sandbox's sleep deadline in one extend action (at most a day ahead). */
export const BoatExtendSleepMinutes = Schema.Int.check(
  Schema.isBetween({ minimum: 1, maximum: BOAT_MAX_AWAKE_MINUTES }),
);
export type BoatExtendSleepMinutes = typeof BoatExtendSleepMinutes.Type;

export const BoatExtendSleepInput = Schema.Struct({ minutes: BoatExtendSleepMinutes });
export type BoatExtendSleepInput = typeof BoatExtendSleepInput.Type;

export const BoatExtendSleepResult = Schema.Struct({
  /** New boat auto-stop deadline after extending. */
  stopsAt: Schema.DateTimeUtc,
});
export type BoatExtendSleepResult = typeof BoatExtendSleepResult.Type;

export class BoatSandboxError extends Schema.TaggedError<BoatSandboxError>()("BoatSandboxError", {
  message: Schema.String,
}) {}

export const BOAT_SANDBOX_WS_METHODS = {
  list: "boatSandboxes.list",
  wake: "boatSandboxes.wake",
  stop: "boatSandboxes.stop",
  moveThread: "boatSandboxes.moveThread",
  setupProject: "boatSandboxes.setupProject",
  idleStop: "boatSandboxes.idleStop",
  setIdleStop: "boatSandboxes.setIdleStop",
  extendSleep: "boatSandboxes.extendSleep",
} as const;

const error = Schema.Union([BoatSandboxError, EnvironmentAuthorizationError]);

/** Joined into `WsRpcGroup`. */
export const BoatSandboxRpcs = [
  Rpc.make(BOAT_SANDBOX_WS_METHODS.list, {
    payload: Schema.Struct({}),
    success: BoatSandboxListResult,
    error,
  }),
  Rpc.make(BOAT_SANDBOX_WS_METHODS.wake, {
    payload: BoatSandboxTarget,
    success: BoatSandboxStatus,
    error,
  }),
  Rpc.make(BOAT_SANDBOX_WS_METHODS.stop, {
    payload: BoatSandboxTarget,
    success: BoatSandboxStatus,
    error,
  }),
  Rpc.make(BOAT_SANDBOX_WS_METHODS.moveThread, {
    payload: BoatSandboxMoveThreadInput,
    success: BoatSandboxMoveThreadResult,
    error,
  }),
  Rpc.make(BOAT_SANDBOX_WS_METHODS.setupProject, {
    payload: BoatSandboxSetupProjectInput,
    success: BoatSandboxSetupProjectResult,
    error,
  }),
  /** Asked of the sandbox's own server; null when this server is not a sandbox that stops itself. */
  Rpc.make(BOAT_SANDBOX_WS_METHODS.idleStop, {
    payload: Schema.Struct({}),
    // `boat configure --idle-minutes` may have saved a value outside the choices this sets.
    success: Schema.NullOr(Schema.Number),
    error,
  }),
  Rpc.make(BOAT_SANDBOX_WS_METHODS.setIdleStop, {
    payload: BoatIdleStopInput,
    success: BoatIdleStopMinutes,
    error,
  }),
  /** Asked of the sandbox's own server; pushes both its idle keeper and boat's deadline forward. */
  Rpc.make(BOAT_SANDBOX_WS_METHODS.extendSleep, {
    payload: BoatExtendSleepInput,
    success: BoatExtendSleepResult,
    error,
  }),
] as const;
