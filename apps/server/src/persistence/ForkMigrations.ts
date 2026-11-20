import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

import RepairThreadGroups from "./ForkMigrations/RepairThreadGroups.ts";

/**
 * Migrations this fork carries and upstream does not. Upstream's ledger compares ids only, so any
 * id the fork took there would mask upstream's own migration at that id after a sync (see
 * docs/internals/legacy-orchestration-migration.md). These are keyed by name in a ledger of their
 * own, `fork_migrations`, and run once each after every upstream migration.
 */
const forkMigrationEntries = [["RepairThreadGroups", RepairThreadGroups]] as const;

const recordedNames = Effect.fn("ForkMigrations.recordedNames")(function* () {
  const sql = yield* SqlClient.SqlClient;
  const ledger = yield* sql`
    SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'fork_migrations'
  `;
  if (ledger.length === 0) return new Set<string>();
  const rows = yield* sql<{ readonly name: string }>`SELECT name FROM fork_migrations`;
  return new Set(rows.map((row) => row.name));
});

export const hasPendingForkMigrations = Effect.fn("ForkMigrations.hasPending")(function* () {
  const recorded = yield* recordedNames();
  return forkMigrationEntries.some(([name]) => !recorded.has(name));
});

/** Runs the fork migrations this database has not recorded, each in its own transaction. */
export const runForkMigrations = Effect.fn("ForkMigrations.run")(function* () {
  const sql = yield* SqlClient.SqlClient;
  const recorded = yield* recordedNames();
  const pending = forkMigrationEntries.filter(([name]) => !recorded.has(name));
  if (pending.length === 0) return [];
  yield* sql`
    CREATE TABLE IF NOT EXISTS fork_migrations (
      name TEXT PRIMARY KEY,
      applied_at TEXT NOT NULL
    )
  `;
  for (const [name, migration] of pending) {
    yield* sql.withTransaction(
      Effect.gen(function* () {
        yield* migration;
        const appliedAt = DateTime.formatIso(yield* DateTime.now);
        yield* sql`INSERT INTO fork_migrations (name, applied_at) VALUES (${name}, ${appliedAt})`;
      }),
    );
  }
  return pending.map(([name]) => name);
});
