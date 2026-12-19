import * as Effect from "effect/Effect";
import legacyCommandReceiptsIndex from "./162_LegacyCommandReceiptsIndex.ts";
import activeThreadGroupIndex from "./150_ActiveThreadGroupIndex.ts";
import * as SqlClient from "effect/sql/SqlClient";

export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  // Fork databases that recorded retries at 162 skipped the upstream index.
  yield* legacyCommandReceiptsIndex;
  // Fork databases recorded the retry column at 150 and skipped upstream's group index.
  const groupIndex = yield* sql`
    SELECT 1 FROM sqlite_master WHERE type = 'index' AND name = 'orchestration_v2_projection_threads_active_group_idx'
  `;
  if (groupIndex.length === 0) yield* activeThreadGroupIndex;
  const column =
    yield* sql`SELECT 1 FROM pragma_table_info('scheduled_tasks') WHERE name = 'awaited_retry'`;
  if (column.length > 0) return;
  yield* sql`ALTER TABLE scheduled_tasks ADD COLUMN awaited_retry INTEGER NOT NULL DEFAULT 0`;
  yield* sql`CREATE INDEX scheduled_task_awaited_retries ON scheduled_tasks(thread_id, task_id)
    WHERE awaited_retry = 1 AND enabled = 1 AND next_run_at IS NOT NULL`;
  yield* sql`CREATE INDEX thread_awaited_retries ON orchestration_v2_projection_threads(thread_id)
    WHERE CASE WHEN json_valid(payload_json) THEN json_type(payload_json, '$.awaitedRetries[0]') END IS NOT NULL`;
});
