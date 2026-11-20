import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

// Older builds could group a live thread under one that is in another project, missing, deleted,
// itself, or in a loop; the event sink now writes such a row ungrouped, and this applies the same
// rule to the rows already stored. In a loop, the lowest thread id of it leaves its group.
export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const rows = yield* sql<{
    readonly thread_id: string;
    readonly project_id: string;
    readonly grouped_under: string | null;
  }>`
    SELECT thread_id, project_id, json_extract(payload_json, '$.groupedUnderThreadId') AS grouped_under
    FROM orchestration_v2_projection_threads
    WHERE deleted_at IS NULL AND json_valid(payload_json)
  `;
  const projectOf = new Map(rows.map((row) => [row.thread_id, row.project_id]));
  const groupOf = new Map<string, string>();
  for (const row of rows) {
    if (row.grouped_under === null) continue;
    if (
      projectOf.get(row.grouped_under) === row.project_id &&
      row.grouped_under !== row.thread_id
    ) {
      groupOf.set(row.thread_id, row.grouped_under);
    }
  }
  for (const threadId of [...groupOf.keys()].toSorted()) {
    const seen = new Set<string>();
    let current = groupOf.get(threadId);
    while (current !== undefined && current !== threadId && !seen.has(current)) {
      seen.add(current);
      current = groupOf.get(current);
    }
    if (current === threadId) groupOf.delete(threadId);
  }
  const released = rows.filter((row) => row.grouped_under !== null && !groupOf.has(row.thread_id));
  for (const row of released) {
    yield* sql`
      UPDATE orchestration_v2_projection_threads
      SET payload_json = json_set(payload_json, '$.groupedUnderThreadId', json('null'))
      WHERE thread_id = ${row.thread_id}
    `;
  }
  yield* Effect.logInfo("Repaired thread groups").pipe(
    Effect.annotateLogs({
      groupedThreads: rows.filter((row) => row.grouped_under !== null).length,
      releasedThreads: released.length,
    }),
  );
});
