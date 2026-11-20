import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

// Null means unpinned and not archived.
export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  // A pre-release of this change added the columns under migration 70 (see
  // reconcileV2PreviewMigration); keep them and the pins and archives they hold.
  const columns = yield* sql<{ readonly name: string }>`
    PRAGMA table_info(projection_projects)
  `;
  const existing = new Set(columns.map((column) => column.name));
  if (!existing.has("pinned_at")) {
    yield* sql`ALTER TABLE projection_projects ADD COLUMN pinned_at TEXT`;
  }
  if (!existing.has("archived_at")) {
    yield* sql`ALTER TABLE projection_projects ADD COLUMN archived_at TEXT`;
  }
});
