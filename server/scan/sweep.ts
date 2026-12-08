import type { DB } from "../db.js";
import { HARD_CAPS } from "../governance/limits.js";
import { appendAudit } from "../audit/log.js";

/**
 * A crash or restart mid-scan leaves a `scans` row stuck as 'running'. The policy
 * engine already ignores rows older than the runtime cap, but the list stays wrong.
 * At startup, mark such rows 'aborted' (the row only; the audit trail is never edited,
 * and one new audit entry records the sweep). Returns how many rows were changed.
 */
export function sweepStaleScans(db: DB, nowMs: number = Date.now()): number {
  const cutoff = new Date(nowMs - (HARD_CAPS.maxRuntimeMs + 3 * 60_000)).toISOString();
  const res = db
    .prepare(`UPDATE scans SET status = 'aborted', finished_at = ? WHERE status = 'running' AND started_at <= ?`)
    .run(new Date(nowMs).toISOString(), cutoff);
  const n = Number(res.changes);
  if (n > 0) {
    appendAudit(db, {
      actor: "system",
      action: "scan.sweep",
      target: "-",
      mode: "info",
      decision: "info",
      detail: { markedAborted: n },
    });
  }
  return n;
}
