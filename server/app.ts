import compression from "compression";
import express, { type Express, type Request, type Response } from "express";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";
import { z } from "zod";
import type { DB } from "./db.js";
import {
  addDomain,
  getEntry,
  listAllowlist,
  removeDomain,
  seedAllowlist,
  setActiveEligible,
} from "./ownership/allowlist.js";
import { createChallenge, verifyOwnership, type ProofMethod } from "./ownership/proof.js";
import { appendAudit, listAudit } from "./audit/log.js";
import { engage, isEngaged, release } from "./governance/killswitch.js";
import { requestApproval, requestOwnerEndpointApproval, type ScanMode } from "./governance/policy.js";
import { getFindings, listScans, runPassiveScan } from "./scan/passive.js";
import { runActiveScan, loginPathSchema } from "./scan/active.js";
import { checkReport } from "./scan/catalogue.js";
import { apiAuth, failedAuthLimiter, parseAppTokens, noStore, rateLimit, revokeAllSessions, securityHeaders, sessionRoutes } from "./middleware.js";
import { dashboard } from "./health/score.js";
import { dashboardHosts, guessApp, listEstimates, saveReport } from "./health/report.js";
import { checkAllUptime } from "./health/uptime.js";
import { checkAllDatabases } from "./health/dbcheck.js";
import { measurementStatus } from "./health/measurement.js";
import { allUsage } from "./usage/providers.js";
import { loadCompliance } from "./aeos/compliance.js";
import { loadRelationships } from "./health/relationships.js";
import { previewDigest } from "./notify/daily.js";
import { AVAILABILITY_NOTE as lenovoAvailability, STALE_AFTER_SECONDS as lenovoStale, matrix as lenovoMatrix, refreshNow as lenovoRefreshNow, summaryText as lenovoSummary } from "./lenovo/monitor.js";
import { handleChat, type ChatFetch } from "./lenovo/chat.js";
import { lenovoForHost, lenovoOverview, questionOverview, refreshPassive, runLenovoChecks, runQuestionTests, type LenovoFetch } from "./lenovo/check.js";

export interface AppOptions {
  /** Secret token required for every API request (bearer header or sign-in cookie). */
  apiToken?: string;
  /** Render API caller; tests hand in canned answers. */
  renderFetch?: RenderFetcher;
  /** Environment for the Render rollback (defaults to process.env). */
  renderEnv?: Record<string, string | undefined>;
  /** Lenovo check: environment and network caller (tests hand in fakes). */
  lenovoEnv?: Record<string, string | undefined>;
  lenovoFetch?: LenovoFetch;
  /** Lenovo chat: network caller (tests hand in a fake). */
  lenovoChatFetch?: ChatFetch;
  /** Per-app write-only tokens "app=token,..." (defaults to SECVAL_QUALITY_TOKENS). */
  qualityTokens?: string;
  /** AEOS compliance file (defaults to reports/aeos-compliance.json); tests hand in their own. */
  aeosFile?: string;
  /** Relationship register (defaults to reports/db-relationships.json); tests hand in their own. */
  relationshipsFile?: string;
  /** EEES folder (defaults to eees/ in the repository); tests hand in their own. */
  eeesDir?: string;
  /** Database scorecard: connector, env and clock (tests hand in fakes). */
  dbarch?: DbarchDeps;
  /** Delivery ledger: GitHub caller, env and clock (tests hand in fakes). */
  delivery?: DeliveryDeps;
  /** "Reconnect Dropbox": environment and Dropbox token caller (tests hand in fakes). */
  dropboxEnv?: Record<string, string | undefined>;
  dropboxTokenFetch?: Parameters<typeof finishReconnect>[3];
  /** Clock for the 30-day sign-in (tests pass a fake one). */
  now?: () => number;
  /** Where request log lines go (tests hand in a collector; default is stdout, silent under vitest). */
  logSink?: LogSink;
}
import { DEFAULT_WEEKLY, getLastRun, runWeeklySweep } from "./schedule/weekly.js";
import { backupMode, backupStatus, runRestoreDrill } from "./backup/drill.js";
import { runSecondCopy, secondCopyMode, secondCopyStatus } from "./backup/secondCopy.js";
import { dropboxStatus } from "./backup/dropbox.js";
import { CALLBACK_PATH, finishReconnect, lastReconnect, loadStoredToken, startReconnect } from "./backup/dropboxConnect.js";
import { lastIntegrity, refreshIntegrity } from "./integrity.js";
import { bigBodyBypass, qualityRoutes } from "./quality/routes.js";
import { dbarchRoutes, defaultDeps as dbarchDefaultDeps } from "./dbarch/routes.js";
import { runAll as dbarchRunAll, type Deps as DbarchDeps } from "./dbarch/engine.js";
import { listDeploys, rollbackTo, type RenderFetcher } from "./deploy/rollback.js";
import { eeesView } from "./eees/registry.js";
import { getDelivery, tokenFrom, type DeliveryDeps } from "./delivery/ledger.js";
import { getHistory } from "./delivery/history.js";
import { trustProxy } from "./util/publicHost.js";
import { requestLogger, type LogSink } from "./util/log.js";

// Until a real auth layer exists, the actor is a fixed operator identity.
// Every governance action is still attributed in the audit trail.
const ACTOR = "operator";

/**
 * Builds the Express app. During Phase 1 the only scan-facing endpoint is a
 * dry-run that asks the policy engine for approval and runs nothing — it
 * exists to prove the gate is wired in. No real scanning capability exists
 * yet (Phase 2).
 */
export function createApp(db: DB, options: AppOptions = {}): Express {
  seedAllowlist(db);
  const apiToken = options.apiToken ?? process.env.SECVAL_API_TOKEN;

  const app = express();
  app.disable("x-powered-by");
  // The direct peer plus the platform's internal hops: req.ip is the rightmost PUBLIC address in
  // X-Forwarded-For, which the platform appended. A caller cannot rotate fake values to dodge the rate
  // limit, and visitors do not all share one internal proxy address (see trustProxy).
  app.set("trust proxy", trustProxy);
  app.use(requestLogger(options.logSink ?? (process.env.VITEST ? () => {} : undefined)));
  app.use(securityHeaders());
  // Smaller pages and scripts: the first visit after a cold start is the slow one.
  app.use(compression());
  app.use(bigBodyBypass(express.json({ limit: "32kb" })));

  // Control-plane protection: rate limit all API traffic, and require a bearer
  // token for every API request, reads included (scans, allowlist, audit, …).
  app.use("/api", rateLimit({ windowMs: 60_000, max: 240 }));
  app.use("/api", noStore());
  const wrongTokens = failedAuthLimiter({ windowMs: 60_000, max: 10 });
  const sessionDeps = { db, now: options.now };
  app.use("/api", sessionRoutes(apiToken, wrongTokens, sessionDeps));
  // Apps send data quality checks with their own write-only token
  // (SECVAL_QUALITY_TOKENS="app=token,..."): it opens POST /api/quality/validate
  // for that app's data and nothing else.
  const appTokens = parseAppTokens(options.qualityTokens ?? process.env.SECVAL_QUALITY_TOKENS);
  app.use("/api", apiAuth(apiToken, wrongTokens, appTokens, sessionDeps));
  // Security sign-out: ends every browser sign-in at once (this one included).
  app.post("/api/session/end-all", (_req, res) => {
    revokeAllSessions(db, (options.now ?? Date.now)());
    res.setHeader("Set-Cookie", "secval_session=; Path=/api; HttpOnly; Secure; SameSite=Strict; Max-Age=0");
    res.json({ signedIn: false, allEnded: true });
  });

  // Public liveness check (for the uptime pinger): always 200 while the
  // server runs. `store` is the last integrity check of the database (yes/no
  // and counts only, never data).
  app.get("/health", (_req, res) => {
    const s = lastIntegrity(db);
    res.json({
      ok: true,
      killSwitch: isEngaged(db) ? "engaged" : "released",
      store: { ok: s.ok, checkedAt: s.at, schemaVersion: s.schemaVersion, brokenLinks: s.brokenLinks, auditChainOk: s.auditChainOk },
      measurement: measurementStatus(db),
    });
  });

  // "Reconnect Dropbox": Dropbox sends the owner back here. Public on purpose: the login cookie is
  // SameSite=Strict, so the browser does not send it on a redirect from dropbox.com. The one-time
  // state made by the logged-in start (POST /api/backup/dropbox/reconnect) is the check instead.
  const dropboxEnv = options.dropboxEnv ?? process.env;
  loadStoredToken(db, dropboxEnv);
  app.get(CALLBACK_PATH, rateLimit({ windowMs: 60_000, max: 20 }), async (req, res) => {
    const r = await finishReconnect(db, { code: req.query.code, state: req.query.state, error: req.query.error }, dropboxEnv, options.dropboxTokenFetch);
    res.redirect(303, `/?dropbox=${r.ok ? "connected" : "failed"}#backup`);
  });

  // Store check for a monitor: 200 when the database is intact, 503 when not.
  // Re-runs the check at most once a minute (read-only), so a flood of
  // requests cannot keep the store busy.
  app.get("/health/store", (_req, res) => {
    const prev = lastIntegrity(db);
    const s = Date.now() - Date.parse(prev.at) > 60_000 ? refreshIntegrity(db) : prev;
    res.status(s.ok ? 200 : 503).json(s);
  });

  qualityRoutes(app, db);
  const dbarchDeps = options.dbarch ?? dbarchDefaultDeps();
  dbarchRoutes(app, db, dbarchDeps);

  // --- Allowlist management -------------------------------------------------
  app.get("/api/allowlist", (_req, res) => {
    res.json(listAllowlist(db));
  });

  app.post("/api/allowlist", (req, res) => {
    const body = z.object({ domain: z.string(), notes: z.string().optional() }).safeParse(req.body);
    if (!body.success) return badRequest(res, body.error.message);
    const host = addDomain(db, body.data.domain, ACTOR, body.data.notes);
    if (!host) return badRequest(res, "invalid domain");
    res.status(201).json(getEntry(db, host));
  });

  app.delete("/api/allowlist/:domain", (req, res) => {
    const ok = removeDomain(db, req.params.domain, ACTOR);
    res.status(ok ? 200 : 404).json({ removed: ok });
  });

  app.post("/api/allowlist/:domain/active-eligible", (req, res) => {
    const body = z.object({ eligible: z.boolean() }).safeParse(req.body);
    if (!body.success) return badRequest(res, body.error.message);
    const ok = setActiveEligible(db, req.params.domain, body.data.eligible, ACTOR);
    if (!ok) return badRequest(res, "domain unknown or ownership not proven");
    res.json(getEntry(db, req.params.domain));
  });

  // --- Proof of ownership ---------------------------------------------------
  app.post("/api/allowlist/:domain/challenge", (req, res) => {
    const challenge = createChallenge(db, req.params.domain, ACTOR);
    if (!challenge) return badRequest(res, "domain not on allowlist");
    res.json({
      ...challenge,
      instructions: {
        "dns-txt": `Create a TXT record at _secval-challenge.${challenge.host} containing: ${challenge.token}`,
        "token-file": `Place the token at https://${challenge.host}/.well-known/secval-challenge.txt`,
      },
    });
  });

  app.post("/api/allowlist/:domain/verify", async (req, res) => {
    const body = z.object({ method: z.enum(["dns-txt", "token-file"]) }).safeParse(req.body);
    if (!body.success) return badRequest(res, body.error.message);
    const result = await verifyOwnership(db, req.params.domain, body.data.method as ProofMethod, ACTOR);
    res.status(result.verified ? 200 : result.killSwitch ? 423 : 422).json(result);
  });

  // --- Audit trail ----------------------------------------------------------
  app.get("/api/audit", (req, res) => {
    const limit = Math.min(Number(req.query.limit ?? 100) || 100, 1000);
    res.json(listAudit(db, limit));
  });

  // --- Kill switch ----------------------------------------------------------
  app.post("/api/kill-switch/engage", (req, res) => {
    engage(db, ACTOR, typeof req.body?.reason === "string" ? req.body.reason : undefined);
    res.json({ killSwitch: "engaged" });
  });

  app.post("/api/kill-switch/release", (_req, res) => {
    release(db, ACTOR);
    res.json({ killSwitch: "released" });
  });

  // --- Scan approval (dry-run gate: asks the engine, runs nothing) ----------
  app.post("/api/scan/preflight", (req, res) => {
    const body = z
      .object({
        target: z.string(),
        mode: z.enum(["passive", "active"]).default("passive"),
      })
      .safeParse(req.body);
    if (!body.success) return badRequest(res, body.error.message);
    const decision = requestApproval(db, {
      actor: ACTOR,
      target: body.data.target,
      mode: body.data.mode as ScanMode,
    });
    res.status(decision.allowed ? 200 : 403).json(decision);
  });

  // --- Passive scan (gated; passive reads only) -----------------------------
  app.post("/api/scan", async (req, res) => {
    const body = z.object({ target: z.string() }).safeParse(req.body);
    if (!body.success) return badRequest(res, body.error.message);
    const result = await runPassiveScan(db, { actor: ACTOR, target: body.data.target });
    const status = result.status === "completed" ? 200 : result.status === "denied" ? 403 : 502;
    res.status(status).json(result);
  });

  // --- Active scan (gated; active-eligible targets only; GET-only probes) ---
  app.post("/api/scan/active", async (req, res) => {
    const body = z
      .object({ target: z.string(), loginPath: loginPathSchema.optional() })
      .safeParse(req.body);
    if (!body.success) return badRequest(res, body.error.message);
    const result = await runActiveScan(db, {
      actor: ACTOR,
      target: body.data.target,
      loginPath: body.data.loginPath,
    });
    const status = result.status === "completed" ? 200 : result.status === "denied" ? 403 : 502;
    res.status(status).json(result);
  });

  app.get("/api/scans", (_req, res) => {
    res.json(listScans(db));
  });

  app.get("/api/scans/:id/findings", (req, res) => {
    res.json(getFindings(db, req.params.id));
  });

  // --- All tests: every check per app, pass / fail / not run (read-only) ---
  app.get("/api/tests", (_req, res) => {
    res.json(dashboardHosts(db).map((h) => h.host));
  });

  app.get("/api/tests/:host", (req, res) => {
    const host = req.params.host;
    if (!dashboardHosts(db).some((h) => h.host === host)) return badRequest(res, "unknown app");
    res.json(checkReport(db, host));
  });

  // --- Backup (status and restore drill) -------------------------------------
  app.get("/api/backup", (_req, res) => {
    res.json({ ...backupStatus(db), secondCopy: secondCopyStatus(db) });
  });

  // Second copy of secval's own database and code in Dropbox (secondCopy.ts). Logged-in only, like every /api route.
  app.post("/api/backup/second-copy", async (_req, res) => {
    if (secondCopyMode() !== "on") {
      res.status(409).json({ error: "The second copy is switched off (SECVAL_SECOND_COPY is not on), so nothing was copied." });
      return;
    }
    res.json(await runSecondCopy(db, { actor: ACTOR }));
  });

  app.post("/api/backup/drill", async (_req, res) => {
    if (backupMode() !== "on") {
      res.status(409).json({ error: "Backup is not running, so there is nothing to test." });
      return;
    }
    res.json(await runRestoreDrill(db, ACTOR));
  });

  // Dropbox copies of each app's code and database (read-only check).
  app.get("/api/backup/dropbox", async (req, res) => {
    res.json({ ...(await dropboxStatus({ refresh: req.query.refresh === "1" })), reconnect: lastReconnect(db) });
  });

  // Starts "Reconnect Dropbox" (logged-in only): returns Dropbox's consent page; the browser goes there.
  app.post("/api/backup/dropbox/reconnect", (req, res) => {
    const r = startReconnect(db, `${req.protocol}://${req.get("host")}`, dropboxEnv);
    if (!r.ok) {
      res.status(409).json({ error: r.error });
      return;
    }
    appendAudit(db, { actor: ACTOR, action: "backup.dropbox_reconnect_start", decision: "info" });
    res.json({ url: r.url });
  });

  // --- Rollback (recent Render deploys, one-click rollback) -------------------
  app.get("/api/deploys", async (_req, res) => {
    res.json(await listDeploys(options.renderEnv ?? process.env, options.renderFetch));
  });

  app.post("/api/rollback", async (req, res) => {
    const body = z.object({ deployId: z.string().max(80) }).safeParse(req.body);
    if (!body.success) {
      res.status(400).json({ error: "deployId is required" });
      return;
    }
    const result = await rollbackTo(body.data.deployId, options.renderEnv ?? process.env, options.renderFetch);
    appendAudit(db, {
      actor: ACTOR,
      action: "rollback",
      target: body.data.deployId,
      decision: result.ok ? "allow" : "deny",
      reason: result.message,
      detail: result.deploy ? { commit: result.deploy.commit, status: result.deploy.status } : null,
    });
    res.status(result.ok ? 200 : 409).json(result);
  });

  // --- Lenovo (local Ollama) connection per app ---------------------------
  // Every Lenovo request passes the policy gate first (rule 5): unproven hosts and the kill switch stop it.
  const lenovoApprove = (target: string) => requestApproval(db, { actor: "lenovo-check", target, mode: "passive" });
  app.get("/api/lenovo", async (_req, res) => {
    await refreshPassive(options.lenovoEnv ?? process.env, { fetch: options.lenovoFetch, approve: lenovoApprove }).catch(() => {});
    res.json(lenovoOverview(options.lenovoEnv ?? process.env));
  });

  // Lenovo 24/7 monitor: five levels per app, last reading, alert state, measured uptime (not measured is shown as such).
  app.get("/api/lenovo/matrix", (_req, res) => {
    res.json({ generatedAt: new Date().toISOString(), availability: "NOT MEASURED", availabilityNote: lenovoAvailability, staleAfterSeconds: lenovoStale, rows: lenovoMatrix(db) });
  });

  // The only way the Lenovo monitor runs: Livio presses Refresh (no timer, no e-mail).
  app.post("/api/lenovo/matrix/refresh", async (_req, res) => {
    const n = await lenovoRefreshNow(db, undefined, options.lenovoEnv ?? process.env, options.lenovoFetch);
    if (n === "busy") { res.status(409).json({ error: "A refresh is already running." }); return; }
    res.json({ generatedAt: new Date().toISOString(), probesRun: n, availability: "NOT MEASURED", availabilityNote: lenovoAvailability, staleAfterSeconds: lenovoStale, rows: lenovoMatrix(db) });
  });

  // Lenovo chat page: one streamed answer per request, gated by the policy engine, nothing stored (see lenovo/chat.ts).
  // The Lenovo gateway is the owner's own endpoint from the server settings (OLLAMA_BASE_URL); a ts.net address cannot be proven by DNS or token file.
  const chatApprove = (target: string) => {
    let declared = "";
    try { declared = new URL((options.lenovoEnv ?? process.env).OLLAMA_BASE_URL ?? "").hostname; } catch { /* denied below */ }
    return requestOwnerEndpointApproval(db, { actor: "lenovo-chat", target, ownerEndpointHost: declared });
  };
  app.post("/api/lenovo/chat", rateLimit({ windowMs: 60_000, max: 20 }), (req, res) => {
    void handleChat(req, res, options.lenovoEnv ?? process.env, { fetch: options.lenovoChatFetch, approve: chatApprove }).catch(() => {
      if (!res.headersSent) res.status(500).json({ error: "The chat failed." });
      else res.end();
    });
  });

  app.get("/api/lenovo/summary", (req, res) => {
    const days = req.query.days === "7" ? 7 : 1;
    res.type("text/plain").send(lenovoSummary(db, days));
  });

  app.get("/api/lenovo/questions", (_req, res) => {
    res.json(questionOverview(options.lenovoEnv ?? process.env));
  });

  app.post("/api/lenovo/questions", async (_req, res) => {
    res.json(await runQuestionTests(options.lenovoEnv ?? process.env, { fetch: options.lenovoFetch, approve: lenovoApprove }));
  });

  app.post("/api/lenovo/check", async (_req, res) => {
    res.json(await runLenovoChecks(options.lenovoEnv ?? process.env, { fetch: options.lenovoFetch, approve: lenovoApprove }));
  });

  // --- Schedule (weekly automatic sweep) ------------------------------------
  app.get("/api/schedule", (_req, res) => {
    res.json({
      ...DEFAULT_WEEKLY,
      description: `Every ${DEFAULT_WEEKLY.weekday} at ${String(DEFAULT_WEEKLY.hour).padStart(2, "0")}:00 ${DEFAULT_WEEKLY.timeZone}`,
      lastRun: getLastRun(db),
    });
  });

  app.post("/api/schedule/run-now", async (_req, res) => {
    const result = await runWeeklySweep(db, ACTOR);
    res.json(result);
  });

  // --- Health dashboard -----------------------------------------------------
  app.get("/api/dashboard", async (_req, res) => {
    const env = options.lenovoEnv ?? process.env;
    await refreshPassive(env, { fetch: options.lenovoFetch, approve: lenovoApprove }).catch(() => {});
    res.json(dashboard(db).map((a) => ({ ...a, lenovo: lenovoForHost(a.host, env) })));
  });

  app.get("/api/dashboard/history/:host", (req, res) => {
    res.json(listEstimates(db, req.params.host));
  });

  app.post("/api/dashboard/guess", (req, res) => {
    const body = z.object({ text: z.string().max(20_000) }).safeParse(req.body);
    if (!body.success) return badRequest(res, body.error.message);
    res.json({ host: guessApp(db, body.data.text) });
  });

  app.post("/api/dashboard/report", (req, res) => {
    const body = z.object({ app: z.string(), text: z.string().max(20_000) }).safeParse(req.body);
    if (!body.success) return badRequest(res, body.error.message);
    const result = saveReport(db, body.data.app, body.data.text, ACTOR);
    if ("error" in result) return badRequest(res, result.error);
    res.status(201).json(result);
  });

  app.post("/api/dashboard/check-now", async (_req, res) => {
    const checks = await checkAllUptime(db);
    await checkAllDatabases(db).catch(() => []);
    // The same Refresh also starts a Quick Refresh of the database scorecard.
    // Not awaited: it is bounded (timeouts, budgets) and never blocks this reply.
    void dbarchRunAll(db, "quick", dbarchDeps).catch(() => {});
    res.json({ checked: checks.length });
  });

  // --- Usage counters (GitHub, Render, Fly, Backblaze; read-only) ----------
  app.get("/api/usage", async (req, res) => {
    res.json(await allUsage({ refresh: req.query.refresh === "1" }));
  });

  // --- AEOS compliance (read-only; collected by scripts/aeos/collect.py, not real-time) ----
  const aeosFile =
    options.aeosFile ?? join(dirname(fileURLToPath(import.meta.url)), "..", "reports", "aeos-compliance.json");
  app.get("/api/aeos", (_req, res) => {
    res.json(loadCompliance(aeosFile));
  });

  // --- Database relationships (08 Nov 2026): reviewed register + Secval measured live ----
  const relationshipsFile =
    options.relationshipsFile ?? join(dirname(fileURLToPath(import.meta.url)), "..", "reports", "db-relationships.json");
  app.get("/api/db-relationships", (_req, res) => {
    res.json(loadRelationships(relationshipsFile, db));
  });

  // --- EEES v1.0 quality standard (12 Nov 2026): 30 dimensions, gates, ESII ----
  // Read-only: scores the evidence files in eees/ plus Secval's own monitors.
  app.get("/api/eees", (_req, res) => {
    try {
      res.json(eeesView(db, options.eeesDir));
    } catch (err) {
      // eslint-disable-next-line no-console
      console.error("secval: EEES files could not be read:", err instanceof Error ? err.message : "unknown error");
      res.status(500).json({ error: "The EEES standard files could not be read." });
    }
  });

  // --- Delivery ledger (16 Nov 2026): each app's docs/delivery-ledger.json, read-only from GitHub ----
  app.get("/api/delivery", async (req, res) => {
    res.json(await getDelivery(req.query.refresh === "1", options.delivery));
  });
  // Open atoms over the last 72 hours, rebuilt from the ledger file's commits (read-only).
  app.get("/api/delivery/history", async (req, res) => {
    const repo = String(req.query.repo ?? "");
    const view = await getDelivery(false, options.delivery);
    const app_ = view.apps.find((a) => a.repo === repo);
    if (!app_) return badRequest(res, "Unknown app.");
    const deps = options.delivery ?? {};
    res.json(await getHistory(repo, app_.branch, tokenFrom(deps.env ?? process.env), deps.fetcher, deps.now ? deps.now() : Date.now()));
  });

  // What tomorrow's daily e-mail would say, and whether e-mail is configured.
  app.get("/api/digest/preview", async (_req, res) => {
    res.json(await previewDigest(db));
  });

  // --- Static UI ------------------------------------------------------------
  const publicDir = join(dirname(fileURLToPath(import.meta.url)), "..", "public");
  // Only the favicon gets a longer cache (1 day): it is a tiny image that rarely changes.
  // app.js, index.html and the other scripts stay at max-age=0 so a release is seen at once.
  app.use(
    express.static(publicDir, {
      setHeaders: (res, filePath) => {
        if (filePath.endsWith("favicon.svg")) res.setHeader("Cache-Control", "public, max-age=86400");
      },
    }),
  );

  // Last resort: one bad request answers 500 as JSON (no stack, no details)
  // and never takes the server down.
  app.use((err: unknown, _req: Request, res: Response, next: (e?: unknown) => void) => {
    if (res.headersSent) return next(err);
    // A request the caller got wrong (broken JSON, body too big) is their 4xx, not our 500.
    const status = (err as { status?: unknown } | null)?.status;
    if (typeof status === "number" && status >= 400 && status < 500) {
      res.status(status).json({ error: status === 413 ? "The request is too large." : "The request could not be read (is the JSON valid?)." });
      return;
    }
    // eslint-disable-next-line no-console
    console.error("secval: request failed:", err instanceof Error ? err.message : "unknown error");
    res.status(500).json({ error: "Something went wrong on the server." });
  });

  return app;
}

function badRequest(res: Response, message: string): Response {
  return res.status(400).json({ error: message });
}

export type { Request, Response };
