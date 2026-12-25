// oxlint-disable effecttsgo/node-builtin-import -- Tests SQLite corruption and backup restore against real files.
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeSqlite from "node:sqlite";

import * as NodeServices from "@effect/platform-node/NodeServices";
import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";

import { backUpDatabase, restoreDamagedDatabase } from "./BoatDatabaseGuard.ts";

const makeDatabase = () => {
  const directory = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "b4-db-guard-"));
  const dbPath = NodePath.join(directory, "statev2.sqlite");
  const database = new NodeSqlite.DatabaseSync(dbPath);
  database.exec("PRAGMA journal_mode = WAL");
  database.exec("CREATE TABLE events (id INTEGER PRIMARY KEY, body TEXT)");
  database.exec("CREATE INDEX events_body ON events (body)");
  const insert = database.prepare("INSERT INTO events (body) VALUES (?)");
  for (let index = 0; index < 2000; index++) insert.run(`event ${index} ${"x".repeat(200)}`);
  database.close();
  return { directory, dbPath };
};

const countEvents = (dbPath: string) => {
  const database = new NodeSqlite.DatabaseSync(dbPath, { readOnly: true });
  try {
    return database.prepare("SELECT COUNT(*) AS count FROM events").get()?.count;
  } finally {
    database.close();
  }
};

// The 2026-12-10 boatbox damage: the file lost its tail, so btrees point past its end.
const truncateTail = (dbPath: string) => {
  const size = NodeFS.statSync(dbPath).size;
  NodeFS.truncateSync(dbPath, Math.floor(size / 2 / 4096) * 4096);
};

describe("BoatDatabaseGuard", () => {
  it.effect("restores the backup over a database that lost its tail", () =>
    Effect.gen(function* () {
      const { directory, dbPath } = makeDatabase();
      yield* backUpDatabase(dbPath);
      truncateTail(dbPath);

      yield* restoreDamagedDatabase(dbPath);

      expect(countEvents(dbPath)).toBe(2000);
      const damaged = NodeFS.readdirSync(directory).filter((entry) => entry.startsWith("damaged-"));
      expect(damaged).toHaveLength(1);
      expect(NodeFS.readdirSync(NodePath.join(directory, damaged[0]!))).toContain("statev2.sqlite");
    }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect("leaves a healthy database alone", () =>
    Effect.gen(function* () {
      const { directory, dbPath } = makeDatabase();
      yield* backUpDatabase(dbPath);
      const before = NodeFS.statSync(dbPath).mtimeMs;

      yield* restoreDamagedDatabase(dbPath);

      expect(NodeFS.statSync(dbPath).mtimeMs).toBe(before);
      expect(NodeFS.readdirSync(directory).some((entry) => entry.startsWith("damaged-"))).toBe(
        false,
      );
    }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect("leaves a damaged database in place without a backup", () =>
    Effect.gen(function* () {
      const { directory, dbPath } = makeDatabase();
      truncateTail(dbPath);

      yield* restoreDamagedDatabase(dbPath);

      expect(NodeFS.existsSync(dbPath)).toBe(true);
      expect(NodeFS.readdirSync(directory).some((entry) => entry.startsWith("damaged-"))).toBe(
        false,
      );
    }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect("keeps the last good backup when the database is damaged", () =>
    Effect.gen(function* () {
      const { directory, dbPath } = makeDatabase();
      yield* backUpDatabase(dbPath);
      truncateTail(dbPath);

      const result = yield* Effect.exit(backUpDatabase(dbPath));

      expect(result._tag).toBe("Failure");
      const backupPath = NodePath.join(directory, "backup", "statev2.sqlite");
      expect(countEvents(backupPath)).toBe(2000);
      expect(NodeFS.existsSync(`${backupPath}.tmp`)).toBe(false);
    }).pipe(Effect.provide(NodeServices.layer)),
  );
});
