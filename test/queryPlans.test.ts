import { describe, expect, it } from "vitest";
import { freshDb } from "./helpers.js";

/**
 * Speed regression guard: the hottest queries must keep using an index.
 * A full table SCAN or a TEMP B-TREE sort in any plan fails the test, so a
 * future change cannot silently make them slow. The SQL below mirrors the
 * statements in server/ (named in each label).
 */
const HOT: Array<[string, string, unknown[]]> = [
  ["audit list (audit/log.ts)", "SELECT * FROM audit_log ORDER BY id DESC LIMIT ?", [50]],
  ["audit by target (audit_log_target_id)", "SELECT * FROM audit_log WHERE target = ? ORDER BY id DESC LIMIT ?", ["a.example", 50]],
  ["audit chain (audit/chain.ts)", "SELECT id, ts, actor, action, target, mode, decision, reason, detail FROM audit_log WHERE id <= ? ORDER BY id", [5]],
  ["scans list (scan/passive.ts)", "SELECT * FROM scans ORDER BY started_at DESC LIMIT ?", [50]],
  ["running scan check (governance/policy.ts)", "SELECT 1 FROM scans WHERE target = ? AND status = 'running' AND started_at > ? LIMIT 1", ["a.example", "2026-01-01"]],
  ["findings by scan (scan/passive.ts)", "SELECT severity, code, title, detail FROM findings WHERE scan_id = ? ORDER BY id", ["x"]],
  ["uptime window (health/uptime.ts)", "SELECT * FROM uptime_checks WHERE host = ? AND ts >= ? ORDER BY ts", ["a.example", "2026-01-01"]],
  [
    "security-score lookup (health/score.ts)",
    "SELECT id, mode, finished_at FROM scans WHERE target = ? AND status = 'completed' ORDER BY finished_at DESC LIMIT 1",
    ["a.example"],
  ],
  ["allowlist lookup (ownership/allowlist.ts)", "SELECT * FROM allowlist WHERE domain = ?", ["a.example"]],
  ["health scores by host (scan/catalogue.ts)", "SELECT * FROM health_scores WHERE host = ? ORDER BY created_at DESC, id DESC", ["a.example"]],
];

describe("hot query plans", () => {
  const db = freshDb();
  for (const [label, sql, params] of HOT) {
    it(`${label} uses an index (no full SCAN, no TEMP B-TREE)`, () => {
      const plan = (db.prepare(`EXPLAIN QUERY PLAN ${sql}`).all(...params) as Array<{ detail: string }>).map((r) => r.detail);
      for (const d of plan) {
        // "SCAN t" with ORDER BY <primary key> ... LIMIT n walks only n rows (no sort), so it is allowed
        // for exactly that shape; every other plain SCAN is a full-table scan and fails.
        const pkLimit = /ORDER BY id DESC LIMIT \?$/.test(sql);
        if (!pkLimit) expect(d, `${label}: ${plan.join(" | ")}`).not.toMatch(/\bSCAN\b(?!.*USING (COVERING )?INDEX)/);
        expect(d, `${label}: ${plan.join(" | ")}`).not.toMatch(/TEMP B-TREE/);
      }
    });
  }
});
