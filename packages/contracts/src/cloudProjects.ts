import * as Rpc from "effect/rpc/Rpc";
import * as Schema from "effect/Schema";

import { EnvironmentAuthorizationError } from "./auth.ts";
import { ProjectId, TrimmedNonEmptyString } from "./baseSchemas.ts";

export const DEFAULT_ATLAS_MCP_URL = "https://atlas-alpha-orcin.vercel.app/mcp";
export const ATLAS_OAUTH_CALLBACK_PATH = "/api/cloud-projects/oauth/callback";
export const ATLAS_CIMD_DOCUMENT_PATH = "/.well-known/b4-atlas-client.json";
export const ATLAS_LOOPBACK_CALLBACK_URI = "http://127.0.0.1:18472/callback";

export const CloudProjectMemberRole = Schema.Literals(["owner", "member"]);
export type CloudProjectMemberRole = typeof CloudProjectMemberRole.Type;

export const CloudProjectPointer = Schema.Struct({
  id: Schema.String,
  projectId: Schema.String,
  tool: Schema.String,
  label: Schema.String,
  ref: Schema.String,
  hint: Schema.String,
  sortOrder: Schema.Number,
  createdAt: Schema.Number,
  updatedAt: Schema.Number,
});
export type CloudProjectPointer = typeof CloudProjectPointer.Type;

export const CloudProjectPointerInput = Schema.Struct({
  tool: TrimmedNonEmptyString,
  label: TrimmedNonEmptyString,
  ref: TrimmedNonEmptyString,
  hint: Schema.optional(Schema.String),
  sortOrder: Schema.optional(Schema.Number),
});
export type CloudProjectPointerInput = typeof CloudProjectPointerInput.Type;

export const CloudProjectMember = Schema.Struct({
  userId: Schema.String,
  role: CloudProjectMemberRole,
  addedBy: Schema.String,
  addedAt: Schema.Number,
  email: Schema.NullOr(Schema.String),
  name: Schema.NullOr(Schema.String),
});
export type CloudProjectMember = typeof CloudProjectMember.Type;

export const CloudProjectSummary = Schema.Struct({
  id: Schema.String,
  name: Schema.String,
  description: Schema.String,
  role: CloudProjectMemberRole,
  pointerCount: Schema.Number,
  memberCount: Schema.Number,
  createdAt: Schema.Number,
  updatedAt: Schema.Number,
  localProjectId: Schema.NullOr(ProjectId),
});
export type CloudProjectSummary = typeof CloudProjectSummary.Type;

export const CloudProjectDetail = Schema.Struct({
  id: Schema.String,
  name: Schema.String,
  description: Schema.String,
  instructions: Schema.String,
  role: CloudProjectMemberRole,
  createdBy: Schema.String,
  createdAt: Schema.Number,
  updatedAt: Schema.Number,
  pointers: Schema.Array(CloudProjectPointer),
  members: Schema.Array(CloudProjectMember),
  localProjectId: Schema.NullOr(ProjectId),
});
export type CloudProjectDetail = typeof CloudProjectDetail.Type;

export const CloudProjectsConfig = Schema.Struct({
  mcpUrl: TrimmedNonEmptyString,
  /** Static public Clerk OAuth client_id or an HTTPS CIMD client metadata URL. Never uses DCR. */
  clientId: Schema.NullOr(Schema.String),
  /** Optional explicit redirect_uri matching the Clerk OAuth app or CIMD document. */
  redirectUri: Schema.NullOr(Schema.String),
  /** Optional pinned OAuth issuer override. */
  issuer: Schema.NullOr(Schema.String),
  /** Optional pinned OAuth token endpoint override. */
  tokenEndpoint: Schema.NullOr(Schema.String),
  configuredFromEnv: Schema.Boolean,
});
export type CloudProjectsConfig = typeof CloudProjectsConfig.Type;

export const CloudProjectsAuthState = Schema.Literals([
  "unconfigured",
  "signed_out",
  "signed_in",
  "error",
]);
export type CloudProjectsAuthState = typeof CloudProjectsAuthState.Type;

export const CloudProjectsStatus = Schema.Struct({
  authState: CloudProjectsAuthState,
  config: CloudProjectsConfig,
  lastSyncAt: Schema.NullOr(Schema.Number),
  lastError: Schema.NullOr(Schema.String),
  projects: Schema.Array(CloudProjectSummary),
});
export type CloudProjectsStatus = typeof CloudProjectsStatus.Type;

export const CloudProjectsStreamEvent = Schema.Union([
  Schema.Struct({
    type: Schema.Literal("snapshot"),
    status: CloudProjectsStatus,
  }),
  Schema.Struct({
    type: Schema.Literal("status"),
    status: CloudProjectsStatus,
  }),
  Schema.Struct({
    type: Schema.Literal("detail"),
    detail: CloudProjectDetail,
  }),
  Schema.Struct({
    type: Schema.Literal("deleted"),
    cloudProjectId: Schema.String,
  }),
]);
export type CloudProjectsStreamEvent = typeof CloudProjectsStreamEvent.Type;

export const CloudProjectsErrorCode = Schema.Literals([
  "UNAUTHORIZED",
  "FORBIDDEN",
  "NOT_FOUND",
  "INVALID_ARGUMENT",
  "CONFLICT",
  "UNCONFIGURED",
  "NETWORK_ERROR",
  "INTERNAL_ERROR",
]);
export type CloudProjectsErrorCode = typeof CloudProjectsErrorCode.Type;

export class CloudProjectsError extends Schema.TaggedError<CloudProjectsError>()(
  "CloudProjectsError",
  {
    code: CloudProjectsErrorCode,
    message: Schema.String,
    cause: Schema.optional(Schema.Defect()),
  },
) {}

export const CloudProjectsConfigureInput = Schema.Struct({
  mcpUrl: Schema.optional(TrimmedNonEmptyString),
  clientId: Schema.optional(Schema.NullOr(Schema.String)),
  redirectUri: Schema.optional(Schema.NullOr(Schema.String)),
  issuer: Schema.optional(Schema.NullOr(Schema.String)),
  tokenEndpoint: Schema.optional(Schema.NullOr(Schema.String)),
});
export type CloudProjectsConfigureInput = typeof CloudProjectsConfigureInput.Type;

export const CloudProjectsAuthStartInput = Schema.Struct({
  /** Preferred callback URL (e.g., current origin + callback path) when config doesn't pin one. */
  redirectUri: Schema.optional(TrimmedNonEmptyString),
});
export type CloudProjectsAuthStartInput = typeof CloudProjectsAuthStartInput.Type;

export const CloudProjectsAuthStartResult = Schema.Struct({
  authorizationUrl: Schema.String,
  redirectUri: Schema.String,
  usesServerCallback: Schema.Boolean,
});
export type CloudProjectsAuthStartResult = typeof CloudProjectsAuthStartResult.Type;

export const CloudProjectsAuthCompleteInput = Schema.Struct({
  callbackUrl: TrimmedNonEmptyString,
});
export type CloudProjectsAuthCompleteInput = typeof CloudProjectsAuthCompleteInput.Type;

export const CloudProjectGetInput = Schema.Struct({
  cloudProjectId: TrimmedNonEmptyString,
  forceRefresh: Schema.optional(Schema.Boolean),
});
export type CloudProjectGetInput = typeof CloudProjectGetInput.Type;

export const CloudProjectCreateInput = Schema.Struct({
  name: TrimmedNonEmptyString,
  description: Schema.optional(Schema.String),
  instructions: Schema.optional(Schema.String),
  pointers: Schema.optional(Schema.Array(CloudProjectPointerInput)),
});
export type CloudProjectCreateInput = typeof CloudProjectCreateInput.Type;

export const CloudProjectUpdateInput = Schema.Struct({
  cloudProjectId: TrimmedNonEmptyString,
  name: Schema.optional(TrimmedNonEmptyString),
  description: Schema.optional(Schema.String),
  instructions: Schema.optional(Schema.String),
});
export type CloudProjectUpdateInput = typeof CloudProjectUpdateInput.Type;

export const CloudProjectDeleteInput = Schema.Struct({
  cloudProjectId: TrimmedNonEmptyString,
});
export type CloudProjectDeleteInput = typeof CloudProjectDeleteInput.Type;

export const CloudProjectUpsertPointerInput = Schema.Struct({
  cloudProjectId: TrimmedNonEmptyString,
  pointerId: Schema.optional(TrimmedNonEmptyString),
  tool: TrimmedNonEmptyString,
  label: TrimmedNonEmptyString,
  ref: TrimmedNonEmptyString,
  hint: Schema.optional(Schema.String),
  sortOrder: Schema.optional(Schema.Number),
});
export type CloudProjectUpsertPointerInput = typeof CloudProjectUpsertPointerInput.Type;

export const CloudProjectRemovePointerInput = Schema.Struct({
  cloudProjectId: TrimmedNonEmptyString,
  pointerId: TrimmedNonEmptyString,
});
export type CloudProjectRemovePointerInput = typeof CloudProjectRemovePointerInput.Type;

export const CloudProjectShareInput = Schema.Struct({
  cloudProjectId: TrimmedNonEmptyString,
  email: TrimmedNonEmptyString,
  role: Schema.optional(CloudProjectMemberRole),
});
export type CloudProjectShareInput = typeof CloudProjectShareInput.Type;

export const CloudProjectUnshareInput = Schema.Struct({
  cloudProjectId: TrimmedNonEmptyString,
  email: Schema.optional(TrimmedNonEmptyString),
  userId: Schema.optional(TrimmedNonEmptyString),
});
export type CloudProjectUnshareInput = typeof CloudProjectUnshareInput.Type;

export const CLOUD_PROJECTS_WS_METHODS = {
  subscribe: "cloudProjects.subscribe",
  status: "cloudProjects.status",
  configure: "cloudProjects.configure",
  authStart: "cloudProjects.auth.start",
  authComplete: "cloudProjects.auth.complete",
  authSignOut: "cloudProjects.auth.signOut",
  sync: "cloudProjects.sync",
  get: "cloudProjects.get",
  create: "cloudProjects.create",
  update: "cloudProjects.update",
  delete: "cloudProjects.delete",
  upsertPointer: "cloudProjects.upsertPointer",
  removePointer: "cloudProjects.removePointer",
  share: "cloudProjects.share",
  unshare: "cloudProjects.unshare",
} as const;

const error = Schema.Union([CloudProjectsError, EnvironmentAuthorizationError]);

export const CloudProjectsRpcs = [
  Rpc.make(CLOUD_PROJECTS_WS_METHODS.subscribe, {
    payload: Schema.Struct({}),
    success: CloudProjectsStreamEvent,
    error,
    stream: true,
  }),
  Rpc.make(CLOUD_PROJECTS_WS_METHODS.status, {
    payload: Schema.Struct({}),
    success: CloudProjectsStatus,
    error,
  }),
  Rpc.make(CLOUD_PROJECTS_WS_METHODS.configure, {
    payload: CloudProjectsConfigureInput,
    success: CloudProjectsStatus,
    error,
  }),
  Rpc.make(CLOUD_PROJECTS_WS_METHODS.authStart, {
    payload: CloudProjectsAuthStartInput,
    success: CloudProjectsAuthStartResult,
    error,
  }),
  Rpc.make(CLOUD_PROJECTS_WS_METHODS.authComplete, {
    payload: CloudProjectsAuthCompleteInput,
    success: CloudProjectsStatus,
    error,
  }),
  Rpc.make(CLOUD_PROJECTS_WS_METHODS.authSignOut, {
    payload: Schema.Struct({}),
    success: CloudProjectsStatus,
    error,
  }),
  Rpc.make(CLOUD_PROJECTS_WS_METHODS.sync, {
    payload: Schema.Struct({}),
    success: CloudProjectsStatus,
    error,
  }),
  Rpc.make(CLOUD_PROJECTS_WS_METHODS.get, {
    payload: CloudProjectGetInput,
    success: CloudProjectDetail,
    error,
  }),
  Rpc.make(CLOUD_PROJECTS_WS_METHODS.create, {
    payload: CloudProjectCreateInput,
    success: CloudProjectDetail,
    error,
  }),
  Rpc.make(CLOUD_PROJECTS_WS_METHODS.update, {
    payload: CloudProjectUpdateInput,
    success: CloudProjectDetail,
    error,
  }),
  Rpc.make(CLOUD_PROJECTS_WS_METHODS.delete, {
    payload: CloudProjectDeleteInput,
    success: Schema.Struct({
      deleted: Schema.Literal(true),
      cloudProjectId: Schema.String,
    }),
    error,
  }),
  Rpc.make(CLOUD_PROJECTS_WS_METHODS.upsertPointer, {
    payload: CloudProjectUpsertPointerInput,
    success: Schema.Struct({
      pointer: CloudProjectPointer,
      projectUpdatedAt: Schema.Number,
      detail: CloudProjectDetail,
    }),
    error,
  }),
  Rpc.make(CLOUD_PROJECTS_WS_METHODS.removePointer, {
    payload: CloudProjectRemovePointerInput,
    success: Schema.Struct({
      removed: Schema.Literal(true),
      cloudProjectId: Schema.String,
      pointerId: Schema.String,
      projectUpdatedAt: Schema.Number,
      detail: CloudProjectDetail,
    }),
    error,
  }),
  Rpc.make(CLOUD_PROJECTS_WS_METHODS.share, {
    payload: CloudProjectShareInput,
    success: Schema.Struct({
      member: CloudProjectMember,
      projectUpdatedAt: Schema.Number,
      detail: CloudProjectDetail,
    }),
    error,
  }),
  Rpc.make(CLOUD_PROJECTS_WS_METHODS.unshare, {
    payload: CloudProjectUnshareInput,
    success: Schema.Struct({
      removed: Schema.Literal(true),
      cloudProjectId: Schema.String,
      userId: Schema.String,
      projectUpdatedAt: Schema.Number,
      detail: CloudProjectDetail,
    }),
    error,
  }),
] as const;
