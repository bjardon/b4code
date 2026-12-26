import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { HubQueuedAction, HubWorkspaceEntry } from "@t3tools/contracts/hub";
import { ORCHESTRATION_V2_WS_METHODS } from "@t3tools/contracts/orchestrationV2";
import { WS_METHODS } from "@t3tools/contracts/rpc";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";
import type * as SqlError from "effect/sql/SqlError";

/**
 * Saved answers kept per machine; the oldest go first. A key without a colon names one of the
 * few values a machine always has, such as its configuration, and stays.
 */
const MAX_READS_PER_NODE = 1_500;
const MAX_READ_BYTES = 8 * 1024 * 1024;

/**
 * Requests a machine may safely get twice: it knows a command by its id, and saving the same
 * settings again changes nothing. Any other request whose answer was lost is given up instead.
 */
const REPEATABLE_TAGS: ReadonlySet<string> = new Set([
  ORCHESTRATION_V2_WS_METHODS.dispatchCommand,
  ORCHESTRATION_V2_WS_METHODS.launchThread,
  WS_METHODS.serverUpdateSettings,
]);
export const isRepeatable = (action: Pick<StoredAction, "tag">) => REPEATABLE_TAGS.has(action.tag);

const UnknownJson = Schema.fromJsonString(Schema.Unknown);
const encodeJson = Schema.encodeSync(UnknownJson);
const decodeJson = Schema.decodeUnknownOption(UnknownJson);

export interface StoredAction {
  readonly id: string;
  readonly environmentId: EnvironmentId;
  readonly kind: HubQueuedAction["kind"];
  readonly tag: string;
  readonly payload: unknown;
  readonly threadId: string | null;
  readonly projectId: string | null;
  readonly summary: string;
  /** Whether delivering it is worth starting a sandbox for. */
  readonly wakes: boolean;
  readonly status: HubQueuedAction["status"];
  readonly error: string | null;
  readonly createdAt: number;
}

interface QueueRow {
  readonly id: string;
  readonly environment_id: string;
  readonly kind: string;
  readonly tag: string;
  readonly payload_json: string;
  readonly thread_id: string | null;
  readonly project_id: string | null;
  readonly summary: string;
  readonly wakes: number;
  readonly status: string;
  readonly error: string | null;
  readonly created_at: number;
}

/**
 * What the hub remembers, in a database of its own: upstream numbers its migrations, so a fork
 * table there would collide, and this file can be deleted to start over at no loss but the queue.
 */
export class HubStore extends Context.Service<
  HubStore,
  {
    /** False when storage failed. A value too large to keep replaces what was saved with nothing. */
    readonly saveRead: (
      environmentId: EnvironmentId,
      key: string,
      value: unknown,
    ) => Effect.Effect<boolean>;
    readonly read: (
      environmentId: EnvironmentId,
      key: string,
    ) => Effect.Effect<Option.Option<{ readonly value: unknown; readonly savedAt: number }>>;
    readonly savedKeys: (
      environmentId: EnvironmentId,
      prefix: string,
    ) => Effect.Effect<ReadonlyMap<string, number>>;
    readonly forget: (environmentId: EnvironmentId, prefix: string) => Effect.Effect<void>;
    /** `taken` when another action already has this id; the same one again is as good as queued. */
    readonly enqueue: (
      action: StoredAction,
      /** Waiting actions it takes the place of. */
      replaced: ReadonlyArray<string>,
    ) => Effect.Effect<"queued" | "taken", SqlError.SqlError>;
    readonly queue: Effect.Effect<ReadonlyArray<StoredAction>, SqlError.SqlError>;
    /** Marks the machine's oldest queued action as being delivered, so it can no longer be cancelled. */
    readonly claim: (
      environmentId: EnvironmentId,
    ) => Effect.Effect<Option.Option<StoredAction>, SqlError.SqlError>;
    /** Puts back what a delivery that ended early left claimed. Only for whoever delivers next. */
    readonly release: (environmentId: EnvironmentId) => Effect.Effect<void, SqlError.SqlError>;
    /** False when the action is not in `from` anymore, and then nothing changes. */
    readonly move: (
      id: string,
      from: HubQueuedAction["status"],
      to: HubQueuedAction["status"],
      error: string | null,
    ) => Effect.Effect<boolean, SqlError.SqlError>;
    /** Removes an action unless it is being delivered; `force` removes a delivered one. */
    readonly dequeue: (id: string, force: boolean) => Effect.Effect<boolean, SqlError.SqlError>;
    readonly workspace: Effect.Effect<ReadonlyArray<HubWorkspaceEntry>>;
    /** Saves the entries whose value changed and returns those, with their new revisions. */
    readonly putWorkspace: (
      entries: ReadonlyArray<{ readonly key: string; readonly value: unknown }>,
    ) => Effect.Effect<ReadonlyArray<HubWorkspaceEntry>, SqlError.SqlError>;
  }
>()("t3/hub/HubStore") {}

const isKind = Schema.is(Schema.Literals(["message", "launch", "command"]));
const isStatus = Schema.is(Schema.Literals(["queued", "delivering", "failed"]));

const make = Effect.fn("HubStore.make")(function* (filename: string) {
  const context = yield* Layer.build(NodeSqliteClient.layer({ filename }));
  const sql = Context.get(context, SqlClient.SqlClient);

  yield* sql`
    CREATE TABLE IF NOT EXISTS hub_reads (
      environment_id TEXT NOT NULL,
      key TEXT NOT NULL,
      value_json TEXT NOT NULL,
      saved_at INTEGER NOT NULL,
      PRIMARY KEY (environment_id, key)
    ) WITHOUT ROWID
  `;
  yield* sql`
    CREATE TABLE IF NOT EXISTS hub_queue (
      position INTEGER PRIMARY KEY AUTOINCREMENT,
      id TEXT NOT NULL UNIQUE,
      environment_id TEXT NOT NULL,
      kind TEXT NOT NULL,
      tag TEXT NOT NULL,
      payload_json TEXT NOT NULL,
      thread_id TEXT,
      project_id TEXT,
      summary TEXT NOT NULL,
      wakes INTEGER NOT NULL,
      status TEXT NOT NULL,
      error TEXT,
      created_at INTEGER NOT NULL
    )
  `;
  yield* sql`
    CREATE TABLE IF NOT EXISTS hub_workspace (
      key TEXT PRIMARY KEY,
      value_json TEXT NOT NULL,
      revision INTEGER NOT NULL
    ) WITHOUT ROWID
  `;
  // Whoever waited for these lost their connection with the restart, and some may have run.
  yield* sql`DELETE FROM hub_queue WHERE tag NOT IN ${sql.in([...REPEATABLE_TAGS])}`;
  yield* sql`UPDATE hub_queue SET status = 'queued' WHERE status = 'delivering'`;
  /**
   * Payloads that wait only as long as their sender does. A restart ends that wait, so they stay
   * in memory: a scheduled task's holds the secret its webhook is signed with.
   */
  const held = new Map<string, unknown>();

  const logged = <A, E>(effect: Effect.Effect<A, E>, fallback: A) =>
    effect.pipe(
      Effect.catchCause((cause) =>
        Effect.logWarning("Hub storage failed", { cause }).pipe(Effect.as(fallback)),
      ),
    );

  const saveRead: HubStore["Service"]["saveRead"] = (environmentId, key, value) =>
    logged(
      Effect.gen(function* () {
        const json = encodeJson(value);
        if (json.length > MAX_READ_BYTES) {
          yield* sql`
            DELETE FROM hub_reads WHERE environment_id = ${environmentId} AND key = ${key}
          `;
          return true;
        }
        yield* sql`
          INSERT INTO hub_reads (environment_id, key, value_json, saved_at)
          VALUES (${environmentId}, ${key}, ${json}, ${yield* Clock.currentTimeMillis})
          ON CONFLICT (environment_id, key) DO UPDATE SET
            value_json = excluded.value_json, saved_at = excluded.saved_at
        `;
        yield* sql`
          DELETE FROM hub_reads WHERE environment_id = ${environmentId} AND key IN (
            SELECT key FROM hub_reads
            WHERE environment_id = ${environmentId} AND key LIKE '%:%'
            ORDER BY key LIKE 'rpc:%', saved_at DESC LIMIT -1 OFFSET ${MAX_READS_PER_NODE}
          )
        `;
        return true;
      }),
      false,
    );

  const read: HubStore["Service"]["read"] = (environmentId, key) =>
    logged(
      sql<{ value_json: string; saved_at: number }>`
        SELECT value_json, saved_at FROM hub_reads
        WHERE environment_id = ${environmentId} AND key = ${key}
      `.pipe(
        Effect.map((rows) =>
          Option.flatMap(Option.fromNullishOr(rows[0]), (row) =>
            Option.map(decodeJson(row.value_json), (value) => ({ value, savedAt: row.saved_at })),
          ),
        ),
      ),
      Option.none(),
    );

  const savedKeys: HubStore["Service"]["savedKeys"] = (environmentId, prefix) =>
    logged(
      sql<{ key: string; saved_at: number }>`
        SELECT key, saved_at FROM hub_reads
        WHERE environment_id = ${environmentId} AND substr(key, 1, ${prefix.length}) = ${prefix}
      `.pipe(Effect.map((rows) => new Map(rows.map((row) => [row.key, row.saved_at])))),
      new Map<string, number>(),
    );

  const forget: HubStore["Service"]["forget"] = (environmentId, prefix) =>
    logged(
      sql`
        DELETE FROM hub_reads
        WHERE environment_id = ${environmentId} AND substr(key, 1, ${prefix.length}) = ${prefix}
      `.pipe(Effect.asVoid),
      undefined,
    );

  const enqueue: HubStore["Service"]["enqueue"] = Effect.fnUntraced(function* (action, replaced) {
    const repeatable = isRepeatable(action);
    const inserted = yield* sql<{ id: string }>`
      INSERT INTO hub_queue (
        id, environment_id, kind, tag, payload_json, thread_id, project_id, summary, wakes,
        status, error, created_at
      ) VALUES (
        ${action.id}, ${action.environmentId}, ${action.kind}, ${action.tag},
        ${encodeJson(repeatable ? action.payload : null)}, ${action.threadId}, ${action.projectId}, ${action.summary},
        ${action.wakes ? 1 : 0}, ${action.status}, ${action.error}, ${action.createdAt}
      )
      ON CONFLICT (id) DO NOTHING RETURNING id
    `;
    if (inserted.length > 0) {
      for (const id of replaced) yield* dequeue(id, false);
      if (!repeatable) held.set(action.id, action.payload);
      return "queued";
    }
    const existing = (yield* queue).find(({ id }) => id === action.id);
    return existing !== undefined &&
      existing.environmentId === action.environmentId &&
      existing.tag === action.tag &&
      encodeJson(existing.payload) === encodeJson(action.payload)
      ? "queued"
      : "taken";
  }, sql.withTransaction);

  const toAction = (row: QueueRow): ReadonlyArray<StoredAction> => {
    const payload = isRepeatable(row)
      ? decodeJson(row.payload_json)
      : Option.fromUndefinedOr(held.get(row.id));
    if (Option.isNone(payload) || !isKind(row.kind) || !isStatus(row.status)) return [];
    return [
      {
        id: row.id,
        environmentId: EnvironmentId.make(row.environment_id),
        kind: row.kind,
        tag: row.tag,
        payload: payload.value,
        threadId: row.thread_id,
        projectId: row.project_id,
        summary: row.summary,
        wakes: row.wakes === 1,
        status: row.status,
        error: row.error,
        createdAt: row.created_at,
      },
    ];
  };
  const queue: HubStore["Service"]["queue"] =
    sql<QueueRow>`SELECT * FROM hub_queue ORDER BY position`.pipe(
      Effect.map((rows) => rows.flatMap(toAction)),
    );

  const claim: HubStore["Service"]["claim"] = (environmentId) =>
    sql<QueueRow>`
      UPDATE hub_queue SET status = 'delivering', error = NULL WHERE position = (
        SELECT MIN(position) FROM hub_queue
        WHERE environment_id = ${environmentId} AND status = 'queued'
      ) RETURNING *
    `.pipe(Effect.map((rows) => Option.fromNullishOr(rows.flatMap(toAction)[0])));

  const release: HubStore["Service"]["release"] = Effect.fnUntraced(function* (environmentId) {
    const claimed = (yield* queue).filter(
      (action) => action.environmentId === environmentId && action.status === "delivering",
    );
    for (const action of claimed) {
      if (isRepeatable(action)) yield* move(action.id, "delivering", "queued", null);
      else yield* dequeue(action.id, true);
    }
  });

  const move: HubStore["Service"]["move"] = (id, from, to, error) =>
    sql<{ id: string }>`
      UPDATE hub_queue SET status = ${to}, error = ${error}
      WHERE id = ${id} AND status = ${from} RETURNING id
    `.pipe(Effect.map((rows) => rows.length > 0));

  const dequeue: HubStore["Service"]["dequeue"] = (id, force) =>
    (force
      ? sql<{ id: string }>`DELETE FROM hub_queue WHERE id = ${id} RETURNING id`
      : sql<{ id: string }>`
          DELETE FROM hub_queue WHERE id = ${id} AND status <> 'delivering' RETURNING id
        `
    ).pipe(
      Effect.map((rows) => {
        for (const row of rows) held.delete(row.id);
        return rows.length > 0;
      }),
    );

  const workspace: HubStore["Service"]["workspace"] = logged(
    sql<{ key: string; value_json: string; revision: number }>`
      SELECT key, value_json, revision FROM hub_workspace ORDER BY key
    `.pipe(
      Effect.map((rows) =>
        rows.flatMap((row) =>
          Option.match(decodeJson(row.value_json), {
            onNone: () => [],
            onSome: (value) => [{ key: row.key, value, revision: row.revision }],
          }),
        ),
      ),
    ),
    [],
  );

  const putWorkspace: HubStore["Service"]["putWorkspace"] = (entries) =>
    sql.withTransaction(
      Effect.gen(function* () {
        const [last] = yield* sql<{ revision: number }>`
          SELECT COALESCE(MAX(revision), 0) AS revision FROM hub_workspace
        `;
        // Past every revision a device may remember from a database that was lost.
        let revision = Math.max(last?.revision ?? 0, yield* Clock.currentTimeMillis);
        const changed: Array<HubWorkspaceEntry> = [];
        for (const { key, value } of entries) {
          const json = encodeJson(value);
          const rows = yield* sql<{ revision: number }>`
            INSERT INTO hub_workspace (key, value_json, revision)
            VALUES (${key}, ${json}, ${revision + 1})
            ON CONFLICT (key) DO UPDATE SET
              value_json = excluded.value_json, revision = excluded.revision
            WHERE hub_workspace.value_json <> excluded.value_json
            RETURNING revision
          `;
          if (rows.length === 0) continue;
          revision += 1;
          changed.push({ key, value, revision });
        }
        return changed;
      }),
    );

  return HubStore.of({
    saveRead,
    read,
    savedKeys,
    forget,
    enqueue,
    queue,
    claim,
    release,
    move,
    dequeue,
    workspace,
    putWorkspace,
  });
});

export const layer = (filename: string) => Layer.effect(HubStore, make(filename));
