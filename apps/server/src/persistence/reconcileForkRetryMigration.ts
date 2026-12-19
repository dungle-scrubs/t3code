import * as Effect from "effect/Effect";
import * as Migrator from "effect/sql/Migrator";
import * as SqlClient from "effect/sql/SqlClient";

type MigrationRow = { readonly id: number; readonly name: string };

// Fork builds shipped ScheduledTaskAwaitedRetry at 150, then renumbered it to 162 as upstream
// claimed each id for ActiveThreadGroupIndex and LegacyCommandReceiptsIndex. Databases from
// those builds end on the retry row where this build records an upstream migration, so startup
// drops that one ledger row, replays the upstream migration, and 166 repairs the retry schema.
const forkRetryIds: ReadonlySet<number> = new Set([150, 162]);

/**
 * The exact terminal retry ledger row this build reconciles, or undefined when the history is
 * not one of the two known fork shapes: every earlier row must match the manifest in id order
 * with no gaps, and the retry row must be the final one recorded.
 */
export function forkRetryLedgerRow(
  history: ReadonlyArray<MigrationRow>,
  manifest: ReadonlyMap<number, string>,
): MigrationRow | undefined {
  const retry = history.at(-1);
  if (
    retry === undefined ||
    retry.name !== "ScheduledTaskAwaitedRetry" ||
    !forkRetryIds.has(retry.id)
  ) {
    return undefined;
  }
  // Rows for ids 1..retry.id - 1: the exact history those fork builds recorded.
  if (history.length !== retry.id) return undefined;
  const known = history
    .slice(0, -1)
    .every((row, index) => row.id === index + 1 && manifest.get(row.id) === row.name);
  return known ? retry : undefined;
}

/**
 * Remove the exact legacy fork retry ledger row the history check identified, inside one
 * transaction that re-reads the ledger and re-checks it against the expected known history.
 * The pending migrations then replay the upstream migration the fork row displaced.
 */
export const reconcileForkRetryMigration = Effect.fn("reconcileForkRetryMigration")(function* (
  expected: MigrationRow,
  manifest: ReadonlyMap<number, string>,
) {
  const sql = yield* SqlClient.SqlClient;
  return yield* sql.withTransaction(
    Effect.gen(function* () {
      const rows = yield* sql<{ readonly migration_id: number; readonly name: string }>`
          SELECT migration_id, name FROM effect_sql_migrations ORDER BY migration_id
        `;
      const retry = forkRetryLedgerRow(
        rows.map((row) => ({ id: row.migration_id, name: row.name })),
        manifest,
      );
      if (retry?.id !== expected.id || retry.name !== expected.name) {
        return yield* new Migrator.MigrationError({
          kind: "BadState",
          message: `Cannot reconcile fork retry migration ${expected.id}_${expected.name}: the recorded history is no longer the known fork history.`,
        });
      }
      yield* sql`DELETE FROM effect_sql_migrations WHERE migration_id = ${retry.id} AND name = ${retry.name}`;
      return retry;
    }),
  );
});
