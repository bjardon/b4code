import * as Rpc from "effect/rpc/Rpc";
import * as Schema from "effect/Schema";

import { EnvironmentAuthorizationError } from "./auth.ts";
import {
  EnvironmentId,
  MessageId,
  NonNegativeInt,
  ProjectId,
  ThreadId,
  TrimmedNonEmptyString,
} from "./baseSchemas.ts";
import {
  BoatSandboxMoveThreadInput,
  BoatSandboxMoveThreadResult,
  BoatSandboxSetupProjectInput,
  BoatSandboxSetupProjectResult,
} from "./boatSandbox.ts";

/**
 * A control plane: one always-on server that clients pair with once and that forwards them to
 * the other machines of a fleet, answering from what it saved while one of those is asleep.
 */
export const HUB_ROUTE_PREFIX = "/hub/e";

/** Names the defect a hub answers with when the machine is away and never saw the request. */
export const HUB_NODE_AWAY_DEFECT = "HubNodeAsleep";

/** The base path under which the hub forwards to `environmentId`, without a trailing slash. */
export const hubNodePath = (environmentId: string) =>
  `${HUB_ROUTE_PREFIX}/${encodeURIComponent(environmentId)}`;

export const HubNodeStatus = Schema.Literals([
  /** Requests pass through to the machine. */
  "live",
  /** A sandbox the hub is starting. */
  "waking",
  /** A sandbox that is off; sending to it wakes it. */
  "asleep",
  /** A machine that does not answer and cannot be woken from here. */
  "offline",
]);
export type HubNodeStatus = typeof HubNodeStatus.Type;

export const HubNode = Schema.Struct({
  environmentId: EnvironmentId,
  label: Schema.String,
  /** The machine's own address, for what the hub does not forward; null when only the hub has one. */
  url: Schema.NullOr(Schema.String),
  status: HubNodeStatus,
  /** Whether the hub can start this machine itself. */
  wakeable: Schema.Boolean,
  /** Whether the hub can move threads and set up projects there. */
  acceptsWork: Schema.Boolean,
  /** When the saved copy was last known to match the machine; null before the first sync. */
  savedAt: Schema.NullOr(Schema.DateTimeUtc),
  /** When the hub's link to the machine ends unless it renews. */
  linkExpiresAt: Schema.NullOr(Schema.DateTimeUtc),
  /** Why the hub cannot use the machine, when it is more than sleep. */
  error: Schema.NullOr(Schema.String),
});
export type HubNode = typeof HubNode.Type;

/** Something sent to a machine that was not there to take it. The hub delivers it in order. */
export const HubQueuedAction = Schema.Struct({
  id: TrimmedNonEmptyString,
  environmentId: EnvironmentId,
  kind: Schema.Literals(["message", "launch", "command"]),
  threadId: Schema.NullOr(ThreadId),
  projectId: Schema.NullOr(ProjectId),
  messageId: Schema.NullOr(MessageId),
  /** The prompt's first characters, or the command's name. */
  summary: Schema.String,
  status: Schema.Literals(["queued", "delivering", "failed"]),
  error: Schema.NullOr(Schema.String),
  createdAt: Schema.DateTimeUtc,
});
export type HubQueuedAction = typeof HubQueuedAction.Type;

/** One synced preference. `value` is opaque to the server; null means unset. */
export const HubWorkspaceEntry = Schema.Struct({
  key: TrimmedNonEmptyString.check(Schema.isMaxLength(200)),
  value: Schema.Unknown,
  revision: NonNegativeInt,
});
export type HubWorkspaceEntry = typeof HubWorkspaceEntry.Type;

export const HUB_WORKSPACE_VALUE_MAX_BYTES = 512 * 1024;

export const HubStreamEvent = Schema.Union([
  Schema.Struct({
    type: Schema.Literal("snapshot"),
    nodes: Schema.Array(HubNode),
    queue: Schema.Array(HubQueuedAction),
    workspace: Schema.Array(HubWorkspaceEntry),
  }),
  Schema.Struct({ type: Schema.Literal("nodes"), nodes: Schema.Array(HubNode) }),
  Schema.Struct({ type: Schema.Literal("queue"), queue: Schema.Array(HubQueuedAction) }),
  /** Only the entries that changed. */
  Schema.Struct({
    type: Schema.Literal("workspace"),
    workspace: Schema.Array(HubWorkspaceEntry),
  }),
]);
export type HubStreamEvent = typeof HubStreamEvent.Type;

export class HubError extends Schema.TaggedError<HubError>()("HubError", {
  message: Schema.String,
}) {}

export const HubQueuedActionInput = Schema.Struct({ id: TrimmedNonEmptyString });

export const HubPutWorkspaceInput = Schema.Struct({
  entries: Schema.Array(
    Schema.Struct({ key: HubWorkspaceEntry.fields.key, value: Schema.Unknown }),
  ).check(Schema.isMaxLength(200)),
});
export type HubPutWorkspaceInput = typeof HubPutWorkspaceInput.Type;

/** What a machine asks of the hub attached to it, because only the hub reaches every machine. */
export const HubNodeRequest = Schema.Union([
  Schema.Struct({
    type: Schema.Literal("move-thread"),
    input: BoatSandboxMoveThreadInput,
    /** The thread's own agent asked, so its running turn is the one moving it. */
    fromOwnTurn: Schema.Boolean,
  }),
  Schema.Struct({ type: Schema.Literal("setup-project"), input: BoatSandboxSetupProjectInput }),
]);
export type HubNodeRequest = typeof HubNodeRequest.Type;

export const HubMachine = Schema.Struct({ environmentId: EnvironmentId, label: Schema.String });
export type HubMachine = typeof HubMachine.Type;

export const HubNodeResponse = Schema.Union([
  Schema.Struct({ type: Schema.Literal("flushed") }),
  Schema.Struct({ type: Schema.Literal("move-thread"), result: BoatSandboxMoveThreadResult }),
  Schema.Struct({ type: Schema.Literal("setup-project"), result: BoatSandboxSetupProjectResult }),
  Schema.Struct({ type: Schema.Literal("failed"), message: Schema.String }),
]);
export type HubNodeResponse = typeof HubNodeResponse.Type;

export const HubAttachEvent = Schema.Union([
  Schema.Struct({ type: Schema.Literal("attached") }),
  /** The machine is about to stop: save everything, then answer `flushed`. */
  Schema.Struct({ type: Schema.Literal("flush"), id: TrimmedNonEmptyString }),
  Schema.Struct({
    type: Schema.Literal("request"),
    id: TrimmedNonEmptyString,
    request: HubNodeRequest,
  }),
]);
export type HubAttachEvent = typeof HubAttachEvent.Type;

export const HUB_WS_METHODS = {
  subscribe: "hub.subscribe",
  cancelQueued: "hub.cancelQueued",
  retryQueued: "hub.retryQueued",
  putWorkspace: "hub.putWorkspace",
  attach: "hub.attach",
  respond: "hub.respond",
} as const;

const error = Schema.Union([HubError, EnvironmentAuthorizationError]);

/** Joined into `WsRpcGroup`. */
export const HubRpcs = [
  Rpc.make(HUB_WS_METHODS.subscribe, {
    payload: Schema.Struct({}),
    success: HubStreamEvent,
    error,
    stream: true,
  }),
  Rpc.make(HUB_WS_METHODS.cancelQueued, {
    payload: HubQueuedActionInput,
    /** False when it had already been delivered or was on its way. */
    success: Schema.Struct({ cancelled: Schema.Boolean }),
    error,
  }),
  Rpc.make(HUB_WS_METHODS.retryQueued, {
    payload: HubQueuedActionInput,
    success: Schema.Struct({}),
    error,
  }),
  Rpc.make(HUB_WS_METHODS.putWorkspace, {
    payload: HubPutWorkspaceInput,
    success: Schema.Struct({ entries: Schema.Array(HubWorkspaceEntry) }),
    error,
  }),
  /** Called by the hub on each machine it forwards to. */
  Rpc.make(HUB_WS_METHODS.attach, {
    payload: Schema.Struct({
      environmentId: EnvironmentId,
      /** Where the hub can move work. */
      machines: Schema.Array(HubMachine),
    }),
    success: HubAttachEvent,
    error,
    stream: true,
  }),
  Rpc.make(HUB_WS_METHODS.respond, {
    payload: Schema.Struct({ id: TrimmedNonEmptyString, response: HubNodeResponse }),
    success: Schema.Struct({}),
    error,
  }),
] as const;
