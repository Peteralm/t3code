import { assert, it } from "@effect/vitest";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

import { hasPendingMigrations, migrationManifest, runMigrations } from "./Migrations.ts";

const layer = it.layer(NodeSqliteClient.layer({ filename: ":memory:" }));
const createdAt = "2026-10-05T08:45:02.809Z";
const latestUpstreamId = Math.max(...migrationManifest.map(([id]) => id));

layer("ForkMigrations", (it) => {
  it.effect("keeps fork migrations out of upstream's ledger, so its next id is never masked", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* runMigrations();
      const upstream = yield* sql<{ readonly migration_id: number; readonly name: string }>`
        SELECT migration_id, name FROM effect_sql_migrations ORDER BY migration_id
      `;
      assert.deepStrictEqual(
        upstream.map((row) => [row.migration_id, row.name]),
        migrationManifest.map(([id, name]) => [id, name]),
      );
      assert.notInclude(
        upstream.map((row) => row.name),
        "RepairThreadGroups",
      );
      const fork = yield* sql<{ readonly name: string }>`SELECT name FROM fork_migrations`;
      assert.deepStrictEqual(
        fork.map((row) => row.name),
        ["RepairThreadGroups"],
      );
      assert.isFalse(yield* hasPendingMigrations());
      assert.deepStrictEqual(yield* runMigrations(), []);
    }),
  );
});

layer("ForkMigrations RepairThreadGroups", (it) => {
  it.effect("ungroups threads whose group is in another project, missing, deleted or a loop", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      // Every upstream migration, but not the fork's yet.
      yield* runMigrations({ toMigrationInclusive: latestUpstreamId });
      assert.isTrue(yield* hasPendingMigrations());

      const insertThread = (
        id: string,
        projectId: string,
        groupedUnderThreadId?: string,
        deletedAt: string | null = null,
      ) => {
        const payload = {
          id,
          projectId,
          title: id,
          updatedAt: createdAt,
          deletedAt,
          ...(groupedUnderThreadId === undefined ? {} : { groupedUnderThreadId }),
        };
        return sql`
          INSERT INTO orchestration_v2_projection_threads (
            thread_id, project_id, title, default_provider, runtime_mode, interaction_mode,
            created_at, updated_at, deleted_at, payload_json
          ) VALUES (
            ${id}, ${projectId}, ${id}, 'codex', 'full-access', 'default',
            ${createdAt}, ${createdAt}, ${deletedAt}, ${JSON.stringify(payload)}
          )
        `;
      };

      yield* insertThread("top", "project-a");
      yield* insertThread("chain-middle", "project-a", "top");
      yield* insertThread("chain-end", "project-a", "chain-middle");
      yield* insertThread("elsewhere", "project-b", "top");
      yield* insertThread("orphan", "project-a", "never-existed");
      yield* insertThread("gone", "project-a", undefined, createdAt);
      yield* insertThread("under-gone", "project-a", "gone");
      yield* insertThread("itself", "project-a", "itself");
      yield* insertThread("loop-a", "project-a", "loop-c");
      yield* insertThread("loop-b", "project-a", "loop-a");
      yield* insertThread("loop-c", "project-a", "loop-b");
      yield* insertThread("under-loop", "project-a", "loop-b");

      yield* runMigrations();

      const groups = yield* sql<{
        readonly thread_id: string;
        readonly grouped_under: string | null;
      }>`
        SELECT thread_id, json_extract(payload_json, '$.groupedUnderThreadId') AS grouped_under
        FROM orchestration_v2_projection_threads
        ORDER BY thread_id
      `;
      assert.deepStrictEqual(
        groups.map((row) => [row.thread_id, row.grouped_under]),
        [
          ["chain-end", "chain-middle"],
          ["chain-middle", "top"],
          ["elsewhere", null],
          ["gone", null],
          ["itself", null],
          ["loop-a", null],
          ["loop-b", "loop-a"],
          ["loop-c", "loop-b"],
          ["orphan", null],
          ["top", null],
          ["under-gone", null],
          ["under-loop", "loop-b"],
        ],
      );
      const kept = yield* sql<{ readonly updated_at: string }>`
        SELECT json_extract(payload_json, '$.updatedAt') AS updated_at
        FROM orchestration_v2_projection_threads WHERE thread_id = 'elsewhere'
      `;
      assert.strictEqual(kept[0]?.updated_at, createdAt);

      // It runs once: a bad group written later by hand stays until the event sink rewrites it.
      yield* insertThread("late", "project-b", "top");
      yield* runMigrations();
      const late = yield* sql<{ readonly grouped_under: string | null }>`
        SELECT json_extract(payload_json, '$.groupedUnderThreadId') AS grouped_under
        FROM orchestration_v2_projection_threads WHERE thread_id = 'late'
      `;
      assert.strictEqual(late[0]?.grouped_under, "top");
    }),
  );
});
