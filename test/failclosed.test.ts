import { describe, it, expect } from "vitest";
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import request from "supertest";
import { freshDb } from "./helpers.js";
import { requestApproval } from "../server/governance/policy.js";
import { runPassiveScan, getFindings } from "../server/scan/passive.js";
import { runActiveScan, loginPathSchema } from "../server/scan/active.js";
import { createChallenge, verifyOwnership } from "../server/ownership/proof.js";
import { setActiveEligible } from "../server/ownership/allowlist.js";
import { MAX_FINDING_DETAIL } from "../server/scan/checks.js";
import { listAudit } from "../server/audit/log.js";
import { openDb } from "../server/db.js";
import { createApp } from "../server/app.js";
import type { DB } from "../server/db.js";
import type { HttpResult, TlsResult } from "../server/scan/types.js";

async function prove(db: DB, domain: string) {
  const { token } = createChallenge(db, domain, "op")!;
  await verifyOwnership(db, domain, "dns-txt", "op", { resolveTxt: async () => [[token]] });
}

const goodTls: TlsResult = { protocol: "TLSv1.3", validTo: "2035-01-01T00:00:00Z", authorized: true };
const goodDns = { txt: ["v=spf1 -all"], dmarcTxt: ["v=DMARC1; p=reject"], caa: ["issue letsencrypt.org"] };

/** A DB handle whose prepare() always throws, simulating a broken database. */
function brokenDb(real: DB): DB {
  return new Proxy(real, {
    get(target, prop, recv) {
      if (prop === "prepare" || prop === "transaction" || prop === "exec") {
        return () => {
          throw new Error("simulated db failure");
        };
      }
      return Reflect.get(target, prop, recv);
    },
  }) as DB;
}

describe("policy engine fails closed on internal errors", () => {
  it("denies when every database call throws (audit logging also fails)", async () => {
    const real = freshDb();
    await prove(real, "eendigo.com");
    const d = requestApproval(brokenDb(real), { actor: "op", target: "eendigo.com", mode: "passive" });
    expect(d.allowed).toBe(false);
    expect(d.reason).toMatch(/failed closed/);
    expect(d.effectiveLimits).toBeUndefined();
  });

  it("denies and audits when only the policy lookup throws", async () => {
    const real = freshDb();
    await prove(real, "eendigo.com");
    let throwNext = true;
    const flaky = new Proxy(real, {
      get(target, prop, recv) {
        if (prop === "prepare") {
          return (sql: string) => {
            if (throwNext && /allowlist/i.test(sql)) {
              throwNext = false;
              throw new Error("boom");
            }
            return target.prepare(sql);
          };
        }
        return Reflect.get(target, prop, recv);
      },
    }) as DB;
    const d = requestApproval(flaky, { actor: "op", target: "eendigo.com", mode: "passive" });
    expect(d.allowed).toBe(false);
    expect(listAudit(real, 20).some((a) => a.decision === "deny" && /policy engine error/.test(a.reason ?? ""))).toBe(true);
  });

  it("runs no probe when the engine errors", async () => {
    const real = freshDb();
    await prove(real, "eendigo.com");
    let probes = 0;
    const count = async (): Promise<HttpResult> => {
      probes++;
      return { status: 200, headers: {}, setCookies: [] };
    };
    const p = await runPassiveScan(brokenDb(real), { actor: "op", target: "eendigo.com" }, {
      httpProbe: count,
      tlsProbe: async () => {
        probes++;
        return goodTls;
      },
    });
    expect(p.status).toBe("denied");
    const a = await runActiveScan(brokenDb(real), { actor: "op", target: "eendigo.com" }, {
      httpProbe: count,
      dnsProbe: async () => {
        probes++;
        return goodDns;
      },
    });
    expect(a.status).toBe("denied");
    expect(probes).toBe(0);
  });
});

function walk(dir: string, out: string[] = []): string[] {
  for (const name of readdirSync(dir)) {
    const p = join(dir, name);
    if (statSync(p).isDirectory()) walk(p, out);
    else if (p.endsWith(".ts")) out.push(p);
  }
  return out;
}

describe("every network-probe caller is behind the policy gate", () => {
  it("each module that uses a probe also calls requestApproval/requestOwnerEndpointApproval", () => {
    const probeUse = /\b(httpProbe|authProbe|tlsProbe|dnsProbe)\b/;
    const gate = /\b(requestApproval|requestOwnerEndpointApproval)\s*\(/;
    const offenders: string[] = [];
    const callers: string[] = [];
    for (const file of walk("server")) {
      if (file.endsWith(join("scan", "probes.ts"))) continue; // the definitions
      const src = readFileSync(file, "utf8");
      if (!probeUse.test(src)) continue;
      callers.push(file);
      if (!gate.test(src)) offenders.push(file);
    }
    // Guard against the scan silently matching nothing.
    expect(callers.length).toBeGreaterThanOrEqual(3);
    expect(offenders).toEqual([]);
  });
});

describe("passive and active scans respect their caps", () => {
  it("passive scan sends no more requests than the approved total", async () => {
    const db = freshDb();
    await prove(db, "eendigo.com");
    let n = 0;
    const r = await runPassiveScan(db, { actor: "op", target: "eendigo.com" }, {
      httpProbe: async () => {
        n++;
        return { status: 200, headers: {}, setCookies: [] };
      },
      tlsProbe: async () => {
        n++;
        return goodTls;
      },
    });
    expect(r.status).toBe("completed");
    const limits = requestApproval(db, { actor: "op", target: "eendigo.com", mode: "passive" }).effectiveLimits!;
    expect(n).toBeLessThanOrEqual(limits.maxTotalRequests);
  });

  it("active scan paces every request at maxRequestsPerSecond and stays within maxTotalRequests", async () => {
    const db = freshDb();
    await prove(db, "eendigo.com");
    setActiveEligible(db, "eendigo.com", true, "op");
    const limits = requestApproval(db, { actor: "op", target: "eendigo.com", mode: "active" }).effectiveLimits!;
    let sent = 0;
    const gaps: number[] = [];
    const tick = <T,>(v: T) => async () => {
      sent++;
      return v;
    };
    await runActiveScan(db, { actor: "op", target: "eendigo.com", loginPath: "/login" }, {
      httpProbe: async () => {
        sent++;
        return { status: 404, headers: {}, setCookies: [] };
      },
      tlsProbe: tick(goodTls),
      dnsProbe: tick(goodDns),
      authProbe: tick({ status: 401, rateLimited: false }),
      sleep: async (ms: number) => {
        gaps.push(ms);
      },
    });
    expect(gaps.length).toBeGreaterThan(0);
    for (const g of gaps) expect(g).toBeGreaterThanOrEqual(Math.ceil(1000 / limits.maxRequestsPerSecond));
    expect(sent).toBeLessThanOrEqual(limits.maxTotalRequests);
  });

  it("caps finding detail text, including target-controlled header values, before storing", async () => {
    const db = freshDb();
    await prove(db, "eendigo.com");
    const huge = "X".repeat(20_000);
    const r = await runPassiveScan(db, { actor: "op", target: "eendigo.com" }, {
      httpProbe: async () => ({ status: 200, headers: { "x-frame-options": huge }, setCookies: [] }),
      tlsProbe: async () => ({ ...goodTls, authorized: false, authorizationError: huge }),
    });
    expect(r.status).toBe("completed");
    const stored = getFindings(db, r.scanId!);
    expect(stored.length).toBeGreaterThan(0);
    for (const f of [...stored, ...r.findings]) {
      expect(f.detail.length).toBeLessThanOrEqual(MAX_FINDING_DETAIL);
      expect(f.title.length).toBeLessThanOrEqual(MAX_FINDING_DETAIL);
    }
    expect(stored.some((f) => f.code === "xfo-invalid-value")).toBe(true);
  });
});

describe("active loginPath validation", () => {
  const ok = ["/login", "/api/v1/auth/login", "/wp-login.php?x=1"];
  const bad = [
    "login",
    "",
    "https://evil.example/login",
    "//evil.example/login",
    "/a b",
    "/a\tb",
    "/a\r\nHost: evil",
    "/a\u0000b",
    "/a\\b",
    "/" + "a".repeat(200),
  ];
  for (const p of ok) it(`accepts ${JSON.stringify(p)}`, () => expect(loginPathSchema.safeParse(p).success).toBe(true));
  for (const p of bad) it(`rejects ${JSON.stringify(p).slice(0, 40)}`, () => expect(loginPathSchema.safeParse(p).success).toBe(false));

  it("runActiveScan denies an invalid loginPath and sends no probe", async () => {
    const db = freshDb();
    await prove(db, "eendigo.com");
    setActiveEligible(db, "eendigo.com", true, "op");
    let sent = 0;
    const r = await runActiveScan(db, { actor: "op", target: "eendigo.com", loginPath: "https://evil.example/x" }, {
      httpProbe: async () => {
        sent++;
        return { status: 404, headers: {}, setCookies: [] };
      },
      authProbe: async () => {
        sent++;
        return { status: 401, rateLimited: false };
      },
      sleep: async () => {},
    });
    expect(r.status).toBe("denied");
    expect(sent).toBe(0);
  });

  it("POST /api/scan/active returns 400 for an invalid loginPath", async () => {
    const app = createApp(openDb(":memory:"), { apiToken: "t" });
    const res = await request(app)
      .post("/api/scan/active")
      .set({ authorization: "Bearer t" })
      .send({ target: "eendigo.com", loginPath: "https://evil.example/x" });
    expect(res.status).toBe(400);
  });
});
