import { execFile } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import Database from "better-sqlite3";
import type { DB } from "../db.js";
import { appendAudit } from "../audit/log.js";
import { verifyAuditChain } from "../audit/chain.js";

/**
 * Backup status and the daily restore drill. The drill restores the latest
 * Backblaze copy into a throwaway file, checks it opens and is intact, and
 * records the result, so a broken backup is noticed without anyone testing it
 * by hand. It never touches the live store.
 */

const DRILL_KEY = "backup_last_drill";
const DAY_MS = 24 * 60 * 60_000;

/** How start.sh started secval: "on" (backing up), "restore-failed", or "off". */
export type BackupMode = "on" | "restore-failed" | "off";

export interface DrillResult {
  ok: boolean;
  at: string; // ISO time
  detail: string;
  allowlistRows?: number;
}

/** Restores the backup into `outPath`; injectable for tests. */
export type RestoreFn = (outPath: string) => Promise<void>;

export function backupMode(): BackupMode {
  const m = process.env.SECVAL_BACKUP_MODE;
  return m === "on" || m === "restore-failed" ? m : "off";
}

/**
 * The generation Litestream is writing now (it keeps the name next to the
 * store). Restoring only that one costs a handful of Backblaze list calls;
 * without it Litestream lists every generation of the last days, which used
 * up the free daily Class C allowance.
 */
export function currentGeneration(dbPath: string): string | null {
  try {
    const name = readFileSync(join(dirname(dbPath), `.${basename(dbPath)}-litestream`, "generation"), "utf8").trim();
    return /^[0-9a-f]{16}$/.test(name) ? name : null;
  } catch {
    return null;
  }
}

const litestreamRestore: RestoreFn = (outPath) =>
  new Promise((resolve, reject) => {
    const dbPath = process.env.SECVAL_DB_PATH ?? "";
    const gen = currentGeneration(dbPath);
    execFile(
      "./bin/litestream",
      ["restore", "-config", "litestream.yml", ...(gen ? ["-generation", gen] : []), "-o", outPath, dbPath],
      { timeout: 120_000 },
      (err, _out, stderr) => (err ? reject(new Error(stderr.trim() || err.message)) : resolve()),
    );
  });

export function getLastDrill(db: DB): DrillResult | null {
  const row = db.prepare(`SELECT value FROM app_state WHERE key = ?`).get(DRILL_KEY) as
    | { value: string }
    | undefined;
  if (!row) return null;
  try {
    return JSON.parse(row.value) as DrillResult;
  } catch {
    return null;
  }
}

function saveDrill(db: DB, r: DrillResult): void {
  db.prepare(
    `INSERT INTO app_state (key, value) VALUES (?, ?)
     ON CONFLICT(key) DO UPDATE SET value = excluded.value`,
  ).run(DRILL_KEY, JSON.stringify(r));
}

/**
 * Opens a copy of the store read-only and checks it is intact and really a
 * secval store (it has the allowlist table). Used by the restore drill and by
 * the second (Dropbox) copy's restore check. Throws if the file cannot be read.
 */
export function checkStoreCopy(path: string): { ok: boolean; detail: string; allowlistRows?: number } {
  const copy = new Database(path, { readonly: true, fileMustExist: true });
  try {
    const check = copy.pragma("integrity_check", { simple: true });
    const rows = (copy.prepare(`SELECT COUNT(*) AS n FROM allowlist`).get() as { n: number }).n;
    if (check !== "ok") return { ok: false, detail: `Restored copy is damaged: ${String(check)}` };
    // The copy's audit trail must still match the hashes anchored inside it.
    const chain = verifyAuditChain(copy);
    return chain.ok
      ? { ok: true, detail: "intact", allowlistRows: rows }
      : { ok: false, detail: `Restored copy's audit trail fails its hash check: ${chain.reason}` };
  } finally {
    copy.close();
  }
}

/** Runs one restore drill and records the result (also in the audit trail). */
export async function runRestoreDrill(
  db: DB,
  actor: string,
  restore: RestoreFn = litestreamRestore,
  now: () => Date = () => new Date(),
): Promise<DrillResult> {
  const dir = mkdtempSync(join(tmpdir(), "secval-drill-"));
  const out = join(dir, "restored.sqlite");
  let result: DrillResult;
  try {
    await restore(out);
    const c = checkStoreCopy(out);
    result = c.ok
      ? { ok: true, at: now().toISOString(), detail: "Backup restored and checked", allowlistRows: c.allowlistRows }
      : { ok: false, at: now().toISOString(), detail: c.detail };
  } catch (err) {
    result = { ok: false, at: now().toISOString(), detail: `Restore failed: ${(err as Error).message}`.slice(0, 300) };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
  saveDrill(db, result);
  appendAudit(db, {
    actor,
    action: "backup.restore_drill",
    decision: "info",
    detail: { ok: result.ok, detail: result.detail },
  });
  return result;
}

export interface BackupStatus {
  mode: BackupMode;
  lastDrill: DrillResult | null;
  /** True when backups run and the last drill passed within two days. */
  healthy: boolean;
}

export function backupStatus(db: DB, now: Date = new Date()): BackupStatus {
  const mode = backupMode();
  const lastDrill = getLastDrill(db);
  const fresh = !!lastDrill && now.getTime() - Date.parse(lastDrill.at) < 2 * DAY_MS;
  return { mode, lastDrill, healthy: mode === "on" && fresh && !!lastDrill?.ok };
}

/**
 * Runs the drill a few minutes after start, then whenever the last one is a
 * day old. Only when backups are on; errors never crash the server.
 */
export function startRestoreDrill(db: DB, actor = "scheduler"): void {
  if (backupMode() !== "on") return;
  const tick = () => {
    const last = getLastDrill(db);
    if (last && Date.now() - Date.parse(last.at) < DAY_MS) return;
    runRestoreDrill(db, actor).catch(() => {
      /* recorded inside runRestoreDrill; never crash */
    });
  };
  setTimeout(tick, 5 * 60_000).unref();
  setInterval(tick, 60 * 60_000).unref();
}
