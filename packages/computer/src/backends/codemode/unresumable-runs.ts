// Why runs that were waiting for an answer can't be answered any more.
//
// A run resumes only on the runtime it started on. After a deploy that
// changes it, the backend fails such a run as it connects, even one that's
// waiting for a person. The person may answer days later, long after
// retention has deleted the run, so the reason is kept here on its own,
// for `respond()` to give.
//
// Each row is a run's id, a sentence and a time. Rows are only written
// while the backend connects, and pruned at the end of each connect. A
// version of this package from before the table ignores it.

import type { Database } from "@cloudflare/dofs";

/** How long `respond()` can say why a run that was waiting can't resume. */
export const UNRESUMABLE_RUN_RECORD_MS = 30 * 24 * 60 * 60_000;

/** Most unresumable runs whose reason a backend keeps. The oldest go first. */
export const MAX_UNRESUMABLE_RUN_RECORDS = 1000;

export function createUnresumableRunsTable(db: Database): void {
  db.run(`
    CREATE TABLE IF NOT EXISTS workspace_runtime_unresumable_runs (
      backend TEXT NOT NULL,
      execution_id TEXT NOT NULL,
      reason TEXT NOT NULL,
      failed_at INTEGER NOT NULL,
      PRIMARY KEY (backend, execution_id)
    )
  `);
}

/** Save why a waiting run can't resume. Call it in the transaction that fails the run. */
export function recordUnresumableRun(
  db: Database,
  backend: string,
  id: string,
  reason: string,
): void {
  db.run(
    `INSERT OR REPLACE INTO workspace_runtime_unresumable_runs
       (backend, execution_id, reason, failed_at)
     VALUES (?, ?, ?, ?)`,
    backend,
    id,
    reason,
    Date.now(),
  );
}

/** Why a run that was waiting can't resume, or `undefined` if that isn't why it ended. */
export function unresumableRunReason(
  db: Database,
  backend: string,
  id: string,
): string | undefined {
  return db.one<{ reason: string }>(
    `SELECT reason FROM workspace_runtime_unresumable_runs
     WHERE backend = ? AND execution_id = ? AND failed_at >= ?`,
    backend,
    id,
    Date.now() - UNRESUMABLE_RUN_RECORD_MS,
  )?.reason;
}

/** Forget a run's reason, for a new run that takes its id. */
export function forgetUnresumableRun(db: Database, backend: string, id: string): void {
  db.run(
    `DELETE FROM workspace_runtime_unresumable_runs WHERE backend = ? AND execution_id = ?`,
    backend,
    id,
  );
}

/** Delete reasons past their 30 days, and the oldest past the limit. */
export function pruneUnresumableRuns(db: Database, backend: string): void {
  db.run(
    `DELETE FROM workspace_runtime_unresumable_runs
     WHERE backend = ? AND (failed_at < ? OR execution_id NOT IN (
       SELECT execution_id FROM workspace_runtime_unresumable_runs
       WHERE backend = ? ORDER BY failed_at DESC, rowid DESC LIMIT ?
     ))`,
    backend,
    Date.now() - UNRESUMABLE_RUN_RECORD_MS,
    backend,
    MAX_UNRESUMABLE_RUN_RECORDS,
  );
}
