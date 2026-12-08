import { describe, it, expect } from "vitest";
import { freshDb } from "./helpers.js";
import { sweepStaleScans } from "../server/scan/sweep.js";
import { HARD_CAPS } from "../server/governance/limits.js";

describe("stale scan sweep", () => {
  it("aborts only old running scans and leaves recent ones alone", () => {
    const db = freshDb();
    const now = Date.now();
    const old = new Date(now - HARD_CAPS.maxRuntimeMs - 10 * 60_000).toISOString();
    const recent = new Date(now - 60_000).toISOString();
    const ins = db.prepare(`INSERT INTO scans (id, target, mode, status, started_at) VALUES (?, 'a.example', 'active', ?, ?)`);
    ins.run("old", "running", old);
    ins.run("new", "running", recent);
    ins.run("done", "completed", old);
    expect(sweepStaleScans(db, now)).toBe(1);
    const st = (id: string) => (db.prepare(`SELECT status FROM scans WHERE id = ?`).get(id) as { status: string }).status;
    expect(st("old")).toBe("aborted");
    expect(st("new")).toBe("running");
    expect(st("done")).toBe("completed");
    expect(sweepStaleScans(db, now)).toBe(0);
  });
});
