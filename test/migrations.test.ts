import { describe, it, expect } from "vitest";
import Database from "better-sqlite3";
import { openDb, initSchema } from "../server/db.js";
import { runMigrations, MIGRATIONS } from "../server/migrations.js";

const now = "2026-10-18T00:00:00.000Z";

describe("schema migrations", () => {
  it("records every migration once, and re-opening applies nothing new", () => {
    const db = openDb(":memory:");
    const versions = (db.prepare(`SELECT version FROM schema_migrations ORDER BY version`).all() as { version: number }[]).map(
      (r) => r.version,
    );
    expect(versions).toEqual([1, ...MIGRATIONS.map((m) => m.version)]);
    expect(runMigrations(db)).toEqual([]);
  });

  it("upgrades an old database without touching its rows", () => {
    const db = new Database(":memory:");
    db.pragma("foreign_keys = ON");
    // An old database: baseline tables only, with a row already stored.
    db.exec(`CREATE TABLE scans (id TEXT PRIMARY KEY, target TEXT NOT NULL, mode TEXT NOT NULL,
      status TEXT NOT NULL, started_at TEXT NOT NULL, finished_at TEXT, findings_count INTEGER NOT NULL DEFAULT 0)`);
    db.prepare(`INSERT INTO scans (id, target, mode, status, started_at) VALUES ('old', 'a.com', 'legacy', 'x', ?)`).run(now);
    initSchema(db);
    expect(db.prepare(`SELECT mode FROM scans WHERE id = 'old'`).get()).toEqual({ mode: "legacy" });
    const idx = db.prepare(`SELECT name FROM sqlite_master WHERE type = 'index' AND name = 'findings_scan_id'`).get();
    expect(idx).toBeTruthy();
  });

  it("blocks bad values at the database level", () => {
    const db = openDb(":memory:");
    const scan = db.prepare(`INSERT INTO scans (id, target, mode, status, started_at) VALUES (?, 'a.com', ?, ?, ?)`);
    expect(() => scan.run("s1", "loud", "running", now)).toThrow(/scans.mode/);
    expect(() => scan.run("s2", "passive", "weird", now)).toThrow(/scans.status/);
    scan.run("s3", "passive", "running", now);
    expect(() => db.prepare(`UPDATE scans SET status = 'done' WHERE id = 's3'`).run()).toThrow(/scans.status/);
    expect(() =>
      db
        .prepare(`INSERT INTO findings (scan_id, severity, code, title, detail, created_at) VALUES ('s3', 'urgent', 'c', 't', 'd', ?)`)
        .run(now),
    ).toThrow(/findings.severity/);
    const r = db.prepare(`INSERT INTO health_reports (host, created_at, text) VALUES ('a.com', ?, 'x')`).run(now);
    expect(() =>
      db
        .prepare(`INSERT INTO health_scores (report_id, host, area, label, score, evidence, created_at) VALUES (?, 'a.com', 'a', 'l', 101, 'e', ?)`)
        .run(r.lastInsertRowid, now),
    ).toThrow(/health_scores.score/);
    expect(() =>
      db.prepare(`INSERT INTO uptime_checks (host, ts, ok) VALUES ('a.com', ?, 2)`).run(now),
    ).toThrow(/uptime_checks.ok/);
  });
});

describe("migration 10: integrity pass", () => {
  const ts = "2026-12-31T00:00:00.000Z";
  const audit = (db: Database.Database, decision: string) =>
    db.prepare(`INSERT INTO audit_log (ts, actor, action, decision) VALUES (?, 'a', 'x', ?)`).run(ts, decision);

  it("rejects bad audit decisions, allowlist flags, empty domains, alert severities, negative ms", () => {
    const db = openDb(":memory:");
    audit(db, "allow");
    expect(() => audit(db, "maybe")).toThrow(/audit_log.decision/);
    const al = db.prepare(`INSERT INTO allowlist (domain, added_at, ownership_proven) VALUES (?, ?, ?)`);
    expect(() => al.run("a.com", ts, 2)).toThrow(/allowlist flags/);
    expect(() => al.run("  ", ts, 0)).toThrow(/allowlist.domain/);
    al.run("a.com", ts, 1);
    expect(() => db.prepare(`UPDATE allowlist SET active_eligible = 5 WHERE domain = 'a.com'`).run()).toThrow(/allowlist flags/);
    expect(() =>
      db.prepare(`INSERT INTO dbarch_alerts (app, kind, severity, message, created_at) VALUES ('x','k','P9','m',?)`).run(ts),
    ).toThrow(/dbarch_alerts.severity/);
    expect(() =>
      db.prepare(`INSERT INTO uptime_checks (host, ts, ok, ms) VALUES ('h', ?, 1, -5)`).run(ts),
    ).toThrow(/uptime_checks.ms/);
  });

  it("makes db_checks append-only and keeps the audit trail append-only", () => {
    const db = openDb(":memory:");
    db.prepare(`INSERT INTO db_checks (host, ts, ok, rules_json) VALUES ('h', ?, 1, '[]')`).run(ts);
    expect(() => db.prepare(`DELETE FROM db_checks`).run()).toThrow(/append-only/);
    audit(db, "info");
    expect(() => db.prepare(`DELETE FROM audit_log`).run()).toThrow(/append-only/);
  });

  it("creates the new indexes", () => {
    const db = openDb(":memory:");
    for (const n of ["audit_log_ts", "audit_log_action_ts", "audit_log_target_id", "uptime_checks_ts", "allowlist_proven"]) {
      expect(db.prepare(`SELECT 1 FROM sqlite_master WHERE type='index' AND name=?`).get(n)).toBeTruthy();
    }
  });

  it("is idempotent and upgrades a populated version-9 database without touching rows", () => {
    const db = openDb(":memory:");
    // Rewind: forget migration 10 so it must run again over existing data.
    db.prepare(`DELETE FROM schema_migrations WHERE version = 10`).run();
    audit(db, "allow");
    db.prepare(`INSERT INTO allowlist (domain, added_at) VALUES ('keep.com', ?)`).run(ts);
    expect(runMigrations(db)).toEqual([10]);
    expect(runMigrations(db)).toEqual([]);
    expect(db.prepare(`SELECT COUNT(*) AS n FROM audit_log`).get()).toEqual({ n: 1 });
    expect(db.prepare(`SELECT domain FROM allowlist`).get()).toEqual({ domain: "keep.com" });
  });
});

describe("write rules do not re-judge old rows", () => {
  it("an old row with a value the rule now refuses can still be updated in other columns", () => {
    const db = openDb(":memory:");
    // A row that predates the rule: drop the insert guard, store a method the rule refuses, put it back.
    db.exec(`DROP TRIGGER allowlist_method_insert`);
    db.prepare(`INSERT INTO allowlist (domain, added_at, ownership_proven, ownership_method) VALUES ('old.example', '2026-01-01T00:00:00.000Z', 1, 'legacy')`).run();
    // Unrelated column: allowed.
    expect(() => db.prepare(`UPDATE allowlist SET notes = 'edited' WHERE domain = 'old.example'`).run()).not.toThrow();
    // Writing the guarded column with a bad value: refused.
    expect(() => db.prepare(`UPDATE allowlist SET ownership_method = 'dns' WHERE domain = 'old.example'`).run()).toThrow(/dns-txt or token-file/);
    // Writing a good value: allowed.
    expect(() => db.prepare(`UPDATE allowlist SET ownership_method = 'dns-txt' WHERE domain = 'old.example'`).run()).not.toThrow();
  });
});
