import { ProjectId } from "@t3tools/contracts/baseSchemas";
import {
  CloudProjectDetail,
  CloudProjectMember,
  CloudProjectMemberRole,
  CloudProjectPointer,
  type CloudProjectSummary,
  type CloudProjectsConfig,
  type CloudProjectsConfigureInput,
  DEFAULT_ATLAS_MCP_URL,
} from "@t3tools/contracts/cloudProjects";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";

const PointersJson = Schema.fromJsonString(Schema.Array(CloudProjectPointer));
const MembersJson = Schema.fromJsonString(Schema.Array(CloudProjectMember));
const encodePointers = Schema.encodeSync(PointersJson);
const decodePointers = Schema.decodeUnknownOption(PointersJson);
const encodeMembers = Schema.encodeSync(MembersJson);
const decodeMembers = Schema.decodeUnknownOption(MembersJson);
const isRole = Schema.is(CloudProjectMemberRole);

export interface StoredCloudProjectRecord {
  readonly cloudProjectId: string;
  readonly localProjectId: ProjectId | null;
  readonly workspaceRoot: string | null;
  readonly name: string;
  readonly description: string;
  readonly instructions: string | null;
  readonly role: CloudProjectMemberRole;
  readonly createdBy: string | null;
  readonly pointerCount: number;
  readonly memberCount: number;
  readonly pointers: ReadonlyArray<CloudProjectPointer> | null;
  readonly members: ReadonlyArray<CloudProjectMember> | null;
  readonly atlasCreatedAt: number;
  readonly atlasUpdatedAt: number;
  readonly detailSyncedAt: number | null;
  readonly summarySyncedAt: number;
}

interface ConfigRow {
  readonly mcp_url: string;
  readonly client_id: string | null;
  readonly redirect_uri: string | null;
  readonly issuer: string | null;
  readonly token_endpoint: string | null;
}

interface CacheRow {
  readonly cloud_project_id: string;
  readonly local_project_id: string | null;
  readonly workspace_root: string | null;
  readonly name: string;
  readonly description: string;
  readonly instructions: string | null;
  readonly role: string;
  readonly created_by: string | null;
  readonly pointer_count: number;
  readonly member_count: number;
  readonly pointers_json: string | null;
  readonly members_json: string | null;
  readonly atlas_created_at: number;
  readonly atlas_updated_at: number;
  readonly detail_synced_at: number | null;
  readonly summary_synced_at: number;
}

const trimOrNull = (value: string | null | undefined): string | null => {
  if (value === undefined || value === null) return null;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : null;
};

function rowToRecord(row: CacheRow): StoredCloudProjectRecord {
  const pointers =
    row.pointers_json === null
      ? null
      : Option.getOrElse(decodePointers(row.pointers_json), () => null);
  const members =
    row.members_json === null
      ? null
      : Option.getOrElse(decodeMembers(row.members_json), () => null);
  return {
    cloudProjectId: row.cloud_project_id,
    localProjectId: row.local_project_id === null ? null : ProjectId.make(row.local_project_id),
    workspaceRoot: row.workspace_root,
    name: row.name,
    description: row.description,
    instructions: row.instructions,
    role: isRole(row.role) ? row.role : "member",
    createdBy: row.created_by,
    pointerCount: row.pointer_count,
    memberCount: row.member_count,
    pointers,
    members,
    atlasCreatedAt: row.atlas_created_at,
    atlasUpdatedAt: row.atlas_updated_at,
    detailSyncedAt: row.detail_synced_at,
    summarySyncedAt: row.summary_synced_at,
  };
}

export function recordToSummary(record: StoredCloudProjectRecord): CloudProjectSummary {
  return {
    id: record.cloudProjectId,
    name: record.name,
    description: record.description,
    role: record.role,
    pointerCount: record.pointerCount,
    memberCount: record.memberCount,
    createdAt: record.atlasCreatedAt,
    updatedAt: record.atlasUpdatedAt,
    localProjectId: record.localProjectId,
  };
}

export function recordToDetail(record: StoredCloudProjectRecord): CloudProjectDetail | null {
  if (
    record.instructions === null ||
    record.pointers === null ||
    record.members === null ||
    record.detailSyncedAt === null
  ) {
    return null;
  }
  return CloudProjectDetail.make({
    id: record.cloudProjectId,
    name: record.name,
    description: record.description,
    instructions: record.instructions,
    role: record.role,
    createdBy: record.createdBy ?? "",
    createdAt: record.atlasCreatedAt,
    updatedAt: record.atlasUpdatedAt,
    pointers: record.pointers,
    members: record.members,
    localProjectId: record.localProjectId,
  });
}

export class CloudProjectStore extends Context.Service<
  CloudProjectStore,
  {
    readonly getConfig: Effect.Effect<CloudProjectsConfig>;
    readonly saveConfig: (patch: CloudProjectsConfigureInput) => Effect.Effect<CloudProjectsConfig>;
    readonly list: Effect.Effect<ReadonlyArray<StoredCloudProjectRecord>>;
    readonly getByCloudId: (
      cloudProjectId: string,
    ) => Effect.Effect<Option.Option<StoredCloudProjectRecord>>;
    readonly getByLocalProjectId: (
      localProjectId: ProjectId,
    ) => Effect.Effect<Option.Option<StoredCloudProjectRecord>>;
    /** Fast synchronous lookup for hot shell/projection paths. */
    readonly cloudProjectIdForLocal: (localProjectId: ProjectId) => string | undefined;
    /** Pre-registers the local mirror link before ProjectService emits creation events. */
    readonly indexLocalProject: (cloudProjectId: string, localProjectId: ProjectId | null) => void;
    readonly upsertSummary: (input: {
      readonly summary: Omit<CloudProjectSummary, "localProjectId">;
      readonly localProjectId: ProjectId | null;
      readonly workspaceRoot: string | null;
    }) => Effect.Effect<StoredCloudProjectRecord>;
    readonly upsertDetail: (input: {
      readonly detail: Omit<CloudProjectDetail, "localProjectId">;
      readonly localProjectId: ProjectId | null;
      readonly workspaceRoot: string | null;
    }) => Effect.Effect<StoredCloudProjectRecord>;
    readonly remove: (cloudProjectId: string) => Effect.Effect<void>;
    readonly pruneMissing: (
      activeCloudProjectIds: ReadonlySet<string>,
    ) => Effect.Effect<ReadonlyArray<StoredCloudProjectRecord>>;
  }
>()("t3/cloudProjects/CloudProjectStore") {}

const make = Effect.fn("CloudProjectStore.make")(function* (filename: string) {
  const env = yield* HostProcess.Environment;
  const context = yield* Layer.build(NodeSqliteClient.layer({ filename }));
  const sql = Context.get(context, SqlClient.SqlClient);

  yield* sql`
    CREATE TABLE IF NOT EXISTS cloud_project_config (
      id INTEGER PRIMARY KEY CHECK (id = 1),
      mcp_url TEXT NOT NULL,
      client_id TEXT,
      redirect_uri TEXT,
      issuer TEXT,
      token_endpoint TEXT,
      updated_at INTEGER NOT NULL
    )
  `;
  yield* sql`
    CREATE TABLE IF NOT EXISTS cloud_projects_cache (
      cloud_project_id TEXT PRIMARY KEY,
      local_project_id TEXT UNIQUE,
      workspace_root TEXT,
      name TEXT NOT NULL,
      description TEXT NOT NULL,
      instructions TEXT,
      role TEXT NOT NULL,
      created_by TEXT,
      pointer_count INTEGER NOT NULL DEFAULT 0,
      member_count INTEGER NOT NULL DEFAULT 0,
      pointers_json TEXT,
      members_json TEXT,
      atlas_created_at INTEGER NOT NULL,
      atlas_updated_at INTEGER NOT NULL,
      detail_synced_at INTEGER,
      summary_synced_at INTEGER NOT NULL
    ) WITHOUT ROWID
  `;

  const envMcpUrl = trimOrNull(env.B4_ATLAS_MCP_URL);
  const envClientId = trimOrNull(env.B4_ATLAS_CLIENT_ID);
  const envRedirectUri = trimOrNull(env.B4_ATLAS_REDIRECT_URI);
  const envIssuer = trimOrNull(env.B4_ATLAS_ISSUER);
  const envTokenEndpoint = trimOrNull(env.B4_ATLAS_TOKEN_ENDPOINT);

  const localToCloud = new Map<ProjectId, string>();
  const initialLinks = yield* sql<{ cloud_project_id: string; local_project_id: string }>`
    SELECT cloud_project_id, local_project_id
    FROM cloud_projects_cache
    WHERE local_project_id IS NOT NULL
  `;
  for (const row of initialLinks) {
    localToCloud.set(ProjectId.make(row.local_project_id), row.cloud_project_id);
  }

  const indexLink = (cloudProjectId: string, localProjectId: ProjectId | null) => {
    for (const [localId, cloudId] of localToCloud) {
      if (cloudId === cloudProjectId && localId !== localProjectId) {
        localToCloud.delete(localId);
      }
    }
    if (localProjectId !== null) {
      localToCloud.set(localProjectId, cloudProjectId);
    }
  };

  const getConfig: CloudProjectStore["Service"]["getConfig"] = Effect.gen(function* () {
    const rows = yield* sql<ConfigRow>`
      SELECT mcp_url, client_id, redirect_uri, issuer, token_endpoint
      FROM cloud_project_config
      WHERE id = 1
    `;
    const row = rows[0];
    const mcpUrl = trimOrNull(row?.mcp_url) ?? envMcpUrl ?? DEFAULT_ATLAS_MCP_URL;
    const clientId = trimOrNull(row?.client_id) ?? envClientId;
    const redirectUri = trimOrNull(row?.redirect_uri) ?? envRedirectUri;
    const issuer = trimOrNull(row?.issuer) ?? envIssuer;
    const tokenEndpoint = trimOrNull(row?.token_endpoint) ?? envTokenEndpoint;
    const configuredFromEnv =
      row === undefined &&
      (envMcpUrl !== null ||
        envClientId !== null ||
        envRedirectUri !== null ||
        envIssuer !== null ||
        envTokenEndpoint !== null);
    return {
      mcpUrl,
      clientId,
      redirectUri,
      issuer,
      tokenEndpoint,
      configuredFromEnv,
    };
  }).pipe(Effect.withSpan("CloudProjectStore.getConfig"), Effect.orDie);

  const saveConfig: CloudProjectStore["Service"]["saveConfig"] = Effect.fn(
    "CloudProjectStore.saveConfig",
  )(function* (patch) {
    const current = yield* getConfig;
    const nextMcpUrl =
      patch.mcpUrl !== undefined
        ? (trimOrNull(patch.mcpUrl) ?? DEFAULT_ATLAS_MCP_URL)
        : current.mcpUrl;
    const nextClientId =
      patch.clientId !== undefined ? trimOrNull(patch.clientId) : current.clientId;
    const nextRedirectUri =
      patch.redirectUri !== undefined ? trimOrNull(patch.redirectUri) : current.redirectUri;
    const nextIssuer = patch.issuer !== undefined ? trimOrNull(patch.issuer) : current.issuer;
    const nextTokenEndpoint =
      patch.tokenEndpoint !== undefined ? trimOrNull(patch.tokenEndpoint) : current.tokenEndpoint;
    const now = yield* Clock.currentTimeMillis;
    yield* sql`
      INSERT INTO cloud_project_config (
        id, mcp_url, client_id, redirect_uri, issuer, token_endpoint, updated_at
      )
      VALUES (1, ${nextMcpUrl}, ${nextClientId}, ${nextRedirectUri}, ${nextIssuer}, ${nextTokenEndpoint}, ${now})
      ON CONFLICT (id) DO UPDATE SET
        mcp_url = excluded.mcp_url,
        client_id = excluded.client_id,
        redirect_uri = excluded.redirect_uri,
        issuer = excluded.issuer,
        token_endpoint = excluded.token_endpoint,
        updated_at = excluded.updated_at
    `.pipe(Effect.orDie);
    return {
      mcpUrl: nextMcpUrl,
      clientId: nextClientId,
      redirectUri: nextRedirectUri,
      issuer: nextIssuer,
      tokenEndpoint: nextTokenEndpoint,
      configuredFromEnv: false,
    };
  });

  const list: CloudProjectStore["Service"]["list"] = Effect.gen(function* () {
    const rows = yield* sql<CacheRow>`
      SELECT *
      FROM cloud_projects_cache
      ORDER BY atlas_updated_at DESC, cloud_project_id ASC
    `;
    return rows.map(rowToRecord);
  }).pipe(Effect.withSpan("CloudProjectStore.list"), Effect.orDie);

  const getByCloudId: CloudProjectStore["Service"]["getByCloudId"] = Effect.fn(
    "CloudProjectStore.getByCloudId",
  )(function* (cloudProjectId) {
    const rows = yield* sql<CacheRow>`
      SELECT *
      FROM cloud_projects_cache
      WHERE cloud_project_id = ${cloudProjectId}
    `.pipe(Effect.orDie);
    return Option.fromUndefinedOr(rows[0]).pipe(Option.map(rowToRecord));
  });

  const getByLocalProjectId: CloudProjectStore["Service"]["getByLocalProjectId"] = Effect.fn(
    "CloudProjectStore.getByLocalProjectId",
  )(function* (localProjectId) {
    const rows = yield* sql<CacheRow>`
      SELECT *
      FROM cloud_projects_cache
      WHERE local_project_id = ${localProjectId}
    `.pipe(Effect.orDie);
    return Option.fromUndefinedOr(rows[0]).pipe(Option.map(rowToRecord));
  });

  const upsertSummary: CloudProjectStore["Service"]["upsertSummary"] = Effect.fn(
    "CloudProjectStore.upsertSummary",
  )(function* ({ summary, localProjectId, workspaceRoot }) {
    const now = yield* Clock.currentTimeMillis;
    const existing = yield* getByCloudId(summary.id);
    const keepDetail =
      Option.isSome(existing) && existing.value.atlasUpdatedAt === summary.updatedAt;
    const instructions = keepDetail ? existing.value.instructions : null;
    const createdBy = Option.isSome(existing) ? existing.value.createdBy : null;
    const pointersJson =
      keepDetail && existing.value.pointers !== null
        ? encodePointers(existing.value.pointers)
        : null;
    const membersJson =
      keepDetail && existing.value.members !== null ? encodeMembers(existing.value.members) : null;
    const detailSyncedAt = keepDetail ? existing.value.detailSyncedAt : null;

    yield* sql`
      INSERT INTO cloud_projects_cache (
        cloud_project_id,
        local_project_id,
        workspace_root,
        name,
        description,
        instructions,
        role,
        created_by,
        pointer_count,
        member_count,
        pointers_json,
        members_json,
        atlas_created_at,
        atlas_updated_at,
        detail_synced_at,
        summary_synced_at
      )
      VALUES (
        ${summary.id},
        ${localProjectId},
        ${workspaceRoot},
        ${summary.name},
        ${summary.description},
        ${instructions},
        ${summary.role},
        ${createdBy},
        ${summary.pointerCount},
        ${summary.memberCount},
        ${pointersJson},
        ${membersJson},
        ${summary.createdAt},
        ${summary.updatedAt},
        ${detailSyncedAt},
        ${now}
      )
      ON CONFLICT (cloud_project_id) DO UPDATE SET
        local_project_id = excluded.local_project_id,
        workspace_root = excluded.workspace_root,
        name = excluded.name,
        description = excluded.description,
        instructions = excluded.instructions,
        role = excluded.role,
        created_by = excluded.created_by,
        pointer_count = excluded.pointer_count,
        member_count = excluded.member_count,
        pointers_json = excluded.pointers_json,
        members_json = excluded.members_json,
        atlas_created_at = excluded.atlas_created_at,
        atlas_updated_at = excluded.atlas_updated_at,
        detail_synced_at = excluded.detail_synced_at,
        summary_synced_at = excluded.summary_synced_at
    `.pipe(Effect.orDie);
    indexLink(summary.id, localProjectId);
    const saved = yield* getByCloudId(summary.id);
    if (Option.isNone(saved)) {
      return yield* Effect.die(new Error(`Missing upserted cloud project ${summary.id}`));
    }
    return saved.value;
  });

  const upsertDetail: CloudProjectStore["Service"]["upsertDetail"] = Effect.fn(
    "CloudProjectStore.upsertDetail",
  )(function* ({ detail, localProjectId, workspaceRoot }) {
    const now = yield* Clock.currentTimeMillis;
    const pointersJson = encodePointers(detail.pointers);
    const membersJson = encodeMembers(detail.members);
    yield* sql`
      INSERT INTO cloud_projects_cache (
        cloud_project_id,
        local_project_id,
        workspace_root,
        name,
        description,
        instructions,
        role,
        created_by,
        pointer_count,
        member_count,
        pointers_json,
        members_json,
        atlas_created_at,
        atlas_updated_at,
        detail_synced_at,
        summary_synced_at
      )
      VALUES (
        ${detail.id},
        ${localProjectId},
        ${workspaceRoot},
        ${detail.name},
        ${detail.description},
        ${detail.instructions},
        ${detail.role},
        ${detail.createdBy},
        ${detail.pointers.length},
        ${detail.members.length},
        ${pointersJson},
        ${membersJson},
        ${detail.createdAt},
        ${detail.updatedAt},
        ${now},
        ${now}
      )
      ON CONFLICT (cloud_project_id) DO UPDATE SET
        local_project_id = excluded.local_project_id,
        workspace_root = excluded.workspace_root,
        name = excluded.name,
        description = excluded.description,
        instructions = excluded.instructions,
        role = excluded.role,
        created_by = excluded.created_by,
        pointer_count = excluded.pointer_count,
        member_count = excluded.member_count,
        pointers_json = excluded.pointers_json,
        members_json = excluded.members_json,
        atlas_created_at = excluded.atlas_created_at,
        atlas_updated_at = excluded.atlas_updated_at,
        detail_synced_at = excluded.detail_synced_at,
        summary_synced_at = excluded.summary_synced_at
    `.pipe(Effect.orDie);
    indexLink(detail.id, localProjectId);
    const saved = yield* getByCloudId(detail.id);
    if (Option.isNone(saved)) {
      return yield* Effect.die(new Error(`Missing upserted cloud project ${detail.id}`));
    }
    return saved.value;
  });

  const remove: CloudProjectStore["Service"]["remove"] = Effect.fn("CloudProjectStore.remove")(
    function* (cloudProjectId) {
      yield* sql`
        DELETE FROM cloud_projects_cache
        WHERE cloud_project_id = ${cloudProjectId}
      `.pipe(Effect.orDie);
      indexLink(cloudProjectId, null);
    },
  );

  const pruneMissing: CloudProjectStore["Service"]["pruneMissing"] = Effect.fn(
    "CloudProjectStore.pruneMissing",
  )(function* (activeCloudProjectIds) {
    const all = yield* list;
    const removed: Array<StoredCloudProjectRecord> = [];
    for (const record of all) {
      if (activeCloudProjectIds.has(record.cloudProjectId)) continue;
      yield* remove(record.cloudProjectId);
      removed.push(record);
    }
    return removed;
  });

  return CloudProjectStore.of({
    getConfig,
    saveConfig,
    list,
    getByCloudId,
    getByLocalProjectId,
    cloudProjectIdForLocal: (localProjectId) => localToCloud.get(localProjectId),
    indexLocalProject: indexLink,
    upsertSummary,
    upsertDetail,
    remove,
    pruneMissing,
  });
});

export const layer = (filename: string) => Layer.effect(CloudProjectStore, make(filename));
