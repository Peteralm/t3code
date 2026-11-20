import * as Effect from "effect/Effect";
import * as Migrator from "effect/sql/Migrator";
import * as SqlClient from "effect/sql/SqlClient";

import PullRequestFilesViewed from "./Migrations/053_PullRequestFilesViewed.ts";
import AutoSettleDisabledAt from "./Migrations/054_ProjectionThreadsAutoSettleDisabledAt.ts";

type MigrationRow = { readonly id: number; readonly name: string };

// Previews used V2 ids 53/54; preserve their schema and import progress while reserving main's ids.
function v2PreviewId(history: ReadonlyArray<MigrationRow>): number | "invalid" | undefined {
  const later = history.filter((row) => row.id >= 53);
  const legacy = later.find(
    (row) => row.name === "OrchestrationV2" && (row.id === 53 || row.id === 54),
  );
  if (!legacy) return undefined;
  const valid = later.every(
    (row) =>
      row === legacy ||
      (legacy.id === 54 &&
        ((row.id === 53 && row.name === "PullRequestFilesViewed") ||
          (row.id === 55 && row.name === "RemoveRedundantProjectionIndexes"))),
  );
  return valid ? legacy.id : "invalid";
}

// A pre-release of project pins and archives recorded its columns as migration 70; main ships
// them as 76_ProjectionProjectsPinArchive and gives 70 to PeerLinks. Forgetting the row lets
// main's 70 onward run, and 76 keeps the pin and archive columns it finds, with their data.
const PROJECT_PINS_PRE_RELEASE: MigrationRow = { id: 70, name: "ProjectionProjectsOrganization" };

function projectPinsPreRelease(history: ReadonlyArray<MigrationRow>): boolean | "invalid" {
  const isPreRelease = (row: MigrationRow) =>
    row.id === PROJECT_PINS_PRE_RELEASE.id && row.name === PROJECT_PINS_PRE_RELEASE.name;
  if (!history.some(isPreRelease)) return false;
  // That build ended at 70; anything recorded after it is a history this cannot vouch for.
  return history.every((row) => row.id <= PROJECT_PINS_PRE_RELEASE.id) ? true : "invalid";
}

/** The history as startup's preview reconciliation leaves it, or null when startup rejects it. */
export function reconciledV2PreviewHistory(
  history: ReadonlyArray<MigrationRow>,
): ReadonlyArray<MigrationRow> | null {
  const projectPins = projectPinsPreRelease(history);
  if (projectPins === "invalid") return null;
  const current = projectPins
    ? history.filter((row) => row.id !== PROJECT_PINS_PRE_RELEASE.id)
    : history;
  const previewId = v2PreviewId(current);
  if (previewId === undefined) return current;
  if (previewId === "invalid") return null;
  return [
    ...current.filter((row) => row.id < 53),
    { id: 53, name: "PullRequestFilesViewed" },
    { id: 54, name: "ProjectionThreadsAutoSettleDisabledAt" },
    { id: 55, name: "OrchestrationV2" },
    ...(current.some((row) => row.id === 55)
      ? [{ id: 56, name: "RemoveRedundantProjectionIndexes" }]
      : []),
  ];
}

export const reconcileV2PreviewMigration = Effect.fn("reconcileV2PreviewMigration")(function* () {
  const sql = yield* SqlClient.SqlClient;
  return yield* sql.withTransaction(
    Effect.gen(function* () {
      const tables = yield* sql`
        SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'effect_sql_migrations'
      `;
      if (tables.length === 0) return [];
      const recorded = yield* sql<{ readonly migration_id: number; readonly name: string }>`
        SELECT migration_id, name FROM effect_sql_migrations WHERE migration_id >= 53
      `;
      const history = recorded.map((row) => ({ id: row.migration_id, name: row.name }));
      const projectPins = projectPinsPreRelease(history);
      if (projectPins === "invalid") {
        return yield* new Migrator.MigrationError({
          kind: "BadState",
          message: "Cannot upgrade the project pins pre-release with unexpected later migrations.",
        });
      }
      if (projectPins) {
        // Main has no pin order for projects; pins and archives stay in their columns.
        const columns = yield* sql<{
          readonly name: string;
        }>`PRAGMA table_info(projection_projects)`;
        if (columns.some((column) => column.name === "pin_order_key")) {
          yield* sql`ALTER TABLE projection_projects DROP COLUMN pin_order_key`;
        }
        yield* sql`
          DELETE FROM effect_sql_migrations
          WHERE migration_id = ${PROJECT_PINS_PRE_RELEASE.id}
            AND name = ${PROJECT_PINS_PRE_RELEASE.name}
        `;
      }

      const previewId = v2PreviewId(
        projectPins ? history.filter((row) => row.id !== PROJECT_PINS_PRE_RELEASE.id) : history,
      );
      if (previewId === undefined) return [];
      if (previewId === "invalid") {
        return yield* new Migrator.MigrationError({
          kind: "BadState",
          message: "Cannot upgrade V2 preview with unexpected later migrations.",
        });
      }
      const executed: Array<readonly [number, string]> = [];
      if (previewId === 53) {
        yield* PullRequestFilesViewed;
        executed.push([53, "PullRequestFilesViewed"]);
      }
      yield* AutoSettleDisabledAt;
      executed.push([54, "ProjectionThreadsAutoSettleDisabledAt"]);
      // Move the later entry first to avoid a primary-key collision.
      yield* sql`UPDATE effect_sql_migrations SET migration_id = 56 WHERE migration_id = 55 AND name = 'RemoveRedundantProjectionIndexes'`;
      yield* sql`UPDATE effect_sql_migrations SET migration_id = 55 WHERE migration_id = ${previewId} AND name = 'OrchestrationV2'`;
      if (previewId === 53) {
        yield* sql`INSERT INTO effect_sql_migrations (migration_id, name) VALUES (53, 'PullRequestFilesViewed')`;
      }
      yield* sql`INSERT INTO effect_sql_migrations (migration_id, name) VALUES (54, 'ProjectionThreadsAutoSettleDisabledAt')`;
      return executed;
    }),
  );
});
