/**
 * Measures startup and request times on a fresh database and on a seeded one
 * (default about 55 MB). Local only: it uses throw-away files under the OS temp
 * folder, binds 127.0.0.1 on a random port, and never touches data/ or a network.
 * Run: npx tsx scripts/perf-measure.ts [seedMegabytes]
 */
import { mkdtempSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AddressInfo } from "node:net";
import { openDb } from "../server/db.js";
import { createApp } from "../server/app.js";
import { refreshIntegrity } from "../server/integrity.js";

const TOKEN = "perf-token";
const MB = Number(process.argv[2] ?? 55);
const ms = (t0: bigint) => Number(process.hrtime.bigint() - t0) / 1e6;

async function measure(label: string, dbPath: string) {
  const t0 = process.hrtime.bigint();
  const db = openDb(dbPath);
  const tDb = ms(t0);
  // server/index.ts runs this at start (startIntegrityWatch), so it counts as startup.
  const tInt = process.hrtime.bigint();
  refreshIntegrity(db);
  const integrity = ms(tInt);
  const app = createApp(db, { apiToken: TOKEN });
  const server = await new Promise<import("node:http").Server>((ok) => {
    const s = app.listen(0, "127.0.0.1", () => ok(s));
  });
  const startup = ms(t0);
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const headers = { authorization: `Bearer ${TOKEN}` };
  const out: Record<string, { first: number; warmMedian: number }> = {};
  for (const path of ["/health", "/health/store", "/api/dashboard", "/api/eees", "/api/audit", "/api/scans", "/app.js"]) {
    const t = process.hrtime.bigint();
    await (await fetch(base + path, { headers })).arrayBuffer();
    const first = ms(t);
    const warm: number[] = [];
    for (let i = 0; i < 15; i++) {
      const w = process.hrtime.bigint();
      await (await fetch(base + path, { headers })).arrayBuffer();
      warm.push(ms(w));
    }
    warm.sort((a, b) => a - b);
    out[path] = { first: Math.round(first * 10) / 10, warmMedian: Math.round(warm[7]! * 10) / 10 };
  }
  console.log(`\n== ${label} (${(statSync(dbPath).size / 1048576).toFixed(1)} MB file) ==`);
  console.log(`open+migrate db: ${tDb.toFixed(1)} ms, createApp+listen: ${(startup - tDb).toFixed(1)} ms, startup total: ${startup.toFixed(1)} ms (of which startup integrity check: ${integrity.toFixed(1)} ms)`);
  console.table(out);
  await new Promise((r) => server.close(r));
  db.close();
}

const dir = mkdtempSync(join(tmpdir(), "secval-perf-"));
try {
  await measure("fresh database", join(dir, "fresh.sqlite"));

  const seeded = join(dir, "seeded.sqlite");
  const db = openDb(seeded);
  const ins = db.prepare(
    "INSERT INTO audit_log (ts, actor, action, target, mode, decision, reason, detail) VALUES (?, 'perf', 'perf.seed', ?, 'passive', 'allow', 'seed', ?)",
  );
  const filler = JSON.stringify({ note: "x".repeat(400) });
  let n = 0;
  while (statSync(seeded).size < MB * 1048576) {
    db.transaction(() => {
      for (let i = 0; i < 10000; i++, n++) ins.run(new Date(1.7e12 + n * 1000).toISOString(), `h${n % 7}.example`, filler);
    })();
    db.pragma("wal_checkpoint(TRUNCATE)");
  }
  console.log(`\nseeded ${n} audit rows`);
  db.close();
  await measure("seeded database", seeded);
} finally {
  rmSync(dir, { recursive: true, force: true });
}
