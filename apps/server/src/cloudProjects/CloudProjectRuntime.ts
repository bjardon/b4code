import type { ResolvedMcpServer } from "@t3tools/contracts/agentTools";
import type { ProjectId } from "@t3tools/contracts/baseSchemas";
import {
  CloudProjectsError,
  isValidCloudProjectSkillName,
  validateCloudProjectSkillFiles,
  validateCloudProjectSkillPath,
  type CloudProjectDetail,
  type CloudProjectSkillDetail,
  type CloudProjectSkillSummary,
} from "@t3tools/contracts/cloudProjects";
import type { ProviderAdapterCloudProjectContext } from "@t3tools/provider-core/server/ProviderAdapter";
import * as KeyedLock from "@t3tools/shared/KeyedLock";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as Yaml from "yaml";

import * as ServerConfig from "../config.ts";
import * as AtlasAuth from "./AtlasAuth.ts";
import * as AtlasMcpClient from "./AtlasMcpClient.ts";
import * as CloudProjectStore from "./CloudProjectStore.ts";

export const ATLAS_MCP_SERVER_NAME = "atlas";
const RUN_CONTEXT_STALENESS_TIMEOUT = Duration.seconds(5);
const SKILL_SYNC_CONCURRENCY = 4;
const SKILL_SYNC_TOTAL_BUDGET_MS = 15_000;
const FRONTMATTER_PATTERN = /^\uFEFF?---[ \t]*\r?\n([\s\S]*?)\r?\n---[ \t]*(?:\r?\n|$)/;
const isCloudProjectsError = Schema.is(CloudProjectsError);

function safeCloudProjectDirSlug(cloudProjectId: string): string {
  const sanitized = cloudProjectId.replaceAll(/[^a-zA-Z0-9_-]/g, "_").slice(0, 96);
  return sanitized.length > 0 ? sanitized : "project";
}

function isStrictlyWithin(pathApi: Path.Path, rootDir: string, candidate: string): boolean {
  const relative = pathApi.relative(rootDir, candidate);
  return (
    relative.length > 0 &&
    relative !== ".." &&
    !relative.startsWith(`..${pathApi.sep}`) &&
    !pathApi.isAbsolute(relative)
  );
}

function isWithinOrEqual(pathApi: Path.Path, rootDir: string, candidate: string): boolean {
  const relative = pathApi.relative(rootDir, candidate);
  return (
    relative === "" ||
    (relative !== ".." && !relative.startsWith(`..${pathApi.sep}`) && !pathApi.isAbsolute(relative))
  );
}

function formatValidationIssue(
  skillName: string,
  issue: NonNullable<ReturnType<typeof validateCloudProjectSkillFiles>>,
): string {
  switch (issue.code) {
    case "invalid_name":
      return `Invalid Cloud Project skill name "${skillName}".`;
    case "empty_files":
    case "too_many_files":
      return `Skill "${skillName}" has an invalid number of files.`;
    case "missing_skill_md":
      return `Skill "${skillName}" is missing required SKILL.md.`;
    case "empty_skill_md":
      return `Skill "${skillName}" has an empty SKILL.md.`;
    case "bundle_too_large":
      return `Skill "${skillName}" exceeds the 512 KiB size limit.`;
    case "invalid_path":
      return `Refusing to materialize unsafe skill file path "${issue.path}".`;
    case "duplicate_path":
      return `Duplicate skill file path "${issue.path}" in skill "${skillName}".`;
    case "path_conflict":
      return `Skill "${skillName}" has a file/directory path conflict at "${issue.path}".`;
  }
}

/**
 * Ensures materialized SKILL.md carries valid YAML frontmatter with Atlas's normalized `name` and
 * a non-empty `description` so Codex, Antigravity, and Claude all discover and index it reliably.
 */
function normalizeMaterializedSkillMd(skill: CloudProjectSkillDetail, content: string): string {
  const match = FRONTMATTER_PATTERN.exec(content);
  let frontmatter: Record<string, unknown> = {};
  let body = content;

  if (match !== null) {
    try {
      const parsed: unknown = Yaml.parse(match[1]!);
      if (parsed !== null && typeof parsed === "object" && !Array.isArray(parsed)) {
        frontmatter = { ...(parsed as Record<string, unknown>) };
        body = content.slice(match[0].length);
      }
    } catch {
      // Preserve raw content as body if frontmatter is malformed YAML.
    }
  }

  const rawFrontmatterDesc =
    typeof frontmatter.description === "string" ? frontmatter.description.trim() : "";
  // Prefer Atlas's resolved description so edits to the Description field propagate to native loaders.
  const description =
    skill.description.trim().length > 0
      ? skill.description.trim()
      : rawFrontmatterDesc.length > 0
        ? rawFrontmatterDesc
        : `Project skill ${skill.name}`;

  const nextFrontmatter: Record<string, unknown> = {
    ...frontmatter,
    name: skill.name,
    description,
  };
  const serializedYaml = Yaml.stringify(nextFrontmatter).trimEnd();
  return `---\n${serializedYaml}\n---\n${body}`;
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
    skills: detail.skills.map((skill) => ({
      id: skill.id,
      name: skill.name,
      description: skill.description,
      source: skill.source,
      filePaths: skill.filePaths,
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
    readonly materializeSkill: (input: {
      readonly workspaceRoot: string;
      readonly skill: CloudProjectSkillDetail;
      readonly isTracked?: boolean;
    }) => Effect.Effect<void, CloudProjectsError>;
    readonly syncSkills: (input: {
      readonly cloudProjectId: string;
      readonly workspaceRoot: string;
      readonly skills: ReadonlyArray<CloudProjectSkillSummary>;
      readonly preloadedSkills?: ReadonlyMap<string, CloudProjectSkillDetail>;
    }) => Effect.Effect<void, CloudProjectsError>;
    readonly clearSkills: (cloudProjectId: string) => Effect.Effect<boolean>;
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
  let stagingCounter = 0;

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

  const assertNotSymlink = Effect.fn("CloudProjectRuntime.assertNotSymlink")(function* (
    targetPath: string,
  ) {
    const info = yield* fs.lstat(targetPath).pipe(Effect.option);
    if (Option.isSome(info) && info.value.type === "SymbolicLink") {
      return yield* new CloudProjectsError({
        code: "INVALID_ARGUMENT",
        message: `Refusing to traverse symbolic link at "${targetPath}".`,
      });
    }
  });

  const assertManagedWorkspaceRoot = Effect.fn("CloudProjectRuntime.assertManagedWorkspaceRoot")(
    function* (cloudProjectId: string, workspaceRoot: string) {
      const expected = path.resolve(scratchDirectoryFor(cloudProjectId));
      const actual = path.resolve(workspaceRoot);
      if (actual !== expected) {
        return yield* new CloudProjectsError({
          code: "INVALID_ARGUMENT",
          message: `Refusing to manage Cloud Project skills outside its managed runtime directory.`,
        });
      }
      yield* assertNotSymlink(cloudProjectsRoot);
      yield* assertNotSymlink(actual);
      return actual;
    },
  );

  const ensureSafeDirectoryChain = Effect.fn("CloudProjectRuntime.ensureSafeDirectoryChain")(
    function* (workspaceRoot: string, segments: ReadonlyArray<string>) {
      const resolvedRoot = path.resolve(workspaceRoot);
      yield* assertNotSymlink(resolvedRoot);
      let current = resolvedRoot;
      for (const segment of segments) {
        current = path.join(current, segment);
        if (!isStrictlyWithin(path, resolvedRoot, current)) {
          return yield* new CloudProjectsError({
            code: "INVALID_ARGUMENT",
            message: "Refusing to create directory outside workspace root.",
          });
        }
        yield* assertNotSymlink(current);
        yield* fs.makeDirectory(current, { recursive: true }).pipe(
          Effect.mapError(
            (cause) =>
              new CloudProjectsError({
                code: "INTERNAL_ERROR",
                message: "Could not prepare skill directory for Cloud Project.",
                cause,
              }),
          ),
        );
      }
      return current;
    },
  );

  /**
   * Verifies every existing ancestor in a directory chain is a real Directory (not a symlink).
   * Returns `Option.some(dir)` if the target directory exists safely, `Option.none()` if absent,
   * or fails with `INVALID_ARGUMENT` if any component is a symlink or non-directory.
   */
  const verifyExistingSafeDirChain = Effect.fn("CloudProjectRuntime.verifyExistingSafeDirChain")(
    function* (workspaceRoot: string, segments: ReadonlyArray<string>) {
      const resolvedRoot = path.resolve(workspaceRoot);
      const rootInfo = yield* fs.lstat(resolvedRoot).pipe(Effect.option);
      if (Option.isNone(rootInfo)) return Option.none<string>();
      if (rootInfo.value.type !== "Directory") {
        return yield* new CloudProjectsError({
          code: "INVALID_ARGUMENT",
          message: `Refusing to traverse non-directory workspace root "${resolvedRoot}".`,
        });
      }
      let current = resolvedRoot;
      for (const segment of segments) {
        current = path.join(current, segment);
        if (!isStrictlyWithin(path, resolvedRoot, current)) {
          return yield* new CloudProjectsError({
            code: "INVALID_ARGUMENT",
            message: "Refusing to traverse path outside workspace root.",
          });
        }
        const info = yield* fs.lstat(current).pipe(Effect.option);
        if (Option.isNone(info)) return Option.none<string>();
        if (info.value.type !== "Directory") {
          return yield* new CloudProjectsError({
            code: "INVALID_ARGUMENT",
            message: `Refusing to traverse non-directory or symbolic link at "${current}".`,
          });
        }
      }
      return Option.some(current);
    },
  );

  const expectedClaudeSymlinkTarget = (skillName: string) => `../../.agents/skills/${skillName}`;

  const materializeSkill: CloudProjectRuntime["Service"]["materializeSkill"] = Effect.fn(
    "CloudProjectRuntime.materializeSkill",
  )(function* ({ workspaceRoot, skill, isTracked }) {
    const validationIssue = validateCloudProjectSkillFiles(skill.name, skill.files);
    if (validationIssue !== null) {
      return yield* new CloudProjectsError({
        code: "INVALID_ARGUMENT",
        message: formatValidationIssue(skill.name, validationIssue),
      });
    }

    const resolvedWorkspaceRoot = yield* assertManagedWorkspaceRoot(skill.projectId, workspaceRoot);
    const agentsSkillsRoot = yield* ensureSafeDirectoryChain(resolvedWorkspaceRoot, [
      ".agents",
      "skills",
    ]);
    const claudeSkillsRoot = yield* ensureSafeDirectoryChain(resolvedWorkspaceRoot, [
      ".claude",
      "skills",
    ]);

    const skillDir = path.resolve(agentsSkillsRoot, skill.name);
    if (!isStrictlyWithin(path, agentsSkillsRoot, skillDir)) {
      return yield* new CloudProjectsError({
        code: "INVALID_ARGUMENT",
        message: `Skill directory for "${skill.name}" escaped .agents/skills.`,
      });
    }

    const claudeLinkPath = path.resolve(claudeSkillsRoot, skill.name);
    if (!isStrictlyWithin(path, claudeSkillsRoot, claudeLinkPath)) {
      return yield* new CloudProjectsError({
        code: "INVALID_ARGUMENT",
        message: `Skill symlink path for "${skill.name}" escaped .claude/skills.`,
      });
    }

    const realAgentsSkillsRoot = yield* fs.realPath(agentsSkillsRoot).pipe(
      Effect.mapError(
        (cause) =>
          new CloudProjectsError({
            code: "INTERNAL_ERROR",
            message: "Could not resolve .agents/skills directory.",
            cause,
          }),
      ),
    );

    const stagingNow = yield* Clock.currentTimeMillis;
    const stagingToken = `${stagingNow}-${++stagingCounter}`;
    const stagingDir = path.join(agentsSkillsRoot, `.b4-tmp-${skill.name}-${stagingToken}`);
    const backupDir = path.join(agentsSkillsRoot, `.b4-bak-${skill.name}-${stagingToken}`);

    // Stage all files into a hidden sibling directory first so failures preserve any working skill.
    const stageBundle = Effect.gen(function* () {
      yield* fs.makeDirectory(stagingDir, { recursive: true }).pipe(
        Effect.mapError(
          (cause) =>
            new CloudProjectsError({
              code: "INTERNAL_ERROR",
              message: `Could not create staging directory for skill "${skill.name}".`,
              cause,
            }),
        ),
      );
      const realStagingDir = yield* fs.realPath(stagingDir).pipe(
        Effect.mapError(
          (cause) =>
            new CloudProjectsError({
              code: "INTERNAL_ERROR",
              message: `Could not resolve staging directory for skill "${skill.name}".`,
              cause,
            }),
        ),
      );
      if (!isStrictlyWithin(path, realAgentsSkillsRoot, realStagingDir)) {
        return yield* new CloudProjectsError({
          code: "INVALID_ARGUMENT",
          message: `Staging directory for "${skill.name}" escaped .agents/skills.`,
        });
      }

      for (const file of skill.files) {
        const segments = file.path.split("/");
        const targetPath = path.resolve(stagingDir, ...segments);
        if (!isStrictlyWithin(path, stagingDir, targetPath)) {
          return yield* new CloudProjectsError({
            code: "INVALID_ARGUMENT",
            message: `Refusing to write skill file "${file.path}" outside skill directory.`,
          });
        }
        const parentDir = path.dirname(targetPath);
        if (!isWithinOrEqual(path, stagingDir, parentDir)) {
          return yield* new CloudProjectsError({
            code: "INVALID_ARGUMENT",
            message: `Parent directory escaped skill folder for "${skill.name}".`,
          });
        }
        yield* fs.makeDirectory(parentDir, { recursive: true }).pipe(
          Effect.mapError(
            (cause) =>
              new CloudProjectsError({
                code: "INTERNAL_ERROR",
                message: `Could not create subdirectory for skill "${skill.name}".`,
                cause,
              }),
          ),
        );
        const realParentDir = yield* fs.realPath(parentDir).pipe(
          Effect.mapError(
            (cause) =>
              new CloudProjectsError({
                code: "INTERNAL_ERROR",
                message: `Could not resolve subdirectory for skill "${skill.name}".`,
                cause,
              }),
          ),
        );
        if (!isWithinOrEqual(path, realStagingDir, realParentDir)) {
          return yield* new CloudProjectsError({
            code: "INVALID_ARGUMENT",
            message: `Resolved parent directory escaped skill folder for "${skill.name}".`,
          });
        }
        const fileContent =
          file.path === "SKILL.md"
            ? normalizeMaterializedSkillMd(skill, file.content)
            : file.content;
        yield* fs.writeFileString(targetPath, fileContent).pipe(
          Effect.mapError(
            (cause) =>
              new CloudProjectsError({
                code: "INTERNAL_ERROR",
                message: `Could not write file for skill "${skill.name}".`,
                cause,
              }),
          ),
        );
      }

      const expectedTarget = expectedClaudeSymlinkTarget(skill.name);
      const linkInfo = yield* fs.lstat(claudeLinkPath).pipe(Effect.option);
      let hasManagedLink = false;
      if (Option.isSome(linkInfo)) {
        if (linkInfo.value.type !== "SymbolicLink") {
          return yield* new CloudProjectsError({
            code: "CONFLICT",
            message: `Refusing to overwrite non-symlink entry at "${claudeLinkPath}".`,
          });
        }
        const currentTarget = yield* fs.readLink(claudeLinkPath).pipe(Effect.option);
        if (Option.isNone(currentTarget) || currentTarget.value !== expectedTarget) {
          return yield* new CloudProjectsError({
            code: "CONFLICT",
            message: `Refusing to overwrite unmanaged symlink at "${claudeLinkPath}".`,
          });
        }
        hasManagedLink = true;
      }

      const existingInfo = yield* fs.lstat(skillDir).pipe(Effect.option);
      if (Option.isSome(existingInfo) && isTracked !== true) {
        return yield* new CloudProjectsError({
          code: "CONFLICT",
          message: `Refusing to overwrite unmanaged local skill "${skill.name}".`,
        });
      }

      // Perform directory swap and symlink creation uninterruptibly, retaining backup until both succeed.
      yield* Effect.uninterruptible(
        Effect.gen(function* () {
          let backedUp = false;
          if (Option.isSome(existingInfo)) {
            if (existingInfo.value.type === "Directory") {
              yield* fs.rename(skillDir, backupDir).pipe(
                Effect.mapError(
                  (cause) =>
                    new CloudProjectsError({
                      code: "INTERNAL_ERROR",
                      message: `Could not stage replacement for skill "${skill.name}".`,
                      cause,
                    }),
                ),
              );
              backedUp = true;
            } else {
              yield* fs.remove(skillDir, { force: true }).pipe(
                Effect.mapError(
                  (cause) =>
                    new CloudProjectsError({
                      code: "INTERNAL_ERROR",
                      message: `Could not clear existing entry for skill "${skill.name}".`,
                      cause,
                    }),
                ),
              );
            }
          }

          const rollbackSwap = Effect.fn("CloudProjectRuntime.rollbackSwap")(function* () {
            yield* fs.remove(skillDir, { recursive: true, force: true }).pipe(Effect.ignore);
            if (backedUp) {
              yield* fs.rename(backupDir, skillDir).pipe(Effect.ignore);
            }
          });

          yield* fs.rename(stagingDir, skillDir).pipe(
            Effect.tapError(() =>
              backedUp ? fs.rename(backupDir, skillDir).pipe(Effect.ignore) : Effect.void,
            ),
            Effect.mapError(
              (cause) =>
                new CloudProjectsError({
                  code: "INTERNAL_ERROR",
                  message: `Could not publish materialized skill "${skill.name}".`,
                  cause,
                }),
            ),
          );

          if (!hasManagedLink) {
            yield* fs.symlink(expectedTarget, claudeLinkPath).pipe(
              Effect.tapError(() => rollbackSwap()),
              Effect.mapError(
                (cause) =>
                  new CloudProjectsError({
                    code: "INTERNAL_ERROR",
                    message: `Could not create .claude/skills symlink for "${skill.name}".`,
                    cause,
                  }),
              ),
            );
          }

          if (backedUp) {
            yield* fs.remove(backupDir, { recursive: true, force: true }).pipe(Effect.ignore);
          }
        }),
      );
    }).pipe(
      Effect.onError(() =>
        fs.remove(stagingDir, { recursive: true, force: true }).pipe(Effect.ignore),
      ),
    );

    yield* stageBundle;
  });

  const removeMaterializedSkill = Effect.fn("CloudProjectRuntime.removeMaterializedSkill")(
    function* (cloudProjectId: string, workspaceRoot: string, skillName: string) {
      if (!isValidCloudProjectSkillName(skillName)) {
        return yield* new CloudProjectsError({
          code: "INVALID_ARGUMENT",
          message: `Refusing to remove invalid skill name "${skillName}".`,
        });
      }
      const resolvedWorkspaceRoot = yield* assertManagedWorkspaceRoot(
        cloudProjectId,
        workspaceRoot,
      );

      // Independently validate each parent chain before deleting anything in that tree.
      const agentsSkillsRoot = yield* verifyExistingSafeDirChain(resolvedWorkspaceRoot, [
        ".agents",
        "skills",
      ]);
      const claudeSkillsRoot = yield* verifyExistingSafeDirChain(resolvedWorkspaceRoot, [
        ".claude",
        "skills",
      ]);

      if (Option.isSome(agentsSkillsRoot)) {
        const skillDir = path.resolve(agentsSkillsRoot.value, skillName);
        if (!isStrictlyWithin(path, agentsSkillsRoot.value, skillDir)) {
          return yield* new CloudProjectsError({
            code: "INVALID_ARGUMENT",
            message: `Refusing to remove path outside .agents/skills.`,
          });
        }
        const info = yield* fs.lstat(skillDir).pipe(Effect.option);
        if (Option.isSome(info)) {
          if (info.value.type === "SymbolicLink") {
            yield* fs.remove(skillDir, { force: true }).pipe(
              Effect.mapError(
                (cause) =>
                  new CloudProjectsError({
                    code: "INTERNAL_ERROR",
                    message: `Could not remove symlink for skill "${skillName}".`,
                    cause,
                  }),
              ),
            );
          } else {
            yield* fs.remove(skillDir, { recursive: true, force: true }).pipe(
              Effect.mapError(
                (cause) =>
                  new CloudProjectsError({
                    code: "INTERNAL_ERROR",
                    message: `Could not remove materialized skill "${skillName}".`,
                    cause,
                  }),
              ),
            );
          }
        }
      }

      if (Option.isSome(claudeSkillsRoot)) {
        const claudeLinkPath = path.resolve(claudeSkillsRoot.value, skillName);
        if (!isStrictlyWithin(path, claudeSkillsRoot.value, claudeLinkPath)) {
          return yield* new CloudProjectsError({
            code: "INVALID_ARGUMENT",
            message: `Refusing to remove path outside .claude/skills.`,
          });
        }
        const linkInfo = yield* fs.lstat(claudeLinkPath).pipe(Effect.option);
        if (Option.isSome(linkInfo) && linkInfo.value.type === "SymbolicLink") {
          const target = yield* fs.readLink(claudeLinkPath).pipe(Effect.option);
          if (Option.isSome(target) && target.value === expectedClaudeSymlinkTarget(skillName)) {
            yield* fs.remove(claudeLinkPath, { force: true }).pipe(
              Effect.mapError(
                (cause) =>
                  new CloudProjectsError({
                    code: "INTERNAL_ERROR",
                    message: `Could not remove .claude/skills symlink for "${skillName}".`,
                    cause,
                  }),
              ),
            );
          }
        }
      }
    },
  );

  const isSkillMaterializedOnDisk = Effect.fn("CloudProjectRuntime.isSkillMaterializedOnDisk")(
    function* (workspaceRoot: string, summary: CloudProjectSkillSummary) {
      if (!isValidCloudProjectSkillName(summary.name)) return false;
      const resolvedWorkspaceRoot = path.resolve(workspaceRoot);
      const agentsRoot = yield* verifyExistingSafeDirChain(resolvedWorkspaceRoot, [
        ".agents",
        "skills",
      ]).pipe(Effect.orElseSucceed(() => Option.none<string>()));
      const claudeRoot = yield* verifyExistingSafeDirChain(resolvedWorkspaceRoot, [
        ".claude",
        "skills",
      ]).pipe(Effect.orElseSucceed(() => Option.none<string>()));
      if (Option.isNone(agentsRoot) || Option.isNone(claudeRoot)) return false;

      const skillDir = path.resolve(agentsRoot.value, summary.name);
      if (!isStrictlyWithin(path, agentsRoot.value, skillDir)) return false;
      const skillDirInfo = yield* fs.lstat(skillDir).pipe(Effect.option);
      if (Option.isNone(skillDirInfo) || skillDirInfo.value.type !== "Directory") return false;

      const expectedPaths = summary.filePaths.length > 0 ? summary.filePaths : ["SKILL.md"];
      for (const relPath of expectedPaths) {
        if (validateCloudProjectSkillPath(relPath) !== null) return false;
        const segments = relPath.split("/");
        let current = skillDir;
        for (let index = 0; index < segments.length; index += 1) {
          current = path.join(current, segments[index]!);
          if (!isStrictlyWithin(path, skillDir, current)) return false;
          const info = yield* fs.lstat(current).pipe(Effect.option);
          if (Option.isNone(info)) return false;
          const isLeaf = index === segments.length - 1;
          if (isLeaf ? info.value.type !== "File" : info.value.type !== "Directory") {
            return false;
          }
        }
      }

      const claudeLinkPath = path.resolve(claudeRoot.value, summary.name);
      if (!isStrictlyWithin(path, claudeRoot.value, claudeLinkPath)) return false;
      const linkInfo = yield* fs.lstat(claudeLinkPath).pipe(Effect.option);
      if (Option.isNone(linkInfo) || linkInfo.value.type !== "SymbolicLink") return false;
      const linkTarget = yield* fs.readLink(claudeLinkPath).pipe(Effect.option);
      return (
        Option.isSome(linkTarget) && linkTarget.value === expectedClaudeSymlinkTarget(summary.name)
      );
    },
  );

  const syncSkillsUnlocked = Effect.fn("CloudProjectRuntime.syncSkillsUnlocked")(function* (input: {
    readonly cloudProjectId: string;
    readonly workspaceRoot: string;
    readonly skills: ReadonlyArray<CloudProjectSkillSummary>;
    readonly preloadedSkills?: ReadonlyMap<string, CloudProjectSkillDetail>;
  }) {
    const resolvedWorkspaceRoot = yield* assertManagedWorkspaceRoot(
      input.cloudProjectId,
      input.workspaceRoot,
    );
    const desiredNames = new Set(input.skills.map((skill) => skill.name));
    const syncedRecords = yield* store.listSyncedSkills(input.cloudProjectId);
    const syncedByName = new Map(syncedRecords.map((record) => [record.skillName, record]));

    // Prune only tracked skills; preserve the sync row if deletion fails (e.g. symlinked ancestor).
    for (const record of syncedRecords) {
      if (desiredNames.has(record.skillName)) continue;
      const removed = yield* removeMaterializedSkill(
        input.cloudProjectId,
        resolvedWorkspaceRoot,
        record.skillName,
      ).pipe(Effect.result);
      if (removed._tag === "Failure") {
        yield* Effect.logWarning("Could not prune removed Cloud Project skill", {
          cloudProjectId: input.cloudProjectId,
          skillName: record.skillName,
          error: removed.failure.message,
        });
        continue;
      }
      yield* store.removeSyncedSkill(input.cloudProjectId, record.skillName);
    }

    const deadlineMs = (yield* Clock.currentTimeMillis) + SKILL_SYNC_TOTAL_BUDGET_MS;

    const syncOneSkill = Effect.fn("CloudProjectRuntime.syncOneSkill")(function* (
      summary: CloudProjectSkillSummary,
    ) {
      if (!isValidCloudProjectSkillName(summary.name)) {
        return yield* new CloudProjectsError({
          code: "INVALID_ARGUMENT",
          message: `Invalid Cloud Project skill name "${summary.name}".`,
        });
      }
      const synced = syncedByName.get(summary.name);
      const upToDate =
        synced !== undefined &&
        synced.skillId === summary.id &&
        synced.atlasUpdatedAt === summary.updatedAt &&
        (yield* isSkillMaterializedOnDisk(resolvedWorkspaceRoot, summary));
      if (upToDate) return;

      const remainingMs = deadlineMs - (yield* Clock.currentTimeMillis);
      if (remainingMs <= 0) {
        return yield* new CloudProjectsError({
          code: "NETWORK_ERROR",
          message: `Exceeded Cloud Project skill sync budget before syncing "${summary.name}".`,
        });
      }

      const preloaded = input.preloadedSkills?.get(summary.name);
      const bundle =
        preloaded !== undefined &&
        preloaded.projectId === input.cloudProjectId &&
        preloaded.id === summary.id &&
        preloaded.name === summary.name &&
        preloaded.updatedAt === summary.updatedAt
          ? preloaded
          : yield* client
              .getSkill({
                cloudProjectId: input.cloudProjectId,
                skillId: summary.id,
              })
              .pipe(
                Effect.timeout(
                  Duration.millis(
                    Math.min(Duration.toMillis(RUN_CONTEXT_STALENESS_TIMEOUT), remainingMs),
                  ),
                ),
                Effect.mapError((cause) =>
                  isCloudProjectsError(cause)
                    ? cause
                    : new CloudProjectsError({
                        code: "NETWORK_ERROR",
                        message: `Timed out fetching skill "${summary.name}" from Atlas.`,
                        cause,
                      }),
                ),
              );

      if (
        bundle.projectId !== input.cloudProjectId ||
        bundle.id !== summary.id ||
        bundle.name !== summary.name
      ) {
        return yield* new CloudProjectsError({
          code: "CONFLICT",
          message: `Fetched skill bundle "${bundle.name}" did not match project summary "${summary.name}".`,
        });
      }

      // Mark tracked row stale (rather than deleting) so a failed replacement never orphans disk files.
      if (synced !== undefined) {
        yield* store.upsertSyncedSkill({
          cloudProjectId: input.cloudProjectId,
          skillName: summary.name,
          skillId: summary.id,
          atlasUpdatedAt: 0,
        });
      }
      yield* materializeSkill({
        workspaceRoot: resolvedWorkspaceRoot,
        skill: bundle,
        isTracked: synced !== undefined,
      });
      yield* store.upsertSyncedSkill({
        cloudProjectId: input.cloudProjectId,
        skillName: bundle.name,
        skillId: bundle.id,
        atlasUpdatedAt: bundle.updatedAt,
      });
    });

    // Isolate failures per skill so one bad skill never blocks syncing the rest.
    yield* Effect.forEach(
      input.skills,
      (summary) =>
        syncOneSkill(summary).pipe(
          Effect.catchCause((cause) =>
            Effect.logWarning("Could not sync Cloud Project skill", {
              cloudProjectId: input.cloudProjectId,
              skillName: summary.name,
              cause,
            }),
          ),
        ),
      { concurrency: SKILL_SYNC_CONCURRENCY, discard: true },
    );
  });

  const syncSkills: CloudProjectRuntime["Service"]["syncSkills"] = Effect.fn(
    "CloudProjectRuntime.syncSkills",
  )(function* (input) {
    return yield* refreshLocks.withLock(input.cloudProjectId, syncSkillsUnlocked(input));
  });

  const clearSkills: CloudProjectRuntime["Service"]["clearSkills"] = Effect.fn(
    "CloudProjectRuntime.clearSkills",
  )(function* (cloudProjectId) {
    const managedRoot = scratchDirectoryFor(cloudProjectId);
    return yield* refreshLocks.withLock(
      cloudProjectId,
      Effect.gen(function* () {
        yield* syncSkillsUnlocked({
          cloudProjectId,
          workspaceRoot: managedRoot,
          skills: [],
        });
        const remaining = yield* store.listSyncedSkills(cloudProjectId);
        return remaining.length === 0;
      }).pipe(
        Effect.catchCause((cause) =>
          Effect.logWarning("Could not clear materialized Cloud Project skills", {
            cloudProjectId,
            cause,
          }).pipe(Effect.as(false)),
        ),
      ),
    );
  });

  const resolveRunContext: CloudProjectRuntime["Service"]["resolveRunContext"] = Effect.fn(
    "CloudProjectRuntime.resolveRunContext",
  )(function* (localProjectId) {
    const cloudProjectId = store.cloudProjectIdForLocal(localProjectId);
    if (cloudProjectId === undefined) return Option.none();

    return yield* refreshLocks.withLock(
      cloudProjectId,
      Effect.gen(function* () {
        const managedRoot = yield* ensureScratchDirectory(cloudProjectId).pipe(
          Effect.orElseSucceed(() => scratchDirectoryFor(cloudProjectId)),
        );
        const cached = yield* store.getByCloudId(cloudProjectId);
        // Online staleness requires non-null skills_json; offline fallback preserves legacy instructions/pointers.
        const freshCachedDetail = Option.flatMap(cached, (record) =>
          Option.fromNullishOr(CloudProjectStore.recordToDetail(record)),
        );
        const offlineCachedDetail = Option.flatMap(cached, (record) =>
          Option.fromNullishOr(
            CloudProjectStore.recordToDetail(record, { allowLegacyNullSkills: true }),
          ),
        );

        const signedIn = yield* auth.holdsToken;
        if (!signedIn) {
          return Option.map(offlineCachedDetail, toRunContext);
        }

        const refreshResult = yield* Effect.gen(function* () {
          const summaries = yield* client.listProjects.pipe(
            Effect.timeout(RUN_CONTEXT_STALENESS_TIMEOUT),
          );
          const remoteSummary = summaries.find((item) => item.id === cloudProjectId);
          if (remoteSummary === undefined) {
            return { kind: "removed" as const };
          }
          if (
            Option.isSome(freshCachedDetail) &&
            freshCachedDetail.value.updatedAt === remoteSummary.updatedAt
          ) {
            return { kind: "ready" as const, detail: freshCachedDetail.value };
          }
          const wire = yield* client
            .getProject(cloudProjectId)
            .pipe(Effect.timeout(RUN_CONTEXT_STALENESS_TIMEOUT));
          const existingLocalId = Option.isSome(cached)
            ? cached.value.localProjectId
            : localProjectId;
          const updated = yield* store.upsertDetail({
            detail: wire,
            localProjectId: existingLocalId,
            workspaceRoot: managedRoot,
          });
          const detail = CloudProjectStore.recordToDetail(updated, {
            allowLegacyNullSkills: true,
          }) ?? {
            ...wire,
            localProjectId: existingLocalId,
          };
          return { kind: "ready" as const, detail };
        }).pipe(
          Effect.catchCause((cause) =>
            Effect.logWarning("Could not refresh Atlas context before run; using cached detail", {
              cloudProjectId,
              cause,
            }).pipe(
              Effect.as(
                Option.isSome(offlineCachedDetail)
                  ? { kind: "ready" as const, detail: offlineCachedDetail.value }
                  : { kind: "unavailable" as const },
              ),
            ),
          ),
        );

        if (refreshResult.kind === "removed") {
          yield* syncSkillsUnlocked({
            cloudProjectId,
            workspaceRoot: managedRoot,
            skills: [],
          }).pipe(Effect.ignore);
          return Option.none();
        }
        if (refreshResult.kind === "unavailable") {
          return Option.none();
        }

        yield* syncSkillsUnlocked({
          cloudProjectId,
          workspaceRoot: managedRoot,
          skills: refreshResult.detail.skills,
        }).pipe(
          Effect.catchCause((cause) =>
            Effect.logWarning("Could not materialize Cloud Project skills before run", {
              cloudProjectId,
              cause,
            }),
          ),
        );

        return Option.some(toRunContext(refreshResult.detail));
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
    materializeSkill,
    syncSkills,
    clearSkills,
    resolveRunContext,
    atlasMcpServerForProject,
  });
});

export const layer = Layer.effect(CloudProjectRuntime, make);
