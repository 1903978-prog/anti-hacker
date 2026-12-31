/**
 * Browser page check: opens secval's own page in Chromium with sample data
 * (the health reports kept in reports/), signs in, and on every tab checks
 *   - no sideways scrolling at 1440, 390 and 360 px wide (light and dark),
 *   - no accessibility problems found by axe-core (WCAG 2 A/AA rules).
 * Uses a throwaway in-memory store; touches nothing live. Exits 1 on any
 * problem. Run with `npm run test:page`.
 */
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import type { AddressInfo } from "node:net";
import { chromium, type Page } from "playwright";
import { openDb } from "../server/db.js";
import { createApp } from "../server/app.js";
import { addDomain, markProven } from "../server/ownership/allowlist.js";
import { loadReportFiles } from "../server/health/seed.js";
import { runAll } from "../server/dbarch/engine.js";
import { CLASSIFIED } from "../server/dbarch/registry.js";
import { FakePg, sampleTables } from "../test/dbarch-fake.js";

const TOKEN = "page-check-token";
const TABS = ["health", "delivery", "eees", "scans", "tests", "usage", "aeos", "relationships", "database", "settings"];
const WIDTHS = [1440, 390, 360];
const axeSource = readFileSync(createRequire(import.meta.url).resolve("axe-core/axe.min.js"), "utf8");

async function sideways(page: Page): Promise<string | null> {
  return page.evaluate(() => {
    const doc = document.documentElement;
    if (doc.scrollWidth > doc.clientWidth + 1) return `page is ${doc.scrollWidth}px wide in a ${doc.clientWidth}px window`;
    for (const w of Array.from(document.querySelectorAll<HTMLElement>(".tablewrap"))) {
      if (w.offsetParent && w.scrollWidth > w.clientWidth + 1) {
        return `dashboard table needs sideways scrolling (${w.scrollWidth}px in ${w.clientWidth}px)`;
      }
    }
    return null;
  });
}

async function axe(page: Page): Promise<string[]> {
  await page.addScriptTag({ content: axeSource });
  const result = await page.evaluate(async () => {
    // @ts-expect-error axe is injected above
    const r = await window.axe.run(document, { runOnly: ["wcag2a", "wcag2aa", "wcag21a", "wcag21aa"] });
    return r.violations.map(
      (v: { id: string; impact: string; nodes: Array<{ target: string[] }> }) =>
        `${v.impact} ${v.id}: ${v.nodes.slice(0, 3).map((n) => n.target.join(" ")).join(", ")}`,
    );
  });
  return result as string[];
}

async function main(): Promise<void> {
  const db = openDb(":memory:");
  // Database scorecard sample data: fixture databases (no network), one classified orphan for a full-looking page.
  CLASSIFIED.atlas.push({ column: "projects.client_id", classification: "mandatory", evidence: "page-check sample" });
  const dbEnv = { SECVAL_DBARCH_URL_ATLAS: "a", SECVAL_DBARCH_URL_LM_OP_MODEL: "l", SECVAL_DBARCH_URL_NEXUS: "n" };
  const dbarch = { env: dbEnv, now: () => new Date(), connect: async () => new FakePg(sampleTables({ orphan: true })) };
  // Delivery sample: the test fixture ledger for compplan, no network.
  const ledger = readFileSync(new URL("../test/fixtures/delivery-ledger.json", import.meta.url), "utf8");
  const delivery = {
    env: { GITHUB_LEDGER_TOKEN: "sample" },
    fetcher: async (url: string) =>
      url.endsWith("/repos/1903978-prog/compplan")
        ? { status: 200, text: async () => JSON.stringify({ default_branch: "master" }) }
        : url.includes("/compplan/contents/docs/delivery-ledger.json?ref=integration")
        ? { status: 200, text: async () => ledger }
        : url.includes("/compplan/commits?") && url.includes("&since=")
        ? { status: 200, text: async () => JSON.stringify([
            { sha: "aaa111", commit: { committer: { date: new Date(Date.now() - 5 * 3_600_000).toISOString() } } },
            { sha: "bbb222", commit: { committer: { date: new Date(Date.now() - 40 * 3_600_000).toISOString() } } },
          ]) }
        : url.includes("/compplan/contents/docs/delivery-ledger.json?ref=")
        ? { status: 200, text: async () => ledger }
        : url.includes("/search/issues")
          ? { status: 200, text: async () => JSON.stringify({ total_count: 27 }) }
          : { status: 404, text: async () => "{}" },
  };
  // Lenovo chat sample: a fake gateway that streams a Markdown answer, no network.
  const lenovoEnv = { OLLAMA_BASE_URL: "https://lenovo.page-check.example", OLLAMA_CF_ACCESS_CLIENT_ID: "id", OLLAMA_CF_ACCESS_CLIENT_SECRET: "secret" };
  const lenovoChatFetch = async () => ({
    status: 200,
    body: (async function* () {
      for (const t of ["Here is a **list**:\n\n- one\n- two\n\n", "```js\nconst veryLongLineThatMustScrollInsideItsOwnBoxNotTheWholePage = 1234567890123456789012345678901234567890;\n```\n"]) {
        yield JSON.stringify({ message: { content: t } }) + "\n";
      }
      yield '{"done":true}\n';
    })(),
  });
  const app = createApp(db, { apiToken: TOKEN, dbarch, delivery, lenovoEnv, lenovoChatFetch }); // seeds the allowlist the reports attach to
  addDomain(db, "lenovo.page-check.example", "page-check", "sample gateway");
  markProven(db, "lenovo.page-check.example", "dns-txt", "page-check");
  await runAll(db, "deep", dbarch);
  const loaded = loadReportFiles(db).filter((r) => r.loaded).length;
  const server = app.listen(0);
  await new Promise((r) => server.once("listening", r));
  const base = `http://localhost:${(server.address() as AddressInfo).port}`;
  const browser = await chromium.launch(
    process.env.PW_CHROMIUM ? { executablePath: process.env.PW_CHROMIUM } : {},
  );
  const problems: string[] = [];
  let checks = 0;
  try {
    for (const scheme of ["light", "dark"] as const) {
      for (const width of WIDTHS) {
        const ctx = await browser.newContext({ viewport: { width, height: 900 }, colorScheme: scheme, bypassCSP: true });
        const page = await ctx.newPage();
        page.on("pageerror", (e) => problems.push(`${width}px ${scheme}: script error: ${e.message}`));
        await page.goto(`${base}/#health`);
        await page.locator("#tokenInput").waitFor({ state: "visible" });
        await page.fill("#tokenInput", TOKEN);
        await page.click("#tokenSave");
        await page.locator("table.dash").waitFor();
        for (const tab of TABS) {
          await page.goto(`${base}/#${tab}`);
          await page.locator(`section[data-panel="${tab}"]`).waitFor({ state: "visible" });
          await page.waitForTimeout(700); // let the tab's data arrive
          if (tab === "delivery") await page.locator("table.ledger").waitFor({ timeout: 5000 }).catch(() => problems.push(`${width}px ${scheme}: delivery table missing`));
          if (tab === "delivery") {
            // The pasted Nexus snapshot (shown while its live file cannot be read) must also fit and pass axe.
            await page.click('[data-dlapp="nexus-eendigo"]');
            await page.locator("table.snap").waitFor({ timeout: 5000 }).catch(() => problems.push(`${width}px ${scheme}: Nexus snapshot missing`));
            const w2 = await sideways(page);
            if (w2) problems.push(`delivery snapshot @ ${width}px ${scheme}: ${w2}`);
            for (const v of await axe(page)) problems.push(`delivery snapshot @ ${width}px ${scheme}: ${v}`);
            if (process.env.PAGE_SHOTS) await page.screenshot({ path: `${process.env.PAGE_SHOTS}/delivery-snap-${width}-${scheme}.png`, fullPage: true });
            await page.click('[data-dlapp="compplan"]');
          }
          if (tab === "delivery" && process.env.PAGE_SHOTS) await page.screenshot({ path: `${process.env.PAGE_SHOTS}/delivery-${width}-${scheme}.png`, fullPage: true });
          if (tab === "tests") await page.locator(".trow").first().waitFor({ timeout: 5000 }).catch(() => {});
          const where = `${tab} @ ${width}px ${scheme}`;
          const wide = await sideways(page);
          if (wide) problems.push(`${where}: ${wide}`);
          for (const v of await axe(page)) problems.push(`${where}: ${v}`);
          checks++;
          if (tab === "database") {
            // Open a score, an app and a finding: the detail panel must also fit and pass axe.
            await page.locator("button.dbcell").first().waitFor({ timeout: 5000 });
            await page.click("#dbConn");
            await page.locator("#dbConnOut .app").first().waitFor({ timeout: 5000 });
            for (const [what, sel] of [["score", "button.dbcell"], ["app", "button[data-open-app]"], ["finding", "button[data-finding]"]] as const) {
              await page.locator(sel).first().click();
              await page.waitForTimeout(150);
              const w = await sideways(page);
              if (w) problems.push(`${where} ${what} detail: ${w}`);
              for (const v of await axe(page)) problems.push(`${where} ${what} detail: ${v}`);
              if (process.env.PAGE_SHOTS) await page.screenshot({ path: `${process.env.PAGE_SHOTS}/database-${what}-${width}-${scheme}.png`, fullPage: true });
              checks++;
            }
          }
          if (tab === "health") {
            // Also check an app's opened details (scores, reasons, infrastructure).
            await page.locator("button.link[data-open]").first().click();
            await page.locator("#dashDetail .app").waitFor();
            const wideDetail = await sideways(page);
            if (wideDetail) problems.push(`${where} details: ${wideDetail}`);
            for (const v of await axe(page)) problems.push(`${where} details: ${v}`);
            if (process.env.PAGE_SHOTS) await page.screenshot({ path: `${process.env.PAGE_SHOTS}/health-${width}-${scheme}.png`, fullPage: true });
            checks++;
          }
          if (tab === "eees") {
            // Also check an app's opened scorecard with one dimension expanded (checks and evidence).
            await page.locator("button[data-eees]").first().click();
            await page.locator("#eeesDetail details.eeesdim").first().waitFor();
            await page.locator("#eeesDetail details.eeesdim summary").first().click();
            const wideDetail = await sideways(page);
            if (wideDetail) problems.push(`${where} app scorecard: ${wideDetail}`);
            for (const v of await axe(page)) problems.push(`${where} app scorecard: ${v}`);
            if (process.env.PAGE_SHOTS) await page.screenshot({ path: `${process.env.PAGE_SHOTS}/eees-${width}-${scheme}.png`, fullPage: true });
            checks++;
          }
        }
        // Buttons must answer, not stay silent: empty Add / Scan / Save scores each say what is missing.
        await page.goto(`${base}/#scans`);
        await page.locator('section[data-panel="scans"]').waitFor({ state: "visible" });
        for (const [btn, msg, text] of [["#addBtn", "#proofMsg", "Type a domain"], ["#scanBtn", "#scanMsg", "Type the address"]] as const) {
          await page.click(btn);
          if (!(await page.locator(msg).innerText()).includes(text)) problems.push(`${btn} @ ${width}px ${scheme}: silent on empty input`);
        }
        await page.goto(`${base}/#health`);
        await page.click("#reportBtn");
        if (!(await page.locator("#reportMsg").innerText()).includes("Paste a report")) problems.push(`#reportBtn @ ${width}px ${scheme}: silent on empty input`);
        // Lenovo chat page: send a message, wait for the streamed answer, then check fit and accessibility.
        await page.goto(`${base}/chat.html`);
        await page.fill("#input", "Hello");
        await page.click("#send");
        await page.locator(".msg.assistant .tools").waitFor({ timeout: 8000 }).catch(() => problems.push(`chat @ ${width}px ${scheme}: no answer shown`));
        const chatText = await page.locator("#log").innerText();
        if (!chatText.includes("one") || !chatText.includes("veryLongLine")) problems.push(`chat @ ${width}px ${scheme}: answer text missing`);
        const wideChat = await sideways(page);
        if (wideChat) problems.push(`chat @ ${width}px ${scheme}: ${wideChat}`);
        for (const v of await axe(page)) problems.push(`chat @ ${width}px ${scheme}: ${v}`);
        checks++;
        await ctx.close();
      }
    }
    // Refresh button: every menu has one, it makes real requests (no browser copy, server copy skipped where
    // there is one), says when it read, and says what it could not read.
    {
      const ctx = await browser.newContext({ viewport: { width: 1440, height: 900 }, bypassCSP: true });
      const page = await ctx.newPage();
      await page.goto(`${base}/#health`);
      await page.locator("#tokenInput").waitFor({ state: "visible" });
      await page.fill("#tokenInput", TOKEN);
      await page.click("#tokenSave");
      await page.locator("table.dash").waitFor();
      const urls: string[] = [];
      const cacheHeaders: string[] = [];
      page.on("request", (r) => { if (r.url().includes("/api/")) urls.push(r.url()); });
      page.on("response", async (r) => { if (r.url().includes("/api/")) cacheHeaders.push((await r.allHeaders())["cache-control"] || "(none)"); });
      const FORCED: Record<string, string> = { delivery: "/api/delivery?refresh=1", usage: "/api/usage?refresh=1", backup: "/api/backup/dropbox?refresh=1" };
      for (const tab of [...TABS, "backup"]) {
        await page.goto(`${base}/#${tab}`);
        await page.locator(`section[data-panel="${tab}"]`).waitFor({ state: "visible" });
        await page.waitForTimeout(500);
        if (!(await page.locator("#refreshBtn").isVisible())) { problems.push(`${tab}: no Refresh button`); continue; }
        urls.length = 0;
        await page.click("#refreshBtn");
        await page.locator("#refreshStamp", { hasText: "Last refreshed" }).waitFor({ timeout: 8000 }).catch(() => problems.push(`${tab}: Refresh did not report when it read`));
        if (!urls.length) problems.push(`${tab}: Refresh made no request to the server`);
        if (tab === "delivery" && !(await page.locator(".dlledger", { hasText: /Live ledger: (exists|does not exist|unknown)/ }).first().isVisible())) problems.push("delivery: no 'Live ledger: exists / does not exist' line");
        const want = FORCED[tab];
        if (want && !urls.some((u) => u.endsWith(want))) problems.push(`${tab}: Refresh did not ask the server to skip its saved copy (${want})`);
        checks++;
      }
      if (cacheHeaders.some((h) => !h.includes("no-store"))) problems.push(`an API answer was not marked no-store: ${[...new Set(cacheHeaders)].join(", ")}`);
      // A source that cannot be read must be named, not hidden.
      await page.goto(`${base}/#scans`);
      await page.locator('section[data-panel="scans"]').waitFor({ state: "visible" });
      await page.route("**/api/audit*", (route) => route.fulfill({ status: 500, contentType: "application/json", body: '{"error":"boom"}' }));
      await page.click("#refreshBtn");
      await page.locator("#refreshStamp", { hasText: "Could not read" }).waitFor({ timeout: 8000 }).catch(() => problems.push("scans: a failed read was not reported"));
      const text = await page.locator("#refreshStamp").innerText();
      if (!text.includes("/api/audit")) problems.push(`scans: failure message does not name what failed: ${text}`);
      await page.unroute("**/api/audit*");
      // A reverse proxy can return HTML instead of JSON on a failed API read.
      // The Refresh message must still name the failed endpoint.
      await page.route("**/api/audit*", (route) => route.fulfill({ status: 502, contentType: "text/html", body: "bad gateway" }));
      await page.click("#refreshBtn");
      await page.locator("#refreshStamp", { hasText: "/api/audit returned unreadable JSON" }).waitFor({ timeout: 8000 })
        .catch(() => problems.push("scans: non-JSON failure did not name the API source"));
      await page.unroute("**/api/audit*");
      await page.click("#refreshBtn");
      await page.locator("#refreshStamp", { hasText: "Last refreshed" }).waitFor({ timeout: 8000 }).catch(() => problems.push("scans: Refresh did not recover after the failure"));
      checks++;
      await ctx.close();
    }
  } finally {
    await browser.close();
    server.close();
  }
  console.log(`page check: ${checks} page views (${TABS.length} tabs + app details + EEES scorecard x ${WIDTHS.join("/")} px x light/dark), ${loaded} sample reports`);
  if (problems.length) {
    console.log(`FAILED, ${problems.length} problem(s):\n` + [...new Set(problems)].join("\n"));
    process.exit(1);
  }
  console.log("passed: no sideways scrolling, no axe-core violations");
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
