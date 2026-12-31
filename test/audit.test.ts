import { describe, it, expect } from "vitest";
import { freshDb } from "./helpers.js";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { appendAudit, listAudit } from "../server/audit/log.js";
import { anchorAudit, auditChainHash, verifyAuditChain } from "../server/audit/chain.js";
import { checkIntegrity, refreshIntegrity } from "../server/integrity.js";
import { checkStoreCopy } from "../server/backup/drill.js";
import { openDb } from "../server/db.js";

describe("audit trail", () => {
  it("appends and lists entries newest-first", () => {
    const db = freshDb();
    appendAudit(db, { actor: "op", action: "a.one", decision: "info" });
    appendAudit(db, { actor: "op", action: "a.two", decision: "allow", target: "x.com" });
    const rows = listAudit(db);
    expect(rows[0]?.action).toBe("a.two");
    expect(rows[1]?.action).toBe("a.one");
  });

  it("is append-only: updates are rejected", () => {
    const db = freshDb();
    const id = appendAudit(db, { actor: "op", action: "a.one", decision: "info" });
    expect(() =>
      db.prepare(`UPDATE audit_log SET reason = 'tampered' WHERE id = ?`).run(id),
    ).toThrow(/append-only/);
  });

  it("is append-only: deletes are rejected", () => {
    const db = freshDb();
    const id = appendAudit(db, { actor: "op", action: "a.one", decision: "info" });
    expect(() => db.prepare(`DELETE FROM audit_log WHERE id = ?`).run(id)).toThrow(/append-only/);
  });

  it("stores structured detail", () => {
    const db = freshDb();
    appendAudit(db, { actor: "op", action: "a.detail", decision: "info", detail: { n: 42 } });
    expect(listAudit(db)[0]?.detail).toEqual({ n: 42 });
  });
});

describe("audit hash chain and anchors", () => {
  const rawTamper = (db: ReturnType<typeof freshDb>, sql: string) => {
    db.exec(`DROP TRIGGER audit_log_no_update; DROP TRIGGER audit_log_no_delete;`);
    db.exec(sql);
  };

  it("anchors the trail and verifies clean", () => {
    const db = freshDb();
    appendAudit(db, { actor: "op", action: "a.one", decision: "info" });
    appendAudit(db, { actor: "op", action: "a.two", decision: "allow" });
    expect(anchorAudit(db)).not.toBeNull();
    expect(anchorAudit(db)).toBeNull(); // nothing new
    expect(verifyAuditChain(db)).toMatchObject({ ok: true, anchors: 1 });
    appendAudit(db, { actor: "op", action: "a.three", decision: "info" });
    expect(anchorAudit(db)).not.toBeNull();
    expect(verifyAuditChain(db)).toMatchObject({ ok: true, anchors: 2 });
  });

  it("detects an edited row even after the triggers are dropped", () => {
    const db = freshDb();
    appendAudit(db, { actor: "op", action: "a.one", decision: "allow" });
    appendAudit(db, { actor: "op", action: "a.two", decision: "deny" });
    anchorAudit(db);
    rawTamper(db, `UPDATE audit_log SET decision = 'allow' WHERE id = 2`);
    expect(verifyAuditChain(db)).toMatchObject({ ok: false, firstBadAnchor: 1 });
    expect(checkIntegrity(db)).toMatchObject({ ok: false, auditChainOk: false });
  });

  it("detects a deleted row", () => {
    const db = freshDb();
    appendAudit(db, { actor: "op", action: "a.one", decision: "info" });
    appendAudit(db, { actor: "op", action: "a.two", decision: "info" });
    anchorAudit(db);
    rawTamper(db, `DELETE FROM audit_log WHERE id = 2`);
    expect(verifyAuditChain(db)).toMatchObject({ ok: false, reason: "audit rows are missing" });
  });

  it("verifies many anchors in a single pass and names the first bad one", () => {
    const db = freshDb();
    const ins = db.prepare(
      `INSERT INTO audit_log (ts, actor, action, target, mode, decision, reason, detail) VALUES (?, 'op', 'bulk', NULL, NULL, 'info', NULL, NULL)`,
    );
    const ids: number[] = [];
    for (let a = 0; a < 60; a++) {
      db.transaction(() => {
        for (let i = 0; i < 300; i++) ins.run("2026-12-31T00:00:00.000Z");
      })();
      ids.push(anchorAudit(db)!.id);
    }
    // Cost relative to ONE plain pass over the same rows, so a slow runner does not matter:
    // a single-pass check is about one pass; the old per-anchor recompute was about 30 passes.
    const t0 = process.hrtime.bigint();
    auditChainHash(db);
    const onePass = Number(process.hrtime.bigint() - t0);
    const t1 = process.hrtime.bigint();
    expect(verifyAuditChain(db)).toMatchObject({ ok: true, anchors: 60 });
    const verify = Number(process.hrtime.bigint() - t1);
    expect(verify).toBeLessThan(onePass * 5);
    rawTamper(db, `UPDATE audit_log SET reason = 'edited' WHERE id = 7000`);
    expect(verifyAuditChain(db)).toMatchObject({ ok: false, firstBadAnchor: ids[23] }); // 7000 lies in the 24th anchor (rows 6901-7200)
  }, 60_000);

  it("anchors cannot be edited or deleted", () => {
    const db = freshDb();
    appendAudit(db, { actor: "op", action: "a.one", decision: "info" });
    anchorAudit(db);
    expect(() => db.prepare(`UPDATE audit_anchors SET chain_hash = ?`).run("a".repeat(64))).toThrow(/append-only/);
    expect(() => db.prepare(`DELETE FROM audit_anchors`).run()).toThrow(/append-only/);
  });

  it("refreshIntegrity anchors only a clean trail", () => {
    const db = freshDb();
    appendAudit(db, { actor: "op", action: "a.one", decision: "info" });
    expect(refreshIntegrity(db).ok).toBe(true);
    expect(verifyAuditChain(db).anchors).toBe(1);
    appendAudit(db, { actor: "op", action: "a.two", decision: "info" });
    rawTamper(db, `UPDATE audit_log SET actor = 'evil' WHERE id = 1`);
    expect(refreshIntegrity(db).auditChainOk).toBe(false);
    expect(verifyAuditChain(db).anchors).toBe(1); // no new anchor blessed the tamper
  });

  it("a restore from a file backup reproduces the same chain hash and passes the drill check", () => {
    const dir = mkdtempSync(join(tmpdir(), "secval-chain-"));
    try {
      const live = openDb(join(dir, "live.sqlite"));
      appendAudit(live, { actor: "op", action: "a.one", decision: "info", detail: { n: 1 } });
      appendAudit(live, { actor: "op", action: "a.two", decision: "deny" });
      anchorAudit(live);
      const before = auditChainHash(live);
      const copyPath = join(dir, "restored.sqlite");
      live.exec(`VACUUM INTO '${copyPath}'`); // same mechanism a backup copy uses: a consistent file image
      live.close();
      expect(checkStoreCopy(copyPath).ok).toBe(true);
      const restored = openDb(copyPath);
      expect(auditChainHash(restored)).toEqual(before);
      expect(restored.prepare(`SELECT COUNT(*) AS n FROM audit_anchors`).get()).toEqual({ n: 1 });
      restored.close();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("a restored copy with a tampered row fails the drill check", () => {
    const dir = mkdtempSync(join(tmpdir(), "secval-chain-"));
    try {
      const live = openDb(join(dir, "live.sqlite"));
      appendAudit(live, { actor: "op", action: "a.one", decision: "allow" });
      anchorAudit(live);
      live.exec(`DROP TRIGGER audit_log_no_update; UPDATE audit_log SET decision = 'deny'`);
      live.close();
      expect(checkStoreCopy(join(dir, "live.sqlite"))).toMatchObject({ ok: false });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
