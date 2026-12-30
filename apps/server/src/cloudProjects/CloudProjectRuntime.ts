import type { ResolvedMcpServer } from "@t3tools/contracts/agentTools";
import type { ProjectId } from "@t3tools/contracts/baseSchemas";
import { CloudProjectsError, type CloudProjectDetail } from "@t3tools/contracts/cloudProjects";
import type { ProviderAdapterCloudProjectContext } from "@t3tools/provider-core/server/ProviderAdapter";
import * as KeyedLock from "@t3tools/shared/KeyedLock";
import * as Context from "effect/Context";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";

import * as ServerConfig from "../config.ts";
import * as AtlasAuth from "./AtlasAuth.ts";
import * as AtlasMcpClient from "./AtlasMcpClient.ts";
import * as CloudProjectStore from "./CloudProjectStore.ts";

export const ATLAS_MCP_SERVER_NAME = "atlas";
const RUN_CONTEXT_STALENESS_TIMEOUT = Duration.seconds(5);

function safeCloudProjectDirSlug(cloudProjectId: string): string {
  const sanitized = cloudProjectId.replaceAll(/[^a-zA-Z0-9_-]/g, "_").slice(0, 96);
  return sanitized.length > 0 ? sanitized : "project";
}

function toRunContext(detail: CloudProjectDetail): ProviderAdapterCloudProjectContext {
  return {
    cloudProjectId: detail.id,
    name: detail.name,
    description: detail.description,
    instructions: detail.instructions,
    pointers: detail.pointers.map((pointer) => ({
      id: pointer.id,
      tool: pointer.tool,
      label: pointer.label,
      ref: pointer.ref,
      hint: pointer.hint,
    })),
    updatedAt: detail.updatedAt,
  };
}

/**
 * Low-level Cloud Projects runtime service sitting below ProjectService, RuntimePolicy,
 * ProviderSessionManager, and McpGateway so there are no circular layer dependencies.
 */
export class CloudProjectRuntime extends Context.Service<
  CloudProjectRuntime,
  {
    readonly scratchDirectoryFor: (cloudProjectId: string) => string;
    readonly ensureScratchDirectory: (
      cloudProjectId: string,
    ) => Effect.Effect<string, CloudProjectsError>;
    readonly cloudProjectIdForLocal: (localProjectId: ProjectId) => string | undefined;
    readonly resolveRunContext: (
      localProjectId: ProjectId,
    ) => Effect.Effect<Option.Option<ProviderAdapterCloudProjectContext>>;
    readonly atlasMcpServerForProject: (
      localProjectId: ProjectId | null,
    ) => Effect.Effect<Option.Option<ResolvedMcpServer>>;
  }
>()("t3/cloudProjects/CloudProjectRuntime") {}

const make = Effect.gen(function* () {
  const config = yield* ServerConfig.ServerConfig;
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const store = yield* CloudProjectStore.CloudProjectStore;
  const auth = yield* AtlasAuth.AtlasAuth;
  const client = yield* AtlasMcpClient.AtlasMcpClient;
  const refreshLocks = yield* KeyedLock.make<string>();

  const cloudProjectsRoot = path.resolve(config.baseDir, "cloud-projects");
  const scratchDirectoryFor = (cloudProjectId: string) =>
    path.join(cloudProjectsRoot, safeCloudProjectDirSlug(cloudProjectId));

  const ensureScratchDirectory = Effect.fn("CloudProjectRuntime.ensureScratchDirectory")(function* (
    cloudProjectId: string,
  ) {
    const dir = scratchDirectoryFor(cloudProjectId);
    yield* fs.makeDirectory(dir, { recursive: true }).pipe(
      Effect.mapError(
        (cause) =>
          new CloudProjectsError({
            code: "INTERNAL_ERROR",
            message: "Could not prepare the hidden local runtime directory for this Cloud Project.",
            cause,
          }),
      ),
    );
    return dir;
  });

  const resolveRunContext: CloudProjectRuntime["Service"]["resolveRunContext"] = Effect.fn(
    "CloudProjectRuntime.resolveRunContext",
  )(function* (localProjectId) {
    const cloudProjectId = store.cloudProjectIdForLocal(localProjectId);
    if (cloudProjectId === undefined) return Option.none();

    return yield* refreshLocks.withLock(
      cloudProjectId,
      Effect.gen(function* () {
        const dir = yield* ensureScratchDirectory(cloudProjectId).pipe(
          Effect.orElseSucceed(() => scratchDirectoryFor(cloudProjectId)),
        );
        const cached = yield* store.getByCloudId(cloudProjectId);
        const cachedDetail = Option.flatMap(cached, (record) =>
          Option.fromNullishOr(CloudProjectStore.recordToDetail(record)),
        );

        const signedIn = yield* auth.holdsToken;
        if (!signedIn) {
          return Option.map(cachedDetail, toRunContext);
        }

        const freshDetail = yield* Effect.gen(function* () {
          const summaries = yield* client.listProjects.pipe(
            Effect.timeout(RUN_CONTEXT_STALENESS_TIMEOUT),
          );
          const remoteSummary = summaries.find((item) => item.id === cloudProjectId);
          if (remoteSummary === undefined) {
            return Option.getOrUndefined(cachedDetail);
          }
          if (
            Option.isSome(cachedDetail) &&
            cachedDetail.value.updatedAt === remoteSummary.updatedAt
          ) {
            return cachedDetail.value;
          }
          const wire = yield* client
            .getProject(cloudProjectId)
            .pipe(Effect.timeout(RUN_CONTEXT_STALENESS_TIMEOUT));
          const existingLocalId = Option.isSome(cached)
            ? cached.value.localProjectId
            : localProjectId;
          const existingRoot = Option.isSome(cached) ? (cached.value.workspaceRoot ?? dir) : dir;
          const updated = yield* store.upsertDetail({
            detail: wire,
            localProjectId: existingLocalId,
            workspaceRoot: existingRoot,
          });
          return CloudProjectStore.recordToDetail(updated) ?? undefined;
        }).pipe(
          Effect.catchCause((cause) =>
            Effect.logWarning("Could not refresh Atlas context before run; using cached detail", {
              cloudProjectId,
              cause,
            }).pipe(Effect.as(Option.getOrUndefined(cachedDetail))),
          ),
        );

        return freshDetail === undefined ? Option.none() : Option.some(toRunContext(freshDetail));
      }),
    );
  });

  const atlasMcpServerForProject: CloudProjectRuntime["Service"]["atlasMcpServerForProject"] =
    Effect.fn("CloudProjectRuntime.atlasMcpServerForProject")(function* (localProjectId) {
      if (localProjectId === null) return Option.none();
      if (store.cloudProjectIdForLocal(localProjectId) === undefined) return Option.none();
      if (!(yield* auth.holdsToken)) return Option.none();
      const atlasConfig = yield* store.getConfig;
      return Option.some<ResolvedMcpServer>({
        name: ATLAS_MCP_SERVER_NAME,
        transport: {
          type: "http",
          url: atlasConfig.mcpUrl,
          headers: [],
        },
      });
    });

  return CloudProjectRuntime.of({
    scratchDirectoryFor,
    ensureScratchDirectory,
    cloudProjectIdForLocal: store.cloudProjectIdForLocal,
    resolveRunContext,
    atlasMcpServerForProject,
  });
});

export const layer = Layer.effect(CloudProjectRuntime, make);
