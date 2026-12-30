import {
  CloudProjectDetail,
  CloudProjectMember,
  CloudProjectPointer,
  CloudProjectSkillDetail,
  CloudProjectSummary,
  CloudProjectsError,
  CloudProjectsErrorCode,
  type CloudProjectCreateInput,
  type CloudProjectGetSkillInput,
  type CloudProjectRemovePointerInput,
  type CloudProjectRemoveSkillInput,
  type CloudProjectShareInput,
  type CloudProjectUnshareInput,
  type CloudProjectUpdateInput,
  type CloudProjectUpsertPointerInput,
  type CloudProjectUpsertSkillInput,
} from "@t3tools/contracts/cloudProjects";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientRequest from "effect/http/HttpClientRequest";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as Struct from "effect/Struct";

import * as AtlasAuth from "./AtlasAuth.ts";
import * as CloudProjectStore from "./CloudProjectStore.ts";

const REQUEST_TIMEOUT = "15 seconds";

const AtlasSummaryWire = CloudProjectSummary.mapFields(Struct.omit(["localProjectId"]));
export type AtlasSummaryWire = typeof AtlasSummaryWire.Type;

const AtlasDetailWire = CloudProjectDetail.mapFields(Struct.omit(["localProjectId"]));
export type AtlasDetailWire = typeof AtlasDetailWire.Type;

const ListProjectsResult = Schema.Struct({
  projects: Schema.Array(AtlasSummaryWire),
});
const DeleteProjectResult = Schema.Struct({
  deleted: Schema.Literal(true),
  projectId: Schema.String,
});
const UpsertPointerResult = Schema.Struct({
  pointer: CloudProjectPointer,
  projectUpdatedAt: Schema.Number,
});
const RemovePointerResult = Schema.Struct({
  removed: Schema.Literal(true),
  projectId: Schema.String,
  pointerId: Schema.String,
  projectUpdatedAt: Schema.Number,
});
const UpsertSkillResult = Schema.Struct({
  skill: CloudProjectSkillDetail,
  projectUpdatedAt: Schema.Number,
});
const RemoveSkillResult = Schema.Struct({
  removed: Schema.Literal(true),
  projectId: Schema.String,
  skillId: Schema.String,
  name: Schema.String,
  projectUpdatedAt: Schema.Number,
});
const ShareProjectResult = Schema.Struct({
  member: CloudProjectMember,
  projectUpdatedAt: Schema.Number,
});
const UnshareProjectResult = Schema.Struct({
  removed: Schema.Literal(true),
  projectId: Schema.String,
  userId: Schema.String,
  projectUpdatedAt: Schema.Number,
});

const AtlasToolErrorPayload = Schema.Struct({
  error: Schema.Struct({
    code: Schema.String,
    message: Schema.String,
  }),
});
const decodeToolError = Schema.decodeUnknownOption(Schema.fromJsonString(AtlasToolErrorPayload));
const isErrorCode = Schema.is(CloudProjectsErrorCode);

const McpToolResultEnvelope = Schema.Struct({
  isError: Schema.optional(Schema.Boolean),
  structuredContent: Schema.optional(Schema.Unknown),
  content: Schema.optional(
    Schema.Array(
      Schema.Struct({
        type: Schema.String,
        text: Schema.optional(Schema.String),
      }),
    ),
  ),
});

const JsonRpcEnvelope = Schema.Struct({
  jsonrpc: Schema.optional(Schema.String),
  id: Schema.optional(Schema.Unknown),
  result: Schema.optional(McpToolResultEnvelope),
  error: Schema.optional(
    Schema.Struct({
      code: Schema.Number,
      message: Schema.String,
    }),
  ),
});
const decodeJsonRpc = Schema.decodeUnknownOption(Schema.fromJsonString(JsonRpcEnvelope));
const decodeUnknownJson = Schema.decodeUnknownOption(Schema.fromJsonString(Schema.Unknown));

const decodeListProjects = Schema.decodeUnknownOption(ListProjectsResult);
const decodeDetail = Schema.decodeUnknownOption(AtlasDetailWire);
const decodeDeleteProject = Schema.decodeUnknownOption(DeleteProjectResult);
const decodeUpsertPointer = Schema.decodeUnknownOption(UpsertPointerResult);
const decodeRemovePointer = Schema.decodeUnknownOption(RemovePointerResult);
const decodeSkillDetail = Schema.decodeUnknownOption(CloudProjectSkillDetail);
const decodeUpsertSkill = Schema.decodeUnknownOption(UpsertSkillResult);
const decodeRemoveSkill = Schema.decodeUnknownOption(RemoveSkillResult);
const decodeShareProject = Schema.decodeUnknownOption(ShareProjectResult);
const decodeUnshareProject = Schema.decodeUnknownOption(UnshareProjectResult);

function extractJsonRpcPayload(contentType: string, rawText: string): string | undefined {
  if (!contentType.toLowerCase().includes("text/event-stream")) {
    return rawText;
  }
  const dataLines = rawText
    .split(/\r?\n/)
    .filter((line) => line.startsWith("data:"))
    .map((line) => line.slice(5).trim())
    .filter((line) => line.length > 0 && line !== "[DONE]");
  return dataLines.at(-1);
}

export class AtlasMcpClient extends Context.Service<
  AtlasMcpClient,
  {
    readonly listProjects: Effect.Effect<ReadonlyArray<AtlasSummaryWire>, CloudProjectsError>;
    readonly getProject: (projectId: string) => Effect.Effect<AtlasDetailWire, CloudProjectsError>;
    readonly createProject: (
      input: CloudProjectCreateInput,
    ) => Effect.Effect<AtlasDetailWire, CloudProjectsError>;
    readonly updateProject: (
      input: CloudProjectUpdateInput,
    ) => Effect.Effect<AtlasDetailWire, CloudProjectsError>;
    readonly deleteProject: (
      projectId: string,
    ) => Effect.Effect<typeof DeleteProjectResult.Type, CloudProjectsError>;
    readonly upsertPointer: (
      input: CloudProjectUpsertPointerInput,
    ) => Effect.Effect<typeof UpsertPointerResult.Type, CloudProjectsError>;
    readonly removePointer: (
      input: CloudProjectRemovePointerInput,
    ) => Effect.Effect<typeof RemovePointerResult.Type, CloudProjectsError>;
    readonly getSkill: (
      input: CloudProjectGetSkillInput,
    ) => Effect.Effect<CloudProjectSkillDetail, CloudProjectsError>;
    readonly upsertSkill: (
      input: CloudProjectUpsertSkillInput,
    ) => Effect.Effect<typeof UpsertSkillResult.Type, CloudProjectsError>;
    readonly removeSkill: (
      input: CloudProjectRemoveSkillInput,
    ) => Effect.Effect<typeof RemoveSkillResult.Type, CloudProjectsError>;
    readonly shareProject: (
      input: CloudProjectShareInput,
    ) => Effect.Effect<typeof ShareProjectResult.Type, CloudProjectsError>;
    readonly unshareProject: (
      input: CloudProjectUnshareInput,
    ) => Effect.Effect<typeof UnshareProjectResult.Type, CloudProjectsError>;
  }
>()("t3/cloudProjects/AtlasMcpClient") {}

const make = Effect.gen(function* () {
  const http = yield* HttpClient.HttpClient;
  const auth = yield* AtlasAuth.AtlasAuth;
  const store = yield* CloudProjectStore.CloudProjectStore;
  let nextRpcId = 1;

  const callTool = Effect.fn("AtlasMcpClient.callTool")(function* <A>(
    name: string,
    args: Record<string, unknown>,
    decodeOutput: (value: unknown) => Option.Option<A>,
  ): Effect.fn.Return<A, CloudProjectsError> {
    yield* Effect.annotateCurrentSpan({ tool: name });
    const config = yield* store.getConfig;
    const sendWithToken = (token: string) => {
      const rpcId = nextRpcId++;
      const request = HttpClientRequest.post(config.mcpUrl).pipe(
        HttpClientRequest.setHeader("accept", "application/json, text/event-stream"),
        HttpClientRequest.bearerToken(token),
        HttpClientRequest.bodyText(
          JSON.stringify({
            jsonrpc: "2.0",
            id: rpcId,
            method: "tools/call",
            params: { name, arguments: args },
          }),
          "application/json",
        ),
      );
      return http.execute(request).pipe(
        Effect.provideService(FetchHttpClient.RequestInit, { redirect: "manual" }),
        Effect.provideService(HttpClient.TracerPropagationEnabled, false),
        Effect.provideService(HttpClient.TracerDisabledWhen, () => true),
        Effect.flatMap((response) =>
          response.text.pipe(
            Effect.map((body) => ({
              status: response.status,
              contentType: response.headers["content-type"] ?? "",
              body,
            })),
          ),
        ),
        Effect.timeout(REQUEST_TIMEOUT),
        Effect.mapError(
          (cause) =>
            new CloudProjectsError({
              code: "NETWORK_ERROR",
              message: `Could not reach Atlas while calling ${name}.`,
              cause,
            }),
        ),
      );
    };

    const initialToken = yield* auth.accessToken();
    if (initialToken === undefined) {
      return yield* new CloudProjectsError({
        code: "UNAUTHORIZED",
        message: "Sign in to Atlas to access Cloud Projects.",
      });
    }

    let response = yield* sendWithToken(initialToken);
    if (response.status === 401) {
      const refreshed = yield* auth.accessToken(initialToken);
      if (refreshed === undefined) {
        return yield* new CloudProjectsError({
          code: "UNAUTHORIZED",
          message: "Your Atlas sign-in expired. Please sign in again.",
        });
      }
      response = yield* sendWithToken(refreshed);
    }

    if (response.status === 401) {
      return yield* new CloudProjectsError({
        code: "UNAUTHORIZED",
        message: "Atlas rejected the access token. Please sign in again.",
      });
    }
    if (response.status < 200 || response.status >= 300) {
      return yield* new CloudProjectsError({
        code: "NETWORK_ERROR",
        message: `Atlas returned HTTP ${response.status} for ${name}.`,
      });
    }

    const payloadText = extractJsonRpcPayload(response.contentType, response.body);
    const envelope = payloadText === undefined ? Option.none() : decodeJsonRpc(payloadText);
    if (Option.isNone(envelope)) {
      return yield* new CloudProjectsError({
        code: "INTERNAL_ERROR",
        message: `Atlas returned an unreadable MCP response for ${name}.`,
      });
    }
    if (envelope.value.error !== undefined) {
      return yield* new CloudProjectsError({
        code: "INTERNAL_ERROR",
        message: envelope.value.error.message,
      });
    }
    const toolResult = envelope.value.result;
    if (toolResult === undefined) {
      return yield* new CloudProjectsError({
        code: "INTERNAL_ERROR",
        message: `Atlas returned an empty result for ${name}.`,
      });
    }

    const textBlock = toolResult.content?.find((item) => item.type === "text")?.text;
    if (toolResult.isError === true) {
      const parsedError = textBlock === undefined ? Option.none() : decodeToolError(textBlock);
      if (Option.isSome(parsedError)) {
        const rawCode = parsedError.value.error.code;
        return yield* new CloudProjectsError({
          code: isErrorCode(rawCode) ? rawCode : "INTERNAL_ERROR",
          message: parsedError.value.error.message,
        });
      }
      return yield* new CloudProjectsError({
        code: "INTERNAL_ERROR",
        message: textBlock || `Atlas tool ${name} failed.`,
      });
    }

    const structured =
      toolResult.structuredContent !== undefined
        ? toolResult.structuredContent
        : textBlock === undefined
          ? undefined
          : Option.getOrUndefined(decodeUnknownJson(textBlock));
    const decoded = decodeOutput(structured);
    if (Option.isNone(decoded)) {
      return yield* new CloudProjectsError({
        code: "INTERNAL_ERROR",
        message: `Atlas returned an unexpected payload for ${name}.`,
      });
    }
    return decoded.value;
  });

  const listProjects = callTool("list_projects", {}, decodeListProjects).pipe(
    Effect.map((result) => result.projects),
  );

  const getProject = (projectId: string) => callTool("get_project", { projectId }, decodeDetail);

  const createProject = (input: CloudProjectCreateInput) =>
    callTool(
      "create_project",
      {
        name: input.name,
        ...(input.description !== undefined ? { description: input.description } : {}),
        ...(input.instructions !== undefined ? { instructions: input.instructions } : {}),
        ...(input.pointers !== undefined ? { pointers: input.pointers } : {}),
        ...(input.skills !== undefined ? { skills: input.skills } : {}),
      },
      decodeDetail,
    );

  const updateProject = (input: CloudProjectUpdateInput) =>
    callTool(
      "update_project",
      {
        projectId: input.cloudProjectId,
        ...(input.name !== undefined ? { name: input.name } : {}),
        ...(input.description !== undefined ? { description: input.description } : {}),
        ...(input.instructions !== undefined ? { instructions: input.instructions } : {}),
      },
      decodeDetail,
    );

  const deleteProject = (projectId: string) =>
    callTool("delete_project", { projectId }, decodeDeleteProject);

  const upsertPointer = (input: CloudProjectUpsertPointerInput) =>
    callTool(
      "upsert_pointer",
      {
        projectId: input.cloudProjectId,
        ...(input.pointerId !== undefined ? { pointerId: input.pointerId } : {}),
        tool: input.tool,
        label: input.label,
        ref: input.ref,
        ...(input.hint !== undefined ? { hint: input.hint } : {}),
        ...(input.sortOrder !== undefined ? { sortOrder: input.sortOrder } : {}),
      },
      decodeUpsertPointer,
    );

  const removePointer = (input: CloudProjectRemovePointerInput) =>
    callTool(
      "remove_pointer",
      {
        projectId: input.cloudProjectId,
        pointerId: input.pointerId,
      },
      decodeRemovePointer,
    );

  const getSkill = (input: CloudProjectGetSkillInput) =>
    callTool(
      "get_skill",
      {
        projectId: input.cloudProjectId,
        ...(input.skillId !== undefined ? { skillId: input.skillId } : {}),
        ...(input.name !== undefined ? { name: input.name } : {}),
      },
      decodeSkillDetail,
    );

  const upsertSkill = (input: CloudProjectUpsertSkillInput) =>
    callTool(
      "upsert_skill",
      {
        projectId: input.cloudProjectId,
        ...(input.skillId !== undefined ? { skillId: input.skillId } : {}),
        name: input.name,
        ...(input.description !== undefined ? { description: input.description } : {}),
        ...(input.source !== undefined ? { source: input.source } : {}),
        ...(input.content !== undefined ? { content: input.content } : {}),
        ...(input.files !== undefined ? { files: input.files } : {}),
      },
      decodeUpsertSkill,
    );

  const removeSkill = (input: CloudProjectRemoveSkillInput) =>
    callTool(
      "remove_skill",
      {
        projectId: input.cloudProjectId,
        ...(input.skillId !== undefined ? { skillId: input.skillId } : {}),
        ...(input.name !== undefined ? { name: input.name } : {}),
      },
      decodeRemoveSkill,
    );

  const shareProject = (input: CloudProjectShareInput) =>
    callTool(
      "share_project",
      {
        projectId: input.cloudProjectId,
        email: input.email,
        ...(input.role !== undefined ? { role: input.role } : {}),
      },
      decodeShareProject,
    );

  const unshareProject = (input: CloudProjectUnshareInput) =>
    callTool(
      "unshare_project",
      {
        projectId: input.cloudProjectId,
        ...(input.email !== undefined ? { email: input.email } : {}),
        ...(input.userId !== undefined ? { userId: input.userId } : {}),
      },
      decodeUnshareProject,
    );

  return AtlasMcpClient.of({
    listProjects,
    getProject,
    createProject,
    updateProject,
    deleteProject,
    upsertPointer,
    removePointer,
    getSkill,
    upsertSkill,
    removeSkill,
    shareProject,
    unshareProject,
  });
});

export const layer = Layer.effect(AtlasMcpClient, make);
