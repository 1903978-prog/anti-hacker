import { z } from "zod";
import { randomUUID } from "node:crypto";
import type { DB } from "../db.js";
import { requestApproval } from "../governance/policy.js";
import { isEngaged } from "../governance/killswitch.js";
import { appendAudit } from "../audit/log.js";
import {
  SENSITIVE_PATHS,
  analyzeExposure,
  analyzeAuthLockout,
  analyzeHeaders,
  analyzeCookies,
  analyzeTls,
  analyzeHttpRedirect,
  analyzeHttpMethods,
  analyzeDns,
  capFinding,
} from "./checks.js";
import {
  httpProbe as realHttp,
  tlsProbe as realTls,
  authProbe as realAuth,
  dnsProbe as realDns,
} from "./probes.js";
import type { AuthAttemptResult, AuthProbe, DnsProbe, Finding, HttpProbe, TlsProbe } from "./types.js";
import type { ScanResult } from "./passive.js";

/** Hard ceiling on failed-login probes, regardless of the request budget. */
const MAX_LOGIN_ATTEMPTS = 5;

export interface ActiveScanDeps {
  httpProbe?: HttpProbe;
  tlsProbe?: TlsProbe;
  authProbe?: AuthProbe;
  dnsProbe?: DnsProbe;
  /** Delay between requests (rate limiting); injectable so tests don't wait. */
  sleep?: (ms: number) => Promise<void>;
  /** Monotonic clock in ms; injectable for deterministic runtime-budget tests. */
  now?: () => number;
}

const defaultSleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

/**
 * Runs the gentlest active scan: non-destructive, read-only probing for a few
 * commonly-leaked paths and misconfigurations on an allowlisted, ownership-
 * proven, ACTIVE-ELIGIBLE target.
 *
 * Governance first: the policy engine is asked for approval with mode="active"
 * BEFORE anything runs. Active mode is denied unless the domain is explicitly
 * marked active-eligible (which itself requires proven ownership), so this
 * cannot run against a target that only cleared passive scanning.
 *
 * Safety properties upheld here:
 *  - every request is a GET (zero data-mutating operations);
 *  - requests are throttled to the approved max requests/second and capped at
 *    the approved max total requests and runtime budget;
 *  - the kill switch is honored before each request, not just at the start;
 *  - exposure is judged from HTTP status only — response bodies are never read
 *    or retained, so findings record that a weakness exists, never the data;
 *  - a catch-all server (2xx for unknown paths) short-circuits the path checks
 *    to avoid false positives.
 */
/**
 * Login path for the lockout check: an absolute path only (leading "/", no scheme, host,
 * whitespace, backslash or control characters), at most 200 characters, never "//...".
 */
export const loginPathSchema = z
  .string()
  .max(200)
  .regex(/^\/(?!\/)\S*$/, "loginPath must be a path starting with '/'")
  .refine((p) => !p.includes("\\") && ![...p].some((c) => c.charCodeAt(0) < 0x20 || c.charCodeAt(0) === 0x7f), {
    message: "loginPath contains forbidden characters",
  });

export async function runActiveScan(
  db: DB,
  req: { actor: string; target: string; loginPath?: string },
  deps: ActiveScanDeps = {},
): Promise<ScanResult> {
  if (req.loginPath !== undefined && !loginPathSchema.safeParse(req.loginPath).success) {
    return { scanId: null, status: "denied", reason: "invalid loginPath", findings: [] };
  }
  const decision = requestApproval(db, { actor: req.actor, target: req.target, mode: "active" });
  if (!decision.allowed || !decision.host) {
    return { scanId: null, status: "denied", reason: decision.reason, findings: [] };
  }

  const host = decision.host;
  const limits = decision.effectiveLimits!;
  const scanId = randomUUID();
  const startedAt = new Date().toISOString();

  // One transaction: a running scan row never exists without its scan.start audit row.
  db.transaction(() => {
    db.prepare(
      `INSERT INTO scans (id, target, mode, status, started_at) VALUES (?, ?, 'active', 'running', ?)`,
    ).run(scanId, host, startedAt);
    appendAudit(db, {
      actor: req.actor,
      action: "scan.start",
      target: host,
      mode: "active",
      decision: "info",
      detail: { scanId },
    });
  })();

  const httpProbe = deps.httpProbe ?? realHttp;
  const tlsProbe = deps.tlsProbe ?? realTls;
  const authProbe = deps.authProbe ?? realAuth;
  const dnsProbe = deps.dnsProbe ?? realDns;
  const sleep = deps.sleep ?? defaultSleep;
  const now = deps.now ?? (() => Date.now());

  // Defense in depth: honor the kill switch even after approval.
  if (isEngaged(db)) {
    return abort(db, scanId, req.actor, host, "kill switch engaged mid-scan");
  }

  const findings: Finding[] = [];
  const startedMs = now();
  const minGapMs = Math.ceil(1000 / limits.maxRequestsPerSecond);
  let sent = 0;

  const withinBudget = () => now() - startedMs < limits.maxRuntimeMs;
  // One request never waits longer than 10 s, nor past what is left of the scan's
  // runtime budget (the old value was the whole budget, so one slow request could
  // let a scan run far past its cap).
  const reqTimeout = () => Math.max(1000, Math.min(10_000, limits.maxRuntimeMs - (now() - startedMs)));
  const canSend = () => sent < limits.maxTotalRequests && withinBudget();

  try {
    // Baseline: a server that returns 2xx for a random unknown path is a
    // catch-all; status-based path checks would be meaningless, so skip them.
    if (!canSend()) {
      return abort(db, scanId, req.actor, host, "request/runtime budget exhausted before any probe");
    }
    const noisePath = `/secval-probe-${randomUUID().slice(0, 8)}`;
    const baseline = await httpProbe(`https://${host}${noisePath}`, reqTimeout());
    sent++;

    if (baseline.status >= 200 && baseline.status < 300) {
      findings.push({
        severity: "info",
        code: "exposed-check-inconclusive",
        title: "Path checks inconclusive",
        detail:
          "The server returns success for unknown paths (catch-all), so missing-file checks were skipped to avoid false positives.",
      });
    } else {
      for (const p of SENSITIVE_PATHS) {
        if (isEngaged(db)) {
          return abort(db, scanId, req.actor, host, "kill switch engaged mid-scan");
        }
        if (!canSend()) break;
        await sleep(minGapMs); // rate limit
        if (!canSend()) break; // budget may have run out while waiting
        const res = await httpProbe(`https://${host}${p.path}`, reqTimeout());
        sent++;
        const f = analyzeExposure(p, res.status);
        if (f) findings.push(f);
      }
    }

    // Homepage security posture: headers, cookies, and TLS (the same analysis
    // the passive scanner runs), folded in so one active run is comprehensive.
    if (isEngaged(db)) return abort(db, scanId, req.actor, host, "kill switch engaged mid-scan");
    if (canSend()) {
      await sleep(minGapMs);
      if (canSend()) {
        const home = await httpProbe(`https://${host}/`, reqTimeout());
        sent++;
        findings.push(...analyzeHeaders(home), ...analyzeCookies(home.setCookies));
      }
    }
    if (canSend()) {
      const tlsResult = await tlsProbe(host, reqTimeout());
      sent++;
      findings.push(...analyzeTls(tlsResult));
    }

    // Plain-HTTP handling: is content served over HTTP without an HTTPS upgrade?
    if (isEngaged(db)) return abort(db, scanId, req.actor, host, "kill switch engaged mid-scan");
    if (canSend()) {
      await sleep(minGapMs);
      if (canSend()) {
        const httpResult = await httpProbe(`http://${host}/`, reqTimeout());
        sent++;
        const f = analyzeHttpRedirect(httpResult);
        if (f) findings.push(f);
      }
    }

    // Risky HTTP methods advertised via OPTIONS (OPTIONS is read-only/safe).
    if (isEngaged(db)) return abort(db, scanId, req.actor, host, "kill switch engaged mid-scan");
    if (canSend()) {
      await sleep(minGapMs);
      if (canSend()) {
        const opt = await httpProbe(`https://${host}/`, reqTimeout(), "OPTIONS");
        sent++;
        findings.push(...analyzeHttpMethods(opt.headers["allow"]));
      }
    }

    // Email/domain security records (read-only DNS; does not touch the target's
    // web server, so it is not counted against the HTTP request budget).
    if (isEngaged(db)) return abort(db, scanId, req.actor, host, "kill switch engaged mid-scan");
    if (withinBudget()) {
      const dns = await dnsProbe(host);
      findings.push(...analyzeDns(dns));
    }

    // Optional login-hardening check: a few deliberately-failed logins with
    // random, invalid, single-use credentials (never a real account, never
    // enumeration) to see whether the endpoint throttles or locks out. Judged
    // from status/throttling signals only; stops early on throttling so we are
    // never the cause of a lockout beyond the first signal.
    if (req.loginPath) {
      const loginUrl = `https://${host}${req.loginPath.startsWith("/") ? "" : "/"}${req.loginPath}`;
      const attempts: AuthAttemptResult[] = [];
      for (let i = 0; i < MAX_LOGIN_ATTEMPTS; i++) {
        if (isEngaged(db)) {
          return abort(db, scanId, req.actor, host, "kill switch engaged mid-scan");
        }
        if (!canSend()) break;
        await sleep(minGapMs); // rate limit
        if (!canSend()) break;
        const attempt = await authProbe(loginUrl, reqTimeout());
        sent++;
        attempts.push(attempt);
        // Protection already proven; do not keep hammering the endpoint.
        if (attempt.rateLimited) break;
      }
      findings.push(...analyzeAuthLockout(attempts));
    }
  } catch (err) {
    return abort(db, scanId, req.actor, host, `scan error: ${(err as Error).message}`);
  }

  // Retain only findings; cap the number kept to respect the retention limit.
  const maxFindings = Math.max(1, Math.floor(limits.maxRetainedBytes / 512));
  const kept = findings.slice(0, maxFindings).map(capFinding);

  const insert = db.prepare(
    `INSERT INTO findings (scan_id, severity, code, title, detail, created_at)
     VALUES (?, ?, ?, ?, ?, ?)`,
  );
  const finishedAt = new Date().toISOString();
  const tx = db.transaction(() => {
    for (const f of kept) insert.run(scanId, f.severity, f.code, f.title, f.detail, finishedAt);
    db.prepare(
      `UPDATE scans SET status = 'completed', finished_at = ?, findings_count = ? WHERE id = ?`,
    ).run(finishedAt, kept.length, scanId);
    appendAudit(db, {
      actor: req.actor,
      action: "scan.complete",
      target: host,
      mode: "active",
      decision: "info",
      detail: { scanId, findings: kept.length, requests: sent },
    });
  });
  tx();

  return { scanId, status: "completed", host, findings: kept };
}

function abort(db: DB, scanId: string, actor: string, host: string, reason: string): ScanResult {
  db.transaction(() => {
    db.prepare(`UPDATE scans SET status = 'aborted', finished_at = ? WHERE id = ?`).run(
      new Date().toISOString(),
      scanId,
    );
    appendAudit(db, {
      actor,
      action: "scan.abort",
      target: host,
      mode: "active",
      decision: "deny",
      reason,
      detail: { scanId },
    });
  })();
  return { scanId, status: "aborted", reason, host, findings: [] };
}
