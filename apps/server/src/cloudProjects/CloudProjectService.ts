import {
  type CloudProjectCreateInput,
  type CloudProjectDetail,
  type CloudProjectGetInput,
  type CloudProjectGetSkillInput,
  type CloudProjectMember,
  type CloudProjectPointer,
  type CloudProjectRemovePointerInput,
  type CloudProjectRemoveSkillInput,
  type CloudProjectShareInput,
  type CloudProjectSkillDetail,
  type CloudProjectSkillSummary,
  type CloudProjectUnshareInput,
  type CloudProjectUpdateInput,
  type CloudProjectUpsertPointerInput,
  type CloudProjectUpsertSkillInput,
  type CloudProjectsAuthStartInput,
  type CloudProjectsAuthStartResult,
  type CloudProjectsConfigureInput,
  CloudProjectsError,
  type CloudProjectsStatus,
  type CloudProjectsStreamEvent,
} from "@t3tools/contracts/cloudProjects";
import * as IdAllocator from "@t3tools/provider-core/server/IdAllocator";
import * as KeyedLock from "@t3tools/shared/KeyedLock";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as PubSub from "effect/PubSub";
import * as Ref from "effect/Ref";
import * as Stream from "effect/Stream";

import * as ProjectService from "../project/ProjectService.ts";
import * as AtlasAuth from "./AtlasAuth.ts";
import * as AtlasMcpClient from "./AtlasMcpClient.ts";
import * as CloudProjectRuntime from "./CloudProjectRuntime.ts";
import * as CloudProjectStore from "./CloudProjectStore.ts";

const CLOUD_PROJECT_DEFAULT_ICON = {
  kind: "lucide",
  name: "cloud",
  color: "sky",
} as const;

export class CloudProjectService extends Context.Service<
  CloudProjectService,
  {
    readonly status: Effect.Effect<CloudProjectsStatus>;
    readonly changes: Stream.Stream<CloudProjectsStreamEvent>;
    readonly configure: (
      input: CloudProjectsConfigureInput,
    ) => Effect.Effect<CloudProjectsStatus, CloudProjectsError>;
    readonly authStart: (
      input?: CloudProjectsAuthStartInput,
    ) => Effect.Effect<CloudProjectsAuthStartResult, CloudProjectsError>;
    readonly authComplete: (
      callbackUrl: string,
    ) => Effect.Effect<CloudProjectsStatus, CloudProjectsError>;
    readonly authSignOut: Effect.Effect<CloudProjectsStatus, CloudProjectsError>;
    readonly sync: Effect.Effect<CloudProjectsStatus, CloudProjectsError>;
    readonly get: (
      input: CloudProjectGetInput,
    ) => Effect.Effect<CloudProjectDetail, CloudProjectsError>;
    readonly create: (
      input: CloudProjectCreateInput,
    ) => Effect.Effect<CloudProjectDetail, CloudProjectsError>;
    readonly update: (
      input: CloudProjectUpdateInput,
    ) => Effect.Effect<CloudProjectDetail, CloudProjectsError>;
    readonly deleteProject: (
      cloudProjectId: string,
    ) => Effect.Effect<
      { readonly deleted: true; readonly cloudProjectId: string },
      CloudProjectsError
    >;
    readonly upsertPointer: (input: CloudProjectUpsertPointerInput) => Effect.Effect<
      {
        readonly pointer: CloudProjectPointer;
        readonly projectUpdatedAt: number;
        readonly detail: CloudProjectDetail;
      },
      CloudProjectsError
    >;
    readonly removePointer: (input: CloudProjectRemovePointerInput) => Effect.Effect<
      {
        readonly removed: true;
        readonly cloudProjectId: string;
        readonly pointerId: string;
        readonly projectUpdatedAt: number;
        readonly detail: CloudProjectDetail;
      },
      CloudProjectsError
    >;
    readonly getSkill: (
      input: CloudProjectGetSkillInput,
    ) => Effect.Effect<CloudProjectSkillDetail, CloudProjectsError>;
    readonly upsertSkill: (input: CloudProjectUpsertSkillInput) => Effect.Effect<
      {
        readonly skill: CloudProjectSkillDetail;
        readonly projectUpdatedAt: number;
        readonly detail: CloudProjectDetail;
      },
      CloudProjectsError
    >;
    readonly removeSkill: (input: CloudProjectRemoveSkillInput) => Effect.Effect<
      {
        readonly removed: true;
        readonly cloudProjectId: string;
        readonly skillId: string;
        readonly name: string;
        readonly projectUpdatedAt: number;
        readonly detail: CloudProjectDetail;
      },
      CloudProjectsError
    >;
    readonly share: (input: CloudProjectShareInput) => Effect.Effect<
      {
        readonly member: CloudProjectMember;
        readonly projectUpdatedAt: number;
        readonly detail: CloudProjectDetail;
      },
      CloudProjectsError
    >;
    readonly unshare: (input: CloudProjectUnshareInput) => Effect.Effect<
      {
        readonly removed: true;
        readonly cloudProjectId: string;
        readonly userId: string;
        readonly projectUpdatedAt: number;
        readonly detail: CloudProjectDetail;
      },
      CloudProjectsError
    >;
  }
>()("t3/cloudProjects/CloudProjectService") {}

const make = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem;
  const idAllocator = yield* IdAllocator.IdAllocatorV2;
  const projectService = yield* ProjectService.ProjectService;
  const runtime = yield* CloudProjectRuntime.CloudProjectRuntime;
  const store = yield* CloudProjectStore.CloudProjectStore;
  const auth = yield* AtlasAuth.AtlasAuth;
  const client = yield* AtlasMcpClient.AtlasMcpClient;

  const projectLocks = yield* KeyedLock.make<string>();
  const detailSyncLocks = yield* KeyedLock.make<string>();
  const syncLock = yield* KeyedLock.make<string>();
  const lastSyncAtRef = yield* Ref.make<number | null>(null);
  const lastErrorRef = yield* Ref.make<string | null>(null);
  const eventBus = yield* PubSub.unbounded<CloudProjectsStreamEvent>();

  const nextCommandId = idAllocator.allocate
    .command({ fixtureName: "cloud-projects", commandName: "cloud-project-sync" })
    .pipe(Effect.orDie);
  const nextProjectId = idAllocator.allocate
    .project({ fixtureName: "cloud-projects" })
    .pipe(Effect.orDie);

  const ensureLocalProject = Effect.fn("CloudProjectService.ensureLocalProject")(function* (input: {
    readonly cloudProjectId: string;
    readonly name: string;
  }) {
    return yield* projectLocks.withLock(
      input.cloudProjectId,
      Effect.gen(function* () {
        const workspaceRoot = yield* runtime.ensureScratchDirectory(input.cloudProjectId);
        const existingRecord = yield* store.getByCloudId(input.cloudProjectId);
        if (Option.isSome(existingRecord) && existingRecord.value.localProjectId !== null) {
          const existingLocal = yield* projectService
            .getById(existingRecord.value.localProjectId)
            .pipe(Effect.orElseSucceed(() => Option.none()));
          if (Option.isSome(existingLocal)) {
            if (existingLocal.value.title !== input.name) {
              const commandId = yield* nextCommandId;
              yield* projectService
                .update({
                  commandId,
                  projectId: existingLocal.value.id,
                  title: input.name,
                })
                .pipe(Effect.ignore);
            }
            return {
              localProjectId: existingLocal.value.id,
              workspaceRoot: existingLocal.value.workspaceRoot,
            };
          }
        }

        const existingByRoot = yield* projectService
          .getByWorkspaceRoot(workspaceRoot)
          .pipe(Effect.orElseSucceed(() => Option.none()));
        if (Option.isSome(existingByRoot)) {
          store.indexLocalProject(input.cloudProjectId, existingByRoot.value.id);
          if (existingByRoot.value.title !== input.name) {
            const commandId = yield* nextCommandId;
            yield* projectService
              .update({
                commandId,
                projectId: existingByRoot.value.id,
                title: input.name,
              })
              .pipe(Effect.ignore);
          }
          return {
            localProjectId: existingByRoot.value.id,
            workspaceRoot: existingByRoot.value.workspaceRoot,
          };
        }

        const projectId = yield* nextProjectId;
        const commandId = yield* nextCommandId;
        // Register the mapping before creation so the initial project.created shell event carries cloudProjectId.
        store.indexLocalProject(input.cloudProjectId, projectId);
        const created = yield* projectService
          .create({
            commandId,
            projectId,
            title: input.name,
            workspaceRoot,
            createWorkspaceRootIfMissing: true,
          })
          .pipe(
            Effect.tapError(() =>
              Effect.sync(() => store.indexLocalProject(input.cloudProjectId, null)),
            ),
            Effect.mapError(
              (cause) =>
                new CloudProjectsError({
                  code: "INTERNAL_ERROR",
                  message: "Could not register the local workspace mirror for this Cloud Project.",
                  cause,
                }),
            ),
          );
        const iconCommandId = yield* nextCommandId;
        yield* projectService
          .update({
            commandId: iconCommandId,
            projectId: created.id,
            projectIcon: CLOUD_PROJECT_DEFAULT_ICON,
          })
          .pipe(Effect.ignore);
        return { localProjectId: created.id, workspaceRoot: created.workspaceRoot };
      }),
    );
  });

  const buildStatus = Effect.fn("CloudProjectService.buildStatus")(function* () {
    const [authState, atlasConfig, records, lastSyncAt, lastError] = yield* Effect.all([
      auth.authState,
      store.getConfig,
      store.list,
      Ref.get(lastSyncAtRef),
      Ref.get(lastErrorRef),
    ]);
    return {
      authState,
      config: atlasConfig,
      lastSyncAt,
      lastError,
      projects: records.map(CloudProjectStore.recordToSummary),
    } satisfies CloudProjectsStatus;
  });

  const publishStatus = Effect.fn("CloudProjectService.publishStatus")(function* () {
    const current = yield* buildStatus();
    yield* PubSub.publish(eventBus, { type: "status", status: current });
    return current;
  });

  const persistDetail = Effect.fn("CloudProjectService.persistDetail")(function* (
    wire: AtlasMcpClient.AtlasDetailWire,
    preloadedSkills?: ReadonlyMap<string, CloudProjectSkillDetail>,
  ) {
    const local = yield* ensureLocalProject({
      cloudProjectId: wire.id,
      name: wire.name,
    });
    const managedRoot = runtime.scratchDirectoryFor(wire.id);
    return yield* detailSyncLocks.withLock(
      wire.id,
      Effect.gen(function* () {
        const record = yield* store.upsertDetail({
          detail: wire,
          localProjectId: local.localProjectId,
          workspaceRoot: managedRoot,
        });
        const effectiveSkills = record.skills ?? wire.skills;
        yield* runtime
          .syncSkills({
            cloudProjectId: wire.id,
            workspaceRoot: managedRoot,
            skills: effectiveSkills,
            ...(preloadedSkills !== undefined ? { preloadedSkills } : {}),
          })
          .pipe(
            Effect.catchCause((cause) =>
              Effect.logWarning("Could not sync Cloud Project skills to disk", {
                cloudProjectId: wire.id,
                cause,
              }),
            ),
          );
        const detail: CloudProjectDetail = CloudProjectStore.recordToDetail(record, {
          allowLegacyNullSkills: true,
        }) ?? {
          ...wire,
          localProjectId: record.localProjectId,
        };
        yield* PubSub.publish(eventBus, { type: "detail", detail });
        return detail;
      }),
    );
  });

  const sync: CloudProjectService["Service"]["sync"] = syncLock.withLock(
    "sync",
    Effect.gen(function* () {
      const summaries = yield* client.listProjects.pipe(
        Effect.tapError((error) => Ref.set(lastErrorRef, error.message)),
      );
      const activeIds = new Set<string>();
      for (const summary of summaries) {
        activeIds.add(summary.id);
        const local = yield* ensureLocalProject({
          cloudProjectId: summary.id,
          name: summary.name,
        });
        yield* store.upsertSummary({
          summary,
          localProjectId: local.localProjectId,
          workspaceRoot: local.workspaceRoot,
        });
      }
      // Clear materialized skills while sync rows still exist; preserve rows if cleanup failed.
      const existingBeforePrune = yield* store.list;
      const preserveSyncIds = new Set<string>();
      for (const record of existingBeforePrune) {
        if (!activeIds.has(record.cloudProjectId)) {
          const cleared = yield* runtime.clearSkills(record.cloudProjectId);
          if (!cleared) {
            preserveSyncIds.add(record.cloudProjectId);
          }
        }
      }
      const removed = yield* store.pruneMissing(activeIds, { preserveSyncIds });
      for (const record of removed) {
        if (record.localProjectId !== null) {
          // Only auto-delete local mirror when empty; archive if it still holds local threads.
          const deleteCommandId = yield* nextCommandId;
          yield* projectService
            .delete({
              commandId: deleteCommandId,
              projectId: record.localProjectId,
              force: false,
            })
            .pipe(
              Effect.catch(() =>
                Effect.gen(function* () {
                  const archiveCommandId = yield* nextCommandId;
                  yield* projectService.update({
                    commandId: archiveCommandId,
                    projectId: record.localProjectId!,
                    archived: true,
                  });
                }).pipe(Effect.ignore),
              ),
            );
        }
        yield* PubSub.publish(eventBus, {
          type: "deleted",
          cloudProjectId: record.cloudProjectId,
        });
      }
      yield* Ref.set(lastSyncAtRef, yield* Clock.currentTimeMillis);
      yield* Ref.set(lastErrorRef, null);
      return yield* publishStatus();
    }).pipe(Effect.withSpan("CloudProjectService.sync")),
  );

  // Sync automatically whenever an OAuth sign-in finishes (e.g. via the browser callback route).
  yield* Stream.runForEach(auth.changes, () =>
    Effect.gen(function* () {
      if (yield* auth.holdsToken) {
        yield* sync.pipe(Effect.ignore);
      } else {
        yield* publishStatus();
      }
    }),
  ).pipe(Effect.forkScoped);

  const configure: CloudProjectService["Service"]["configure"] = Effect.fn(
    "CloudProjectService.configure",
  )(function* (input) {
    yield* store.saveConfig(input);
    yield* Ref.set(lastErrorRef, null);
    return yield* publishStatus();
  });

  const authStart: CloudProjectService["Service"]["authStart"] = Effect.fn(
    "CloudProjectService.authStart",
  )(function* (input) {
    return yield* auth.start(input);
  });

  const authComplete: CloudProjectService["Service"]["authComplete"] = Effect.fn(
    "CloudProjectService.authComplete",
  )(function* (callbackUrl) {
    yield* auth.complete(callbackUrl);
    return yield* sync.pipe(
      Effect.catch((error) =>
        Ref.set(lastErrorRef, error.message).pipe(Effect.andThen(publishStatus())),
      ),
    );
  });

  const authSignOut: CloudProjectService["Service"]["authSignOut"] = Effect.gen(function* () {
    yield* auth.signOut;
    yield* Ref.set(lastErrorRef, null);
    return yield* publishStatus();
  }).pipe(Effect.withSpan("CloudProjectService.authSignOut"));

  const get: CloudProjectService["Service"]["get"] = Effect.fn("CloudProjectService.get")(
    function* (input) {
      if (input.forceRefresh !== true) {
        const cached = yield* store.getByCloudId(input.cloudProjectId);
        if (Option.isSome(cached)) {
          const detail = CloudProjectStore.recordToDetail(cached.value);
          if (detail !== null) return detail;
        }
      }
      const wire = yield* client.getProject(input.cloudProjectId);
      const detail = yield* persistDetail(wire);
      yield* publishStatus();
      return detail;
    },
  );

  const create: CloudProjectService["Service"]["create"] = Effect.fn("CloudProjectService.create")(
    function* (input) {
      const wire = yield* client.createProject(input);
      const detail = yield* persistDetail(wire);
      yield* publishStatus();
      return detail;
    },
  );

  const update: CloudProjectService["Service"]["update"] = Effect.fn("CloudProjectService.update")(
    function* (input) {
      const wire = yield* client.updateProject(input);
      const detail = yield* persistDetail(wire);
      yield* publishStatus();
      return detail;
    },
  );

  const deleteProject: CloudProjectService["Service"]["deleteProject"] = Effect.fn(
    "CloudProjectService.deleteProject",
  )(function* (cloudProjectId) {
    const existing = yield* store.getByCloudId(cloudProjectId);
    yield* client.deleteProject(cloudProjectId);
    yield* store.remove(cloudProjectId);
    if (Option.isSome(existing) && existing.value.localProjectId !== null) {
      const commandId = yield* nextCommandId;
      yield* projectService
        .delete({
          commandId,
          projectId: existing.value.localProjectId,
          force: true,
        })
        .pipe(Effect.ignore);
    }
    const dir = runtime.scratchDirectoryFor(cloudProjectId);
    yield* fs.remove(dir, { recursive: true, force: true }).pipe(Effect.ignore);
    yield* PubSub.publish(eventBus, { type: "deleted", cloudProjectId });
    yield* publishStatus();
    return { deleted: true as const, cloudProjectId };
  });

  const upsertPointer: CloudProjectService["Service"]["upsertPointer"] = Effect.fn(
    "CloudProjectService.upsertPointer",
  )(function* (input) {
    const result = yield* client.upsertPointer(input);
    const wire = yield* client.getProject(input.cloudProjectId);
    const detail = yield* persistDetail(wire);
    yield* publishStatus();
    return {
      pointer: result.pointer,
      projectUpdatedAt: result.projectUpdatedAt,
      detail,
    };
  });

  const removePointer: CloudProjectService["Service"]["removePointer"] = Effect.fn(
    "CloudProjectService.removePointer",
  )(function* (input) {
    const result = yield* client.removePointer(input);
    const wire = yield* client.getProject(input.cloudProjectId);
    const detail = yield* persistDetail(wire);
    yield* publishStatus();
    return {
      removed: true as const,
      cloudProjectId: result.projectId,
      pointerId: result.pointerId,
      projectUpdatedAt: result.projectUpdatedAt,
      detail,
    };
  });

  const getSkill: CloudProjectService["Service"]["getSkill"] = Effect.fn(
    "CloudProjectService.getSkill",
  )(function* (input) {
    return yield* client.getSkill(input);
  });

  const upsertSkill: CloudProjectService["Service"]["upsertSkill"] = Effect.fn(
    "CloudProjectService.upsertSkill",
  )(function* (input) {
    const result = yield* detailSyncLocks.withLock(
      input.cloudProjectId,
      Effect.gen(function* () {
        if (input.createOnly === true && input.skillId === undefined) {
          const normalizedTarget = input.name.trim().toLowerCase();
          const latest = yield* client.getProject(input.cloudProjectId);
          if (latest.skills.some((skill) => skill.name === normalizedTarget)) {
            return yield* new CloudProjectsError({
              code: "CONFLICT",
              message: `A skill named "${normalizedTarget}" already exists in this project. Edit the existing skill instead.`,
            });
          }
        }
        return yield* client.upsertSkill(input);
      }),
    );
    const skillSummary: CloudProjectSkillSummary = {
      id: result.skill.id,
      projectId: result.skill.projectId,
      name: result.skill.name,
      description: result.skill.description,
      source: result.skill.source,
      filePaths: result.skill.files.map((file) => file.path),
      createdAt: result.skill.createdAt,
      updatedAt: result.skill.updatedAt,
    };
    const wire = yield* client.getProject(input.cloudProjectId).pipe(
      Effect.catch((error) =>
        Effect.gen(function* () {
          if (error.code !== "NETWORK_ERROR" && error.code !== "INTERNAL_ERROR") {
            return yield* error;
          }
          yield* Effect.logWarning(
            "Atlas saved skill but follow-up get_project failed; keeping cached detail stale for next refresh",
            { cloudProjectId: input.cloudProjectId, error: error.message },
          );
          const cached = yield* store.getByCloudId(input.cloudProjectId);
          const existing = Option.flatMap(cached, (record) =>
            Option.fromNullishOr(CloudProjectStore.recordToDetail(record)),
          );
          if (Option.isNone(existing)) {
            return yield* error;
          }
          const nextSkills = [
            ...existing.value.skills.filter(
              (skill) => skill.id !== skillSummary.id && skill.name !== skillSummary.name,
            ),
            skillSummary,
          ].toSorted((left, right) => left.name.localeCompare(right.name));
          const { localProjectId: _ignored, ...rest } = existing.value;
          // Keep existing.updatedAt so the next run sees projectUpdatedAt > cached updatedAt and refreshes authoritatively.
          return {
            ...rest,
            skills: nextSkills,
          };
        }),
      ),
    );
    const detail = yield* persistDetail(wire, new Map([[result.skill.name, result.skill]]));
    yield* publishStatus();
    return {
      skill: result.skill,
      projectUpdatedAt: result.projectUpdatedAt,
      detail,
    };
  });

  const removeSkill: CloudProjectService["Service"]["removeSkill"] = Effect.fn(
    "CloudProjectService.removeSkill",
  )(function* (input) {
    const result = yield* client.removeSkill(input);
    const wire = yield* client.getProject(input.cloudProjectId).pipe(
      Effect.catch((error) =>
        Effect.gen(function* () {
          if (error.code !== "NETWORK_ERROR" && error.code !== "INTERNAL_ERROR") {
            return yield* error;
          }
          yield* Effect.logWarning(
            "Atlas removed skill but follow-up get_project failed; keeping cached detail stale for next refresh",
            { cloudProjectId: input.cloudProjectId, error: error.message },
          );
          const cached = yield* store.getByCloudId(input.cloudProjectId);
          const existing = Option.flatMap(cached, (record) =>
            Option.fromNullishOr(CloudProjectStore.recordToDetail(record)),
          );
          if (Option.isNone(existing)) {
            return yield* error;
          }
          const nextSkills = existing.value.skills.filter(
            (skill) => skill.id !== result.skillId && skill.name !== result.name,
          );
          const { localProjectId: _ignored, ...rest } = existing.value;
          // Keep existing.updatedAt so the next run refreshes authoritatively from Atlas.
          return {
            ...rest,
            skills: nextSkills,
          };
        }),
      ),
    );
    const detail = yield* persistDetail(wire);
    yield* publishStatus();
    return {
      removed: true as const,
      cloudProjectId: result.projectId,
      skillId: result.skillId,
      name: result.name,
      projectUpdatedAt: result.projectUpdatedAt,
      detail,
    };
  });

  const share: CloudProjectService["Service"]["share"] = Effect.fn("CloudProjectService.share")(
    function* (input) {
      const result = yield* client.shareProject(input);
      const wire = yield* client.getProject(input.cloudProjectId);
      const detail = yield* persistDetail(wire);
      yield* publishStatus();
      return {
        member: result.member,
        projectUpdatedAt: result.projectUpdatedAt,
        detail,
      };
    },
  );

  const unshare: CloudProjectService["Service"]["unshare"] = Effect.fn(
    "CloudProjectService.unshare",
  )(function* (input) {
    const result = yield* client.unshareProject(input);
    const wire = yield* client.getProject(input.cloudProjectId);
    const detail = yield* persistDetail(wire);
    yield* publishStatus();
    return {
      removed: true as const,
      cloudProjectId: result.projectId,
      userId: result.userId,
      projectUpdatedAt: result.projectUpdatedAt,
      detail,
    };
  });

  return CloudProjectService.of({
    status: buildStatus(),
    changes: Stream.fromPubSub(eventBus),
    configure,
    authStart,
    authComplete,
    authSignOut,
    sync,
    get,
    create,
    update,
    deleteProject,
    upsertPointer,
    removePointer,
    getSkill,
    upsertSkill,
    removeSkill,
    share,
    unshare,
  });
});

export const layer = Layer.effect(CloudProjectService, make);
