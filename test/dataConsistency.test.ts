import { describe, it, expect } from "vitest";
import { freshDb } from "./helpers.js";
import { runPassiveScan } from "../server/scan/passive.js";
import { runActiveScan } from "../server/scan/active.js";
import { createChallenge, verifyOwnership } from "../server/ownership/proof.js";
import { addDomain, removeDomain, markProven, setActiveEligible, getEntry } from "../server/ownership/allowlist.js";
import { engage, release, isEngaged } from "../server/governance/killswitch.js";
import { addAlert } from "../server/dbarch/store.js";
import type { HttpResult, TlsResult } from "../server/scan/types.js";

type D = ReturnType<typeof freshDb>;
const NOW = "2026-12-31T10:00:00.000Z";
const http: HttpResult = { status: 200, headers: {}, setCookies: [] };
const tls: TlsResult = { protocol: "TLSv1.3", validTo: "2030-01-01T00:00:00Z", authorized: true };

async function prove(db: D, domain: string) {
  const { token } = createChallenge(db, domain, "op")!;
  await verifyOwnership(db, domain, "dns-txt", "op", { resolveTxt: async () => [[token]] });
}
/** Makes any audit_log insert with this action fail, to prove a surrounding transaction rolls back. */
function failAuditFor(db: D, action: string) {
  db.exec(`CREATE TEMP TRIGGER boom BEFORE INSERT ON audit_log WHEN NEW.action = '${action}'
    BEGIN SELECT RAISE(ABORT, 'injected audit failure'); END;`);
}
const count = (db: D, sql: string, ...a: unknown[]) => (db.prepare(sql).get(...a) as { n: number }).n;

describe("health host must match its report (migration 12)", () => {
  function report(db: D, host: string) {
    return Number(db.prepare(`INSERT INTO health_reports (host, created_at, text) VALUES (?, ?, 't')`).run(host, NOW).lastInsertRowid);
  }
  it("rejects a score or infra row whose host differs from its report", () => {
    const db = freshDb();
    const id = report(db, "a.com");
    expect(() =>
      db.prepare(`INSERT INTO health_scores (report_id, host, area, label, score, evidence, created_at) VALUES (?, 'b.com', 'x', 'x', 5, 'e', ?)`).run(id, NOW),
    ).toThrow(/host must match/);
    expect(() =>
      db.prepare(`INSERT INTO health_infra (report_id, host, key, label, value, created_at) VALUES (?, 'b.com', 'k', 'l', 'v', ?)`).run(id, NOW),
    ).toThrow(/host must match/);
    db.prepare(`INSERT INTO health_scores (report_id, host, area, label, score, evidence, created_at) VALUES (?, 'a.com', 'x', 'x', 5, 'e', ?)`).run(id, NOW);
    db.prepare(`INSERT INTO health_infra (report_id, host, key, label, value, created_at) VALUES (?, 'a.com', 'k', 'l', 'v', ?)`).run(id, NOW);
  });
});

describe("value rules (migration 12)", () => {
  it("rejects non-ISO stored dates and unknown ownership methods", () => {
    const db = freshDb();
    expect(() =>
      db.prepare(`INSERT INTO uptime_checks (host, ts, ok) VALUES ('a.com', '03/11/2026', 1)`).run(),
    ).toThrow(/ISO/);
    expect(() =>
      db.prepare(`INSERT INTO scans (id, target, mode, status, started_at) VALUES ('s', 'a.com', 'passive', 'running', 'yesterday')`).run(),
    ).toThrow(/ISO/);
    expect(() =>
      db.prepare(`INSERT INTO audit_log (ts, actor, action, decision) VALUES ('2026-12-31 10:00:00', 'a', 'x', 'info')`).run(),
    ).toThrow(/ISO/);
    expect(() => db.prepare(`UPDATE allowlist SET ownership_method = 'telepathy' WHERE domain = 'eendigo.com'`).run()).toThrow(/ownership_method/);
  });
  it("records the baseline migration time in ISO", () => {
    const db = freshDb();
    const r = db.prepare(`SELECT applied_at FROM schema_migrations WHERE version = 1`).get() as { applied_at: string };
    expect(r.applied_at).toMatch(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}/);
  });
});

describe("state and audit are written together", () => {
  it("scan start: a failed audit write leaves no running scan row (passive and active)", async () => {
    const db = freshDb();
    await prove(db, "eendigo.com");
    db.prepare(`UPDATE allowlist SET active_eligible = 1 WHERE domain = 'eendigo.com'`).run();
    failAuditFor(db, "scan.start");
    await expect(runPassiveScan(db, { actor: "op", target: "eendigo.com" }, { httpProbe: async () => http, tlsProbe: async () => tls })).rejects.toThrow(/injected/);
    await expect(runActiveScan(db, { actor: "op", target: "eendigo.com" })).rejects.toThrow(/injected/);
    expect(count(db, `SELECT count(*) n FROM scans`)).toBe(0);
  });
  it("scan completion: a failed audit write leaves the scan running with no findings", async () => {
    const db = freshDb();
    await prove(db, "eendigo.com");
    failAuditFor(db, "scan.complete");
    await expect(runPassiveScan(db, { actor: "op", target: "eendigo.com" }, { httpProbe: async () => http, tlsProbe: async () => tls })).rejects.toThrow(/injected/);
    expect(count(db, `SELECT count(*) n FROM findings`)).toBe(0);
    expect(count(db, `SELECT count(*) n FROM scans WHERE status = 'running'`)).toBe(1);
  });
  it("allowlist add / remove / prove / active flag roll back with their audit row", async () => {
    const db = freshDb();
    failAuditFor(db, "allowlist.add");
    expect(() => addDomain(db, "new-one.com", "op")).toThrow(/injected/);
    expect(getEntry(db, "new-one.com")).toBeNull();
    db.exec(`DROP TRIGGER boom`);

    failAuditFor(db, "allowlist.remove");
    expect(() => removeDomain(db, "eendigo.com", "op")).toThrow(/injected/);
    expect(getEntry(db, "eendigo.com")).not.toBeNull();
    db.exec(`DROP TRIGGER boom`);

    failAuditFor(db, "ownership.proven");
    expect(() => markProven(db, "eendigo.com", "dns-txt", "op")).toThrow(/injected/);
    expect(getEntry(db, "eendigo.com")!.ownershipProven).toBe(false);
    db.exec(`DROP TRIGGER boom`);

    markProven(db, "eendigo.com", "dns-txt", "op");
    failAuditFor(db, "allowlist.set_active_eligible");
    expect(() => setActiveEligible(db, "eendigo.com", true, "op")).toThrow(/injected/);
    expect(getEntry(db, "eendigo.com")!.activeEligible).toBe(false);
  });
  it("kill switch release does not take effect if its audit row cannot be written", () => {
    const db = freshDb();
    engage(db, "op");
    failAuditFor(db, "kill_switch.release");
    expect(() => release(db, "op")).toThrow(/injected/);
    expect(isEngaged(db)).toBe(true);
  });
  it("dbarch alert row rolls back with its audit row", () => {
    const db = freshDb();
    failAuditFor(db, "dbarch.alert.x");
    expect(() => addAlert(db, { app: "a" as never, scanId: null, kind: "x", severity: "P1", message: "m" }, NOW)).toThrow(/injected/);
    expect(count(db, `SELECT count(*) n FROM dbarch_alerts`)).toBe(0);
  });
});

describe("one scan per target (no check-then-act race)", () => {
  it("two concurrent starts for one target: exactly one runs, the other is denied", async () => {
    const db = freshDb();
    await prove(db, "eendigo.com");
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    const slow = { httpProbe: async () => { await gate; return http; }, tlsProbe: async () => tls };
    const a = runPassiveScan(db, { actor: "op", target: "eendigo.com" }, slow);
    const b = runPassiveScan(db, { actor: "op", target: "eendigo.com" }, slow);
    const bRes = await b; // b is denied immediately; a is still blocked on the gate
    expect(bRes.status).toBe("denied");
    expect(bRes.reason).toMatch(/already running/);
    expect(count(db, `SELECT count(*) n FROM scans WHERE target = 'eendigo.com' AND status = 'running'`)).toBe(1);
    release();
    expect((await a).status).toBe("completed");
  });
  it("a passive and an active start racing for one target: exactly one runs", async () => {
    const db = freshDb();
    await prove(db, "eendigo.com");
    db.prepare(`UPDATE allowlist SET active_eligible = 1 WHERE domain = 'eendigo.com'`).run();
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    const a = runPassiveScan(db, { actor: "op", target: "eendigo.com" }, { httpProbe: async () => { await gate; return http; }, tlsProbe: async () => tls });
    const b = await runActiveScan(db, { actor: "op", target: "eendigo.com" });
    expect(b.status).toBe("denied");
    release();
    await a;
  });
  it("kill switch engaged between two starts denies the second", async () => {
    const db = freshDb();
    await prove(db, "eendigo.com");
    await runPassiveScan(db, { actor: "op", target: "eendigo.com" }, { httpProbe: async () => http, tlsProbe: async () => tls });
    engage(db, "op");
    const r = await runPassiveScan(db, { actor: "op", target: "eendigo.com" }, { httpProbe: async () => http, tlsProbe: async () => tls });
    expect(r.status).toBe("denied");
  });
});
