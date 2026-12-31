import type Database from "better-sqlite3";

/**
 * Tracked schema changes. initSchema() in db.ts is the baseline (version 1);
 * every change after it is a numbered migration below. Each runs once, inside
 * a transaction, and is recorded in schema_migrations so an old database
 * picks up exactly the changes it is missing. Never edit a migration that has
 * shipped: add a new one instead.
 */
export type Migration = { version: number; name: string; sql: string };

/** Fails a write with a clear message unless `cond` holds for the new row. */
/**
 * A write rule as INSERT and UPDATE triggers. With `cols`, the UPDATE trigger fires only when
 * one of those columns is in the SET list, so an old row that predates the rule can still be
 * updated in other columns (the rule guards what is written, it does not re-judge stored rows).
 */
function rule(table: string, name: string, cond: string, msg: string, cols?: string): string {
  return ["INSERT", "UPDATE"]
    .map(
      (op) => `
    CREATE TRIGGER IF NOT EXISTS ${table}_${name}_${op.toLowerCase()}
      BEFORE ${op === "UPDATE" && cols ? `UPDATE OF ${cols}` : op} ON ${table}
      WHEN NOT (${cond})
      BEGIN SELECT RAISE(ABORT, '${msg}'); END;`,
    )
    .join("\n");
}

export const MIGRATIONS: Migration[] = [
  {
    version: 2,
    name: "indexes on main lookups",
    sql: `
    CREATE INDEX IF NOT EXISTS findings_scan_id ON findings (scan_id);
    CREATE INDEX IF NOT EXISTS scans_target_status_finished ON scans (target, status, finished_at);
    CREATE INDEX IF NOT EXISTS scans_started_at ON scans (started_at);
    CREATE INDEX IF NOT EXISTS health_reports_host_created ON health_reports (host, created_at);
    CREATE INDEX IF NOT EXISTS health_scores_host_created ON health_scores (host, created_at);
    CREATE INDEX IF NOT EXISTS health_scores_report_id ON health_scores (report_id);
    CREATE INDEX IF NOT EXISTS health_infra_host_created ON health_infra (host, created_at);
    CREATE INDEX IF NOT EXISTS health_infra_report_id ON health_infra (report_id);
    `,
  },
  {
    // SQLite cannot add CHECK rules to an existing table without rebuilding
    // it, so the rules are triggers: they guard every new write and leave
    // rows already stored untouched.
    version: 3,
    name: "value rules on scans, findings, scores and uptime",
    sql: [
      rule("scans", "mode", "NEW.mode IN ('passive', 'active')", "scans.mode must be passive or active"),
      rule(
        "scans",
        "status",
        "NEW.status IN ('running', 'completed', 'aborted')",
        "scans.status must be running, completed or aborted",
      ),
      rule("scans", "count", "NEW.findings_count >= 0", "scans.findings_count cannot be negative"),
      rule(
        "findings",
        "severity",
        "NEW.severity IN ('high', 'medium', 'low', 'info')",
        "findings.severity must be high, medium, low or info",
      ),
      rule("health_scores", "range", "NEW.score BETWEEN 0 AND 100", "health_scores.score must be 0 to 100"),
      rule("uptime_checks", "ok", "NEW.ok IN (0, 1)", "uptime_checks.ok must be 0 or 1"),
    ].join("\n"),
  },
  {
    // Data-quality audit: one immutable row per Refresh, plus the last
    // trustworthy snapshot (record fingerprints only, never values).
    version: 4,
    name: "data quality runs and snapshots",
    sql: `
    CREATE TABLE IF NOT EXISTS quality_runs (
      id             INTEGER PRIMARY KEY AUTOINCREMENT,
      job_id         TEXT NOT NULL UNIQUE,
      app            TEXT NOT NULL,
      module         TEXT NOT NULL,
      page           TEXT NOT NULL,
      dataset        TEXT NOT NULL,
      dataset_code   TEXT,
      table_name     TEXT NOT NULL,
      source_system  TEXT NOT NULL,
      initiator      TEXT NOT NULL,
      kind           TEXT NOT NULL,
      started_at     TEXT NOT NULL,
      finished_at    TEXT NOT NULL,
      evaluated_at   TEXT NOT NULL,
      outcome        TEXT NOT NULL CHECK (outcome IN ('PASS','FAIL','UNVERIFIED')),
      status         TEXT NOT NULL,
      score          REAL CHECK (score IS NULL OR score BETWEEN 0 AND 100),
      raw_score      REAL,
      coverage       REAL NOT NULL,
      critical       INTEGER NOT NULL CHECK (critical IN (0, 1)),
      policy_version TEXT NOT NULL,
      spec_version   TEXT,
      record_count   INTEGER NOT NULL,
      result_json    TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS quality_runs_dataset_id ON quality_runs (dataset, id);
    CREATE INDEX IF NOT EXISTS quality_runs_app_id ON quality_runs (app, id);
    CREATE TRIGGER IF NOT EXISTS quality_runs_no_update BEFORE UPDATE ON quality_runs
      BEGIN SELECT RAISE(ABORT, 'quality_runs is append-only'); END;
    CREATE TRIGGER IF NOT EXISTS quality_runs_no_delete BEFORE DELETE ON quality_runs
      BEGIN SELECT RAISE(ABORT, 'quality_runs is append-only'); END;
    CREATE TABLE IF NOT EXISTS quality_snapshots (
      dataset      TEXT PRIMARY KEY,
      job_id       TEXT NOT NULL,
      taken_at     TEXT NOT NULL,
      record_count INTEGER NOT NULL,
      fingerprints TEXT NOT NULL
    );
    `,
  },
  {
    // Database structure checks: one append-only row per hourly check of an
    // app's own database report (score and rule notes only, never row data).
    version: 5,
    name: "database structure checks",
    sql: `
    CREATE TABLE IF NOT EXISTS db_checks (
      id         INTEGER PRIMARY KEY AUTOINCREMENT,
      host       TEXT NOT NULL,
      ts         TEXT NOT NULL,
      ok         INTEGER NOT NULL CHECK (ok IN (0, 1)),
      score      INTEGER CHECK (score IS NULL OR score BETWEEN 0 AND 100),
      rules_json TEXT NOT NULL,
      error      TEXT
    );
    CREATE INDEX IF NOT EXISTS db_checks_host_id ON db_checks (host, id);
    CREATE TRIGGER IF NOT EXISTS db_checks_no_update BEFORE UPDATE ON db_checks
      BEGIN SELECT RAISE(ABORT, 'db_checks is append-only'); END;
    `,
  },
  {
    // Integrity assessment shown next to the database score (verdict and
    // findings text only). Older rows keep NULL: they were never assessed.
    version: 6,
    name: "database integrity assessment",
    sql: `ALTER TABLE db_checks ADD COLUMN integrity_json TEXT;`,
  },
  {
    // Relationship audit (08 Nov 2026): a trusted snapshot always comes from a
    // recorded run (same transaction, runs are append-only), but the link was
    // not enforced. SQLite cannot add a foreign key to an existing table, so
    // the table is rebuilt. foreign_keys is ON, so the copy fails (and the whole
    // migration rolls back) if any snapshot pointed at a missing run.
    version: 7,
    name: "quality_snapshots.job_id references quality_runs",
    sql: `
    CREATE TABLE quality_snapshots_v7 (
      dataset      TEXT PRIMARY KEY,
      job_id       TEXT NOT NULL REFERENCES quality_runs(job_id),
      taken_at     TEXT NOT NULL,
      record_count INTEGER NOT NULL,
      fingerprints TEXT NOT NULL
    );
    INSERT INTO quality_snapshots_v7 (dataset, job_id, taken_at, record_count, fingerprints)
      SELECT dataset, job_id, taken_at, record_count, fingerprints FROM quality_snapshots;
    DROP TABLE quality_snapshots;
    ALTER TABLE quality_snapshots_v7 RENAME TO quality_snapshots;
    CREATE INDEX IF NOT EXISTS quality_snapshots_job_id ON quality_snapshots (job_id);
    `,
  },  {
    // Lenovo 24/7 monitor (Livio's P0, 12 Nov 2026): one row per reading (app,
    // level 1-5; ok NULL = not measured) and an append-only alert history.
    version: 8,
    name: "lenovo monitor readings and alerts",
    sql: `
    CREATE TABLE IF NOT EXISTS lenovo_samples (
      id     INTEGER PRIMARY KEY,
      ts     TEXT NOT NULL,
      app    TEXT NOT NULL,
      level  INTEGER NOT NULL CHECK (level BETWEEN 1 AND 5),
      probe  TEXT NOT NULL,
      ok     INTEGER CHECK (ok IS NULL OR ok IN (0, 1)),
      ms     INTEGER,
      detail TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS lenovo_samples_app_level_ts ON lenovo_samples (app, level, ts);
    CREATE INDEX IF NOT EXISTS lenovo_samples_ts ON lenovo_samples (ts);
    CREATE TABLE IF NOT EXISTS lenovo_alerts (
      id      INTEGER PRIMARY KEY,
      ts      TEXT NOT NULL,
      app     TEXT NOT NULL,
      level   INTEGER NOT NULL CHECK (level BETWEEN 1 AND 5),
      state   TEXT NOT NULL CHECK (state IN ('warning', 'critical', 'recovered')),
      detail  TEXT NOT NULL,
      emailed INTEGER NOT NULL DEFAULT 0 CHECK (emailed IN (0, 1))
    );
    CREATE INDEX IF NOT EXISTS lenovo_alerts_app_level ON lenovo_alerts (app, level, id);
    CREATE TRIGGER IF NOT EXISTS lenovo_alerts_no_update BEFORE UPDATE ON lenovo_alerts
      BEGIN SELECT RAISE(ABORT, 'lenovo_alerts is append-only'); END;
    CREATE TRIGGER IF NOT EXISTS lenovo_alerts_no_delete BEFORE DELETE ON lenovo_alerts
      BEGIN SELECT RAISE(ABORT, 'lenovo_alerts is append-only'); END;
    `,
  },
  {
    // Database Architecture & Integrity module. Scan history and alerts are
    // append-only; the full latest result per app is replaced each scan.
    version: 9,
    name: "database architecture scorecard",
    sql: `
    CREATE TABLE IF NOT EXISTS dbarch_scans (
      id            INTEGER PRIMARY KEY AUTOINCREMENT,
      app           TEXT NOT NULL,
      tier          TEXT NOT NULL CHECK (tier IN ('quick','deep')),
      started_at    TEXT NOT NULL,
      finished_at   TEXT NOT NULL,
      status        TEXT NOT NULL CHECK (status IN ('ok','partial','error')),
      error_label   TEXT,
      calc_version  TEXT NOT NULL,
      fingerprint   TEXT,
      arch_score    REAL CHECK (arch_score IS NULL OR arch_score BETWEEN 0 AND 10),
      arch_coverage REAL,
      ready_score   REAL CHECK (ready_score IS NULL OR ready_score BETWEEN 0 AND 10),
      ready_coverage REAL,
      summary_json  TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS dbarch_scans_app_id ON dbarch_scans (app, id);
    CREATE TRIGGER IF NOT EXISTS dbarch_scans_no_update BEFORE UPDATE ON dbarch_scans
      BEGIN SELECT RAISE(ABORT, 'dbarch_scans is append-only'); END;
    CREATE TRIGGER IF NOT EXISTS dbarch_scans_no_delete BEFORE DELETE ON dbarch_scans
      BEGIN SELECT RAISE(ABORT, 'dbarch_scans is append-only'); END;
    CREATE TABLE IF NOT EXISTS dbarch_latest (
      app         TEXT PRIMARY KEY,
      scan_id     INTEGER NOT NULL REFERENCES dbarch_scans(id),
      updated_at  TEXT NOT NULL,
      deep_at     TEXT,
      result_json TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS dbarch_alerts (
      id         INTEGER PRIMARY KEY AUTOINCREMENT,
      app        TEXT NOT NULL,
      scan_id    INTEGER REFERENCES dbarch_scans(id),
      kind       TEXT NOT NULL,
      severity   TEXT NOT NULL,
      message    TEXT NOT NULL,
      created_at TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS dbarch_alerts_app_id ON dbarch_alerts (app, id);
    CREATE INDEX IF NOT EXISTS dbarch_alerts_scan_id ON dbarch_alerts (scan_id);
    CREATE INDEX IF NOT EXISTS dbarch_latest_scan_id ON dbarch_latest (scan_id);
    CREATE TRIGGER IF NOT EXISTS dbarch_alerts_no_update BEFORE UPDATE ON dbarch_alerts
      BEGIN SELECT RAISE(ABORT, 'dbarch_alerts is append-only'); END;
    CREATE TRIGGER IF NOT EXISTS dbarch_alerts_no_delete BEFORE DELETE ON dbarch_alerts
      BEGIN SELECT RAISE(ABORT, 'dbarch_alerts is append-only'); END;
    CREATE TABLE IF NOT EXISTS dbarch_attestations (
      id          INTEGER PRIMARY KEY AUTOINCREMENT,
      app         TEXT NOT NULL,
      key         TEXT NOT NULL,
      value       REAL,
      detail      TEXT,
      reason      TEXT NOT NULL,
      approved_by TEXT NOT NULL,
      created_at  TEXT NOT NULL,
      expires_at  TEXT
    );
    CREATE INDEX IF NOT EXISTS dbarch_attest_app_key ON dbarch_attestations (app, key, id);
    CREATE TRIGGER IF NOT EXISTS dbarch_attest_no_update BEFORE UPDATE ON dbarch_attestations
      BEGIN SELECT RAISE(ABORT, 'dbarch_attestations is append-only'); END;
    CREATE TRIGGER IF NOT EXISTS dbarch_attest_no_delete BEFORE DELETE ON dbarch_attestations
      BEGIN SELECT RAISE(ABORT, 'dbarch_attestations is append-only'); END;
    `,
  },
  {
    // Integrity pass (E1, 31 Dec 2026). Additive only: no table is rebuilt, so
    // the append-only audit trail is untouched. Rules are insert/update
    // triggers (they guard new writes, existing rows stay as stored). A real
    // foreign key from scans.target / audit_log.target to allowlist.domain
    // is NOT added: it needs a table rebuild, and scans and audit rows
    // legitimately name hosts that are not (or no longer) on the allowlist.
    version: 10,
    name: "integrity pass: audit indexes, flag and severity rules, db_checks append-only",
    sql: [
      `
    CREATE INDEX IF NOT EXISTS audit_log_ts ON audit_log (ts);
    CREATE INDEX IF NOT EXISTS audit_log_action_ts ON audit_log (action, ts);
    CREATE INDEX IF NOT EXISTS audit_log_target_id ON audit_log (target, id);
    CREATE INDEX IF NOT EXISTS uptime_checks_ts ON uptime_checks (ts);
    CREATE INDEX IF NOT EXISTS allowlist_proven ON allowlist (ownership_proven, active_eligible);
    CREATE TRIGGER IF NOT EXISTS audit_log_decision_insert
      BEFORE INSERT ON audit_log
      WHEN NEW.decision NOT IN ('allow', 'deny', 'info')
      BEGIN SELECT RAISE(ABORT, 'audit_log.decision must be allow, deny or info'); END;
    CREATE TRIGGER IF NOT EXISTS db_checks_no_delete BEFORE DELETE ON db_checks
      BEGIN SELECT RAISE(ABORT, 'db_checks is append-only'); END;
    `,
      rule("allowlist", "flags", "NEW.ownership_proven IN (0, 1) AND NEW.active_eligible IN (0, 1)", "allowlist flags must be 0 or 1", "ownership_proven, active_eligible"),
      rule("allowlist", "domain", "length(trim(NEW.domain)) > 0", "allowlist.domain cannot be empty", "domain"),
      rule("dbarch_alerts", "severity", "NEW.severity IN ('P0', 'P1', 'P2', 'P3')", "dbarch_alerts.severity must be P0 to P3", "severity"),
      rule("uptime_checks", "ms", "NEW.ms IS NULL OR NEW.ms >= 0", "uptime_checks.ms cannot be negative", "ms"),
    ].join("\n"),
  },
  {
    version: 11,
    name: "audit hash-chain anchors (tamper evidence)",
    sql: `
    CREATE TABLE IF NOT EXISTS audit_anchors (
      id         INTEGER PRIMARY KEY AUTOINCREMENT,
      through_id INTEGER NOT NULL CHECK (through_id > 0),
      row_count  INTEGER NOT NULL CHECK (row_count > 0),
      chain_hash TEXT NOT NULL CHECK (length(chain_hash) = 64),
      created_at TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS audit_anchors_through ON audit_anchors (through_id);
    CREATE TRIGGER IF NOT EXISTS audit_anchors_no_update BEFORE UPDATE ON audit_anchors
      BEGIN SELECT RAISE(ABORT, 'audit_anchors is append-only'); END;
    CREATE TRIGGER IF NOT EXISTS audit_anchors_no_delete BEFORE DELETE ON audit_anchors
      BEGIN SELECT RAISE(ABORT, 'audit_anchors is append-only'); END;
    `,
  },
  {
    // Consistency pass (S7, 31 Dec 2026). Additive triggers only (no table is rebuilt, audit
    // tables untouched); they guard new writes and leave stored rows as they are.
    //  - a health score / infra fact must carry the same host as its report;
    //  - stored dates are ISO 8601 (YYYY-MM-DDTHH:MM:SS...);
    //  - allowlist.ownership_method is a closed list. (audit_log.mode is NOT: it is free text in
    //    practice - scan mode, 'info' from the sweep, the quality run kind.)
    version: 12,
    name: "consistency pass: report host ties, ISO dates, ownership method list",
    sql: [
      rule(
        "health_scores",
        "host_matches_report",
        "EXISTS (SELECT 1 FROM health_reports r WHERE r.id = NEW.report_id AND r.host = NEW.host)",
        "health_scores.host must match its report host",
        "host, report_id",
      ),
      rule(
        "health_infra",
        "host_matches_report",
        "EXISTS (SELECT 1 FROM health_reports r WHERE r.id = NEW.report_id AND r.host = NEW.host)",
        "health_infra.host must match its report host",
        "host, report_id",
      ),
      rule("allowlist", "method", "NEW.ownership_method IS NULL OR NEW.ownership_method IN ('dns-txt', 'token-file')", "allowlist.ownership_method must be dns-txt or token-file", "ownership_method"),
      ...(
        [
          ["audit_log", "ts"],
          ["scans", "started_at"],
          ["findings", "created_at"],
          ["health_reports", "created_at"],
          ["health_scores", "created_at"],
          ["health_infra", "created_at"],
          ["uptime_checks", "ts"],
          ["db_checks", "ts"],
        ] as const
      ).map(([t, c]) =>
        t === "audit_log" || t === "db_checks"
          ? `CREATE TRIGGER IF NOT EXISTS ${t}_${c}_iso_insert BEFORE INSERT ON ${t}
              WHEN NOT (NEW.${c} GLOB '[0-9][0-9][0-9][0-9]-[0-9][0-9]-[0-9][0-9]T[0-9][0-9]:[0-9][0-9]:[0-9][0-9]*')
              BEGIN SELECT RAISE(ABORT, '${t}.${c} must be an ISO date'); END;`
          : rule(t, `${c}_iso`, `NEW.${c} GLOB '[0-9][0-9][0-9][0-9]-[0-9][0-9]-[0-9][0-9]T[0-9][0-9]:[0-9][0-9]:[0-9][0-9]*'`, `${t}.${c} must be an ISO date`, c),
      ),
    ].join("\n"),
  },
];

/** Applies every migration the database has not seen yet; returns their versions. */
export function runMigrations(db: Database.Database, migrations: Migration[] = MIGRATIONS): number[] {
  db.exec(`
    CREATE TABLE IF NOT EXISTS schema_migrations (
      version    INTEGER PRIMARY KEY,
      name       TEXT NOT NULL,
      applied_at TEXT NOT NULL
    );
    INSERT OR IGNORE INTO schema_migrations (version, name, applied_at)
      VALUES (1, 'baseline (initSchema)', strftime('%Y-%m-%dT%H:%M:%fZ', 'now'));
  `);
  const done = new Set(
    (db.prepare(`SELECT version FROM schema_migrations`).all() as { version: number }[]).map((r) => r.version),
  );
  const applied: number[] = [];
  for (const m of [...migrations].sort((a, b) => a.version - b.version)) {
    if (done.has(m.version)) continue;
    db.transaction(() => {
      db.exec(m.sql);
      db.prepare(`INSERT INTO schema_migrations (version, name, applied_at) VALUES (?, ?, ?)`).run(
        m.version,
        m.name,
        new Date().toISOString(),
      );
    })();
    applied.push(m.version);
  }
  return applied;
}
