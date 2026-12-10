import * as NodeWorkerThreads from "node:worker_threads";

import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Schedule from "effect/Schedule";
import * as Schema from "effect/Schema";

import * as ServerConfig from "../config.ts";
import { readBoatConfig } from "./BoatConfig.ts";

export class BoatDatabaseGuardError extends Schema.TaggedError<BoatDatabaseGuardError>()(
  "BoatDatabaseGuardError",
  { message: Schema.String, cause: Schema.optional(Schema.Defect()) },
) {}

const BACKUP_EVERY = "30 minutes";

// Posts null for a healthy database, or what is wrong with it. SQLITE_CORRUPT (11) and
// SQLITE_NOTADB (26) count as damage; any other failure is not a reason to restore.
const workerSource = `
const { workerData, parentPort } = require("node:worker_threads");
const { DatabaseSync } = require("node:sqlite");
function problem(path, options = {}) {
  let database;
  try {
    database = new DatabaseSync(path, options);
    const text = database.prepare("PRAGMA integrity_check(5)").all().map((row) => row.integrity_check).join("; ");
    return text === "ok" ? null : text;
  } catch (error) {
    if (typeof error?.errcode === "number" && [11, 26].includes(error.errcode & 0xff)) return String(error.message);
    throw error;
  } finally {
    database?.close();
  }
}
if (workerData.copyPath === undefined) {
  parentPort.postMessage(problem(workerData.dbPath));
} else {
  const source = new DatabaseSync(workerData.dbPath, { readOnly: true });
  try {
    source.prepare("VACUUM INTO ?").run(workerData.copyPath);
  } finally {
    source.close();
  }
  parentPort.postMessage(problem(workerData.copyPath, { readOnly: true }));
}
`;

/** Checks `dbPath`, or with `copyPath` copies it there and checks the copy, off the event loop. */
const runWorker = (workerData: { readonly dbPath: string; readonly copyPath?: string }) =>
  Effect.callback<string | null, BoatDatabaseGuardError>((resume) => {
    const fail = (cause: unknown) =>
      resume(
        Effect.fail(
          new BoatDatabaseGuardError({ message: `Could not check ${workerData.dbPath}`, cause }),
        ),
      );
    const worker = new NodeWorkerThreads.Worker(workerSource, { eval: true, workerData });
    worker.once("message", (problem: unknown) =>
      resume(Effect.succeed(typeof problem === "string" ? problem : null)),
    );
    worker.once("error", fail);
    worker.once("exit", (code) => {
      if (code !== 0) fail(new Error(`Database worker exited with ${code}`));
    });
    return Effect.promise(() => worker.terminate());
  });

const backupPathFor = (path: Path.Path, dbPath: string) =>
  path.join(path.dirname(dbPath), "backup", path.basename(dbPath));

/** Replaces the backup with a checked copy of the database; a damaged copy keeps the old one. */
export const backUpDatabase = Effect.fn("BoatDatabaseGuard.backUp")(function* (dbPath: string) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const backupPath = backupPathFor(path, dbPath);
  const copyPath = `${backupPath}.tmp`;
  yield* fs.makeDirectory(path.dirname(backupPath), { recursive: true });
  yield* fs.remove(copyPath, { force: true });
  const problem = yield* runWorker({ dbPath, copyPath }).pipe(
    Effect.onError(() => fs.remove(copyPath, { force: true }).pipe(Effect.ignore)),
  );
  if (problem !== null) {
    yield* fs.remove(copyPath, { force: true });
    return yield* new BoatDatabaseGuardError({ message: `The backup copy is damaged: ${problem}` });
  }
  // A rename lands whole, so boat's per-minute snapshots never save a half-written backup.
  yield* fs.rename(copyPath, backupPath);
});

/**
 * Moves a damaged database aside into `damaged-<time>/` and puts the backup in its place.
 * Without a backup it leaves the database alone, so the server fails as it did before.
 */
export const restoreDamagedDatabase = Effect.fn("BoatDatabaseGuard.restore")(function* (
  dbPath: string,
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  if (!(yield* fs.exists(dbPath))) return;
  const problem = yield* runWorker({ dbPath });
  if (problem === null) return;
  const backupPath = backupPathFor(path, dbPath);
  if (!(yield* fs.exists(backupPath))) {
    yield* Effect.logError("database is damaged and has no backup", { dbPath, problem });
    return;
  }
  const stamp = DateTime.formatIso(yield* DateTime.now).replace(/[:.]/g, "-");
  const damagedDir = path.join(path.dirname(dbPath), `damaged-${stamp}`);
  yield* fs.makeDirectory(damagedDir, { recursive: true });
  for (const file of [dbPath, `${dbPath}-wal`, `${dbPath}-shm`]) {
    if (yield* fs.exists(file)) yield* fs.rename(file, path.join(damagedDir, path.basename(file)));
  }
  yield* fs.copyFile(backupPath, dbPath);
  yield* Effect.logWarning("database was damaged, restored the last backup", {
    dbPath,
    problem,
    damagedDir,
  });
});

const onBoatSandbox = Effect.gen(function* () {
  const config = yield* readBoatConfig().pipe(Effect.orElseSucceed(() => Option.none()));
  return Option.isSome(config) && config.value.self !== undefined;
});

/**
 * b4-code: on a boat sandbox, run before anything opens the database. A forced stop or a
 * recovered machine restores boat's last per-minute snapshot, which can hold a torn database.
 */
export const restoreDamagedDatabaseOnSandbox = Effect.gen(function* () {
  if (!(yield* onBoatSandbox)) return;
  const { dbPath } = yield* ServerConfig.ServerConfig;
  yield* restoreDamagedDatabase(dbPath).pipe(
    Effect.catchCause((cause) => Effect.logWarning("database check failed", cause)),
  );
});

/** b4-code: on a boat sandbox, backs the database up at start and every half hour. */
export const layer = Layer.effectDiscard(
  Effect.gen(function* () {
    const { dbPath } = yield* ServerConfig.ServerConfig;
    const backUp = Effect.gen(function* () {
      if (yield* onBoatSandbox) yield* backUpDatabase(dbPath);
    }).pipe(
      Effect.catchCause((cause) => Effect.logWarning("database backup failed", cause)),
      Effect.withSpan("BoatDatabaseGuard.tick"),
    );
    yield* backUp.pipe(Effect.repeat(Schedule.spaced(BACKUP_EVERY)), Effect.forkScoped);
  }),
);
