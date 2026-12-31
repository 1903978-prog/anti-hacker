import { createHash } from "node:crypto";
import type { DB } from "../db.js";

/**
 * Tamper evidence for the audit trail. The append-only triggers stop the app
 * from rewriting history, but someone with file access could drop a trigger
 * and edit a row. The chain closes that gap: every row's hash covers the
 * previous hash, so changing any earlier row changes every later hash. An
 * anchor (audit_anchors, itself append-only) records the chain hash at a
 * point in time; verification recomputes the chain up to each anchor and
 * compares. The hash also travels with the backup (the anchors are rows in
 * the same store), so a restore can be checked against it.
 */

export interface AuditAnchor {
  id: number;
  through_id: number;
  row_count: number;
  chain_hash: string;
  created_at: string;
}

export interface ChainVerification {
  ok: boolean;
  anchors: number;
  /** Id of the first anchor whose recomputed hash differs, if any. */
  firstBadAnchor: number | null;
  reason: string | null;
}

const GENESIS = "0".repeat(64);

type Row = Record<string, unknown>;

function step(prev: string, r: Row): string {
  const canon = JSON.stringify([r.id, r.ts, r.actor, r.action, r.target, r.mode, r.decision, r.reason, r.detail]);
  return createHash("sha256").update(prev).update("\n").update(canon).digest("hex");
}

/** Chain hash over audit rows with id <= throughId (all rows when omitted). */
export function auditChainHash(db: DB, throughId?: number): { hash: string; rows: number; lastId: number } {
  const stmt = db.prepare(
    `SELECT id, ts, actor, action, target, mode, decision, reason, detail FROM audit_log
     WHERE id <= ? ORDER BY id`,
  );
  let hash = GENESIS;
  let rows = 0;
  let lastId = 0;
  for (const r of stmt.iterate(throughId ?? Number.MAX_SAFE_INTEGER) as Iterable<Row>) {
    hash = step(hash, r);
    rows++;
    lastId = r.id as number;
  }
  return { hash, rows, lastId };
}

/** Appends an anchor for the current end of the trail; null if the trail is empty or already anchored. */
export function anchorAudit(db: DB, now: Date = new Date()): AuditAnchor | null {
  const cur = auditChainHash(db);
  if (cur.rows === 0) return null;
  const last = db.prepare(`SELECT MAX(through_id) AS m FROM audit_anchors`).get() as { m: number | null };
  if (last.m !== null && last.m >= cur.lastId) return null;
  const created_at = now.toISOString();
  const info = db
    .prepare(`INSERT INTO audit_anchors (through_id, row_count, chain_hash, created_at) VALUES (?, ?, ?, ?)`)
    .run(cur.lastId, cur.rows, cur.hash, created_at);
  return { id: Number(info.lastInsertRowid), through_id: cur.lastId, row_count: cur.rows, chain_hash: cur.hash, created_at };
}

/**
 * Recomputes the chain once and compares it with every anchor as the running
 * hash reaches that anchor's last row. One pass, so the cost grows with the
 * number of audit rows, not with rows times anchors. Read only. Works on any
 * open store (live or restored copy).
 */
export function verifyAuditChain(db: DB): ChainVerification {
  const exists = db.prepare(`SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'audit_anchors'`).get();
  if (!exists) return { ok: true, anchors: 0, firstBadAnchor: null, reason: null };
  const anchors = db.prepare(`SELECT * FROM audit_anchors ORDER BY through_id`).all() as AuditAnchor[];
  if (anchors.length === 0) return { ok: true, anchors: 0, firstBadAnchor: null, reason: null };
  const last = anchors[anchors.length - 1]!.through_id;
  const stmt = db.prepare(
    `SELECT id, ts, actor, action, target, mode, decision, reason, detail FROM audit_log
     WHERE id <= ? ORDER BY id`,
  );
  const bad = (a: AuditAnchor, rows: number): ChainVerification => ({
    ok: false,
    anchors: anchors.length,
    firstBadAnchor: a.id,
    reason: rows < a.row_count ? "audit rows are missing" : "audit rows differ from the anchored hash",
  });
  let hash = GENESIS;
  let rows = 0;
  let next = 0; // index of the next anchor to check
  const check = (): ChainVerification | null => {
    const a = anchors[next]!;
    return rows !== a.row_count || hash !== a.chain_hash ? bad(a, rows) : null;
  };
  for (const r of stmt.iterate(last) as Iterable<Row>) {
    // anchors whose last row is before this row are complete: compare them first
    while (next < anchors.length && anchors[next]!.through_id < (r.id as number)) {
      const failed = check();
      if (failed) return failed;
      next++;
    }
    hash = step(hash, r);
    rows++;
  }
  while (next < anchors.length) {
    const failed = check();
    if (failed) return failed;
    next++;
  }
  return { ok: true, anchors: anchors.length, firstBadAnchor: null, reason: null };
}
