/* global isBigCost, loadDbarch, formatDate, formatDateTime */
// secval control-plane UI. The secret token (the server's SECVAL_API_TOKEN)
// is typed once into a small box on the page (no pop-up). The server swaps it
// for a sign-in cookie that page scripts cannot read, so the token itself is
// never stored in this browser. Every API call carries that cookie.
let signedIn = false;
const NEED_TOKEN = "Needs your secret token: paste it in the box at the top, then press again.";

// A request was refused: show the token box with the reason and bring it into
// view. A "wrong token" reason stays on screen over the generic one.
const WRONG = "That secret token was wrong. Paste it again.";
// Why the server refused this browser (sent with the 401).
const WHY = {
  "token-changed": "The secret token was changed on Render, so this browser's sign-in stopped working. Paste the new token once.",
  "not-signed-in": "This browser has no sign-in saved (cookies cleared, another browser or a private window). Paste your token once; it is then remembered for 30 days.",
  "expired": "Your sign-in ended after 30 days, as planned. Your data is safe. Paste your token once to sign in for another 30 days.",
  "signed-out": "This browser was signed out. Your data is safe. Paste your token once to sign in again.",
};
function askForToken(message) {
  signedIn = false;
  el("tokenBox").hidden = false;
  if (message || el("tokenMsg").textContent !== WRONG) {
    el("tokenMsg").textContent = message || "Paste your secret token to see your data.";
  }
  el("tokenBox").scrollIntoView({ behavior: "smooth", block: "center" });
  el("tokenInput").focus({ preventScroll: true });
}

// While a Refresh runs, every failed read is written here, so the page can say
// what it could not read instead of quietly keeping the old numbers.
let refreshProblems = null;
const noteProblem = (what) => { if (refreshProblems) refreshProblems.push(what); };
const api = (path, opts = {}) => {
  const headers = { "content-type": "application/json", ...(opts.headers || {}) };
  // cache: "no-store" = the browser must ask the server every time, never reuse an earlier answer.
  return fetch(path, { ...opts, headers, credentials: "same-origin", cache: "no-store" }).then(
    (r) =>
      r.json().catch((error) => {
        // A proxy/server may answer 502 HTML rather than JSON; name the failed
        // source rather than showing only a generic syntax exception.
        noteProblem(`${path.split("?")[0]} returned unreadable JSON (HTTP ${r.status})`);
        throw error;
      }).then((b) => {
        if (r.status === 401) askForToken(el("tokenMsg").textContent === WRONG ? undefined : WHY[b?.reason]);
        else if (r.ok && path.startsWith("/api/")) signedIn = true;
        if (!r.ok) noteProblem(r.status === 401 ? "not signed in" : `${path.split("?")[0]} answered ${r.status}${b?.error ? " (" + b.error + ")" : ""}`);
        return { ok: r.ok, status: r.status, body: b };
      }),
    (e) => { noteProblem(`${path.split("?")[0]} could not be reached`); throw e; },
  );
};

// Sends the token once; on success the server sets the sign-in cookie.
async function signIn(token) {
  const r = await fetch("/api/session", {
    method: "POST",
    headers: { "content-type": "application/json" },
    credentials: "same-origin",
    body: JSON.stringify({ token }),
  });
  return r.status;
}

// Earlier versions kept the token in browser storage. Use it once to sign in,
// then delete it, so nobody has to paste it again. It is only deleted once the
// server has answered (signed in, or the token is wrong); if the server is
// waking up or mid-deploy, it is kept and tried again on the next visit.
async function migrateOldToken() {
  let old = null;
  try { old = localStorage.getItem("secval_token"); } catch { /* none */ }
  if (!old) return;
  let status = 0;
  try { status = await signIn(old); } catch { /* network error: try next visit */ }
  if (status === 200 || status === 401) {
    try { localStorage.removeItem("secval_token"); } catch { /* nothing stored */ }
  }
}
const el = (id) => document.getElementById(id);
const esc = (s) => String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));

async function refreshKillSwitch() {
  const { body } = await api("/health");
  const engaged = body.killSwitch === "engaged";
  const storeBad = body.store && body.store.ok === false;
  el("ksLabel").textContent = engaged ? "kill switch ENGAGED" : storeBad ? "store check FAILED" : "operational";
  el("ksDot").className = "dot" + (engaged || storeBad ? " engaged" : "");
  el("ksBtn").textContent = engaged ? "Release" : "Engage kill switch";
  el("ksBtn").className = engaged ? "ghost" : "danger";
  el("ksBtn").dataset.engaged = engaged;
}
el("ksBtn").onclick = async () => {
  const engaged = el("ksBtn").dataset.engaged === "true";
  await api("/api/kill-switch/" + (engaged ? "release" : "engage"), { method: "POST", body: "{}" });
  refreshKillSwitch();
  refreshAudit();
};

async function refreshAllowlist() {
  const { ok, body } = await api("/api/allowlist");
  if (!ok) return;
  const rows = body
    .map(
      (e) => `
      <tr>
        <td><code>${esc(e.domain)}</code></td>
        <td>${e.ownershipProven ? '<span class="badge ok">proven</span>' : '<span class="badge">unproven</span>'}
            ${e.activeEligible ? '<span class="badge ok">active-eligible</span>' : ""}</td>
        <td class="right">
          ${
            e.ownershipProven
              ? `<button class="ghost" data-scan="${esc(e.domain)}">Scan</button>`
              : `<button class="ghost" data-challenge="${esc(e.domain)}">Get code</button>`
          }
          <button class="ghost" data-remove="${esc(e.domain)}">Remove</button>
        </td>
      </tr>`,
    )
    .join("");
  el("allowTable").querySelector("tbody").innerHTML = rows || `<tr><td class="muted">empty</td></tr>`;
}

el("addBtn").onclick = async () => {
  const domain = el("addDomain").value.trim();
  if (!domain) { el("proofMsg").textContent = "Type a domain first (for example example.com)."; return; }
  const { ok, status, body } = await api("/api/allowlist", { method: "POST", body: JSON.stringify({ domain }) });
  if (!ok) {
    // Keep what was typed so it can be fixed; say why it was refused (a 401 already shows the sign-in box).
    if (status !== 401) el("proofMsg").textContent = "Could not add " + domain + ": " + (body.error || status);
    return;
  }
  el("proofMsg").textContent = "Added " + domain + ". Press Get code to prove it is yours.";
  el("addDomain").value = "";
  refreshAllowlist();
  refreshAudit();
};

document.addEventListener("click", async (ev) => {
  const t = ev.target;
  if (t.dataset.challenge) {
    // Show the code on the page (no pop-up), then check for it automatically.
    const domain = t.dataset.challenge;
    const { ok, body } = await api(`/api/allowlist/${domain}/challenge`, { method: "POST", body: "{}" });
    if (!ok) {
      el("proofMsg").textContent = "Could not create a code: " + (body.reason || body.error || "error");
      return;
    }
    el("proofMsg").innerHTML = `
      <strong>${esc(domain)}</strong> — your code:
      <code id="proofToken">${esc(body.token)}</code>
      <button class="ghost" id="copyToken">Copy</button><br>
      Put it in a file at <code>https://${esc(domain)}/.well-known/secval-challenge.txt</code>
      (or a DNS TXT record at <code>_secval-challenge.${esc(domain)}</code>).
      secval checks for it by itself and scans the site as soon as it finds it.
      <div id="proofStatus"></div>`;
    el("copyToken").onclick = () => {
      navigator.clipboard?.writeText(body.token);
      el("copyToken").textContent = "Copied";
    };
    setPending(domain, true);
    watchProof(domain);
  } else if (t.dataset.scan) {
    el("scanUrl").value = t.dataset.scan;
    runScan(t.dataset.scan);
  } else if (t.dataset.remove) {
    // Two clicks instead of a pop-up: the first arms the button.
    if (t.dataset.armed !== "1") {
      t.dataset.armed = "1";
      t.textContent = "Click again to remove";
      return;
    }
    await api(`/api/allowlist/${t.dataset.remove}`, { method: "DELETE" });
    refreshAllowlist();
    refreshAudit();
  }
});

el("scanBtn").onclick = () => runScan(el("scanUrl").value.trim());

async function runScan(target) {
  if (!target) { el("scanMsg").textContent = "Type the address of a site you own first."; return; }
  el("scanBtn").disabled = true;
  el("scanMsg").textContent = "Scanning " + target + "…";
  el("findings").innerHTML = "";
  try {
    const { ok, status, body } = await api("/api/scan", { method: "POST", body: JSON.stringify({ target }) });
    if (status === 401) {
      el("scanMsg").textContent = NEED_TOKEN;
    } else if (status === 403) {
      el("scanMsg").textContent = "Blocked by policy: " + body.reason;
    } else if (!ok) {
      el("scanMsg").textContent = "Scan could not complete: " + (body.reason || status);
    } else {
      el("scanMsg").textContent = `Scan of ${target} complete — ${body.findings.length} finding(s).`;
      el("findings").innerHTML = renderFindings(body.findings);
    }
  } finally {
    el("scanBtn").disabled = false;
    refreshAllowlist(); // keep the proven/unproven badges current
    refreshScans();
    refreshAudit();
  }
}

// --- Automatic proof checking ------------------------------------------------
// After "Get code", the page keeps checking (file first, then DNS) until the
// code is found, then scans. Domains waiting for proof are remembered in this
// browser so checking resumes when the page is reopened. Verification itself
// is done by the server's normal verify endpoint.
const CHECK_EVERY_MS = 20_000;
const CHECK_TIMES = 90; // about 30 minutes per visit
const watching = new Set();

function pendingDomains() {
  try { return JSON.parse(localStorage.getItem("secval_pending") || "[]"); } catch { return []; }
}
function setPending(domain, on) {
  const set = new Set(pendingDomains());
  if (on) set.add(domain);
  else set.delete(domain);
  try { localStorage.setItem("secval_pending", JSON.stringify([...set])); } catch { /* not remembered */ }
}

async function verifyOnce(domain) {
  let first = null;
  for (const method of ["token-file", "dns-txt"]) {
    const { body } = await api(`/api/allowlist/${domain}/verify`, {
      method: "POST",
      body: JSON.stringify({ method }),
    });
    if (body.verified) return { verified: true };
    first ??= body;
  }
  return first ?? { verified: false };
}

async function watchProof(domain) {
  if (watching.has(domain)) return;
  watching.add(domain);
  const say = (text) => {
    const box = el("proofStatus") || el("proofMsg");
    box.textContent = text;
  };
  try {
    for (let i = 0; i < CHECK_TIMES; i++) {
      say("Looking for the code on " + domain + "…");
      const r = await verifyOnce(domain);
      if (r.verified) {
        setPending(domain, false);
        el("proofMsg").textContent = domain + " is verified. Scanning it now.";
        refreshAllowlist();
        await runScan(domain);
        return;
      }
      if (/no challenge issued|not on the allowlist/.test(r.reason || "")) {
        setPending(domain, false);
        say(domain + ": press Get code first.");
        return;
      }
      say("Not found on " + domain + " yet. Checking again shortly.");
      await new Promise((ok) => setTimeout(ok, CHECK_EVERY_MS));
    }
    say("Stopped checking " + domain + " for now. It resumes next time you open this page.");
  } finally {
    watching.delete(domain);
  }
}

function renderFindings(findings) {
  if (!findings.length) return `<p class="note">No passive weaknesses found.</p>`;
  const order = { high: 0, medium: 1, low: 2, info: 3 };
  findings.sort((a, b) => order[a.severity] - order[b.severity]);
  return `<table><tbody>${findings
    .map(
      (f) => `
      <tr><td><span class="sev ${f.severity}">${f.severity}</span></td>
      <td><strong>${esc(f.title)}</strong><br><span class="muted">${esc(f.detail)}</span></td></tr>`,
    )
    .join("")}</tbody></table>`;
}

async function refreshScans() {
  const { ok, body } = await api("/api/scans");
  if (!ok) return;
  el("scansTable").querySelector("tbody").innerHTML = body.length
    ? body
        .map(
          (s) => `
      <tr><td><code>${esc(s.target)}</code></td><td>${esc(s.status)}</td>
      <td>${s.findingsCount} finding(s)</td><td class="muted">${esc(formatDateTime(s.startedAt))}</td></tr>`,
        )
        .join("")
    : `<tr><td class="muted">no scans yet</td></tr>`;
}

async function refreshAudit() {
  const { ok, body } = await api("/api/audit?limit=20");
  if (!ok) return;
  el("auditTable").querySelector("tbody").innerHTML = body
    .map(
      (a) => `
      <tr><td class="muted">${esc(formatDateTime(a.ts))}</td>
      <td>${esc(a.action)}</td><td>${esc(a.target || "")}</td>
      <td><span class="sev ${a.decision === "deny" ? "high" : "info"}">${esc(a.decision)}</span></td></tr>`,
    )
    .join("");
}

async function refreshSchedule() {
  const { ok, body } = await api("/api/schedule");
  if (!ok) return;
  el("scheduleText").textContent =
    body.description + (body.lastRun ? ` · last run ${formatDateTime(body.lastRun) || body.lastRun}` : " · not run yet");
}
el("runNowBtn").onclick = async () => {
  el("runNowBtn").disabled = true;
  el("scheduleMsg").textContent = "Scanning all proven sites…";
  const { ok, status, body } = await api("/api/schedule/run-now", { method: "POST", body: "{}" });
  el("runNowBtn").disabled = false;
  if (!ok) {
    el("scheduleMsg").textContent = status === 401 ? NEED_TOKEN : "Could not run: " + (body.error || status);
    return;
  }
  el("scheduleMsg").textContent = `Done — scanned ${body.scanned} site(s), ${body.skipped} skipped (ownership not proven), ${body.totalFindings} finding(s).`;
  el("runNowBtn").disabled = false;
  refreshScans();
  refreshAudit();
};

const BACKUP_MODE = {
  on: "Backup is running",
  "restore-failed": "WARNING: the backup could not be read at start, so changes are not being backed up. A redeploy usually fixes it",
  off: "Backup is not set up; data is lost when the free server sleeps",
};
async function refreshBackup() {
  const { ok, body } = await api("/api/backup");
  if (!ok) return;
  const d = body.lastDrill;
  const drill = !d
    ? "no restore test yet (the first runs a few minutes after start)"
    : (d.ok ? "last restore test passed" : "last restore test FAILED: " + d.detail) +
      " on " + formatDateTime(d.at);
  el("backupText").innerHTML =
    `<span class="badge${body.healthy ? " ok" : ""}">${body.healthy ? "healthy" : "check"}</span> ` +
    esc(BACKUP_MODE[body.mode] || body.mode) + " · " + esc(drill);
  el("drillBtn").hidden = body.mode !== "on";
}
async function refreshDropbox(force) {
  const { ok, body } = await api("/api/backup/dropbox" + (force ? "?refresh=1" : ""));
  if (!ok) return;
  if (body.status === "error") noteProblem("Dropbox check failed: " + (body.message || "unknown"));
  const label = { ok: "ok", red: "BACKUP FAILURE", "not-connected": "not connected", error: "check failed" }[body.status] || body.status;
  const bad = (body.apps || []).filter((a) => a.status !== "ok");
  const lines = bad.map((a) => `<div><b>${esc(a.app)}</b>: ${esc(a.message)}</div>`).join("");
  const alarm = el("backupAlarm");
  // The big red alarm sits on the Backup page only (Livio, 16 Nov 2026); other pages show a red dot on the Backup tab.
  el("backupTabDot").hidden = body.status === "ok";
  if (body.status === "ok") alarm.hidden = true;
  else {
    alarm.hidden = false;
    alarm.innerHTML = `<h2>BACKUP NOT WORKING</h2><div>${esc(body.message)}</div>${lines}` +
      (body.centralNote ? `<div>${esc(body.centralNote)}</div>` : "");
  }
  const fmt = (iso) => iso ? formatDateTime(iso, "Europe/Paris") : "";
  const cell = (iso, n, na) => {
    if (na) return `<td>${na}</td>`;
    if (!iso) return `<td><span class="badge" style="color:var(--danger)">none found</span></td>`;
    const warn = n < 2 ? ` <span class="badge" style="color:var(--danger)">${n} recent</span>` : ` · ${n} recent`;
    return `<td>${esc(fmt(iso))}${warn}</td>`;
  };
  const rows = (body.apps || []).map((a) =>
    `<tr><td><b>${esc(a.app)}</b></td>${cell(a.latestCode, a.recentCode)}${cell(a.latestDb, a.recentDb, a.app === "secval" ? "kept in Backblaze, not Dropbox" : "")}</tr>`).join("");
  const table = (body.apps || []).length
    ? `<div class="tablewrap"><table><tr><th>App</th><th>Newest code copy</th><th>Newest database copy</th></tr>${rows}</table></div>` : "";
  el("dropboxText").innerHTML = `<span class="badge${body.status === "ok" ? " ok" : ""}"${body.status === "ok" ? "" : ' style="color:var(--danger)"'}>${esc(label)}</span> ${esc(body.message)}${lines}` +
    (body.centralNote ? `<div>${esc(body.centralNote)}</div>` : "") + table +
    ` · <a href="${esc(body.link)}" target="_blank" rel="noopener">open Dropbox</a>`;
  const rc = body.reconnect;
  if (rc) {
    el("reconnectText").innerHTML = `<span class="badge${rc.ok ? " ok" : ""}"${rc.ok ? "" : ' style="color:var(--danger)"'}>${rc.ok ? "reconnected" : "reconnect failed"}</span> ` +
      esc(formatDateTime(rc.at)) + " · " + esc(rc.detail);
  }
}
el("reconnectBtn").onclick = async () => {
  el("reconnectBtn").disabled = true;
  el("reconnectText").textContent = "Opening Dropbox…";
  const r = await api("/api/backup/dropbox/reconnect", { method: "POST", body: "{}" });
  if (r.ok && r.body && typeof r.body.url === "string" && r.body.url.startsWith("https://www.dropbox.com/oauth2/authorize?")) {
    location.href = r.body.url;
    return;
  }
  el("reconnectText").textContent = (r.body && r.body.error) || "Could not start the reconnect.";
  el("reconnectBtn").disabled = false;
};
let lenovoLoaded = false;
async function refreshLenovo(run) {
  const { ok, body } = run ? await api("/api/lenovo/check", { method: "POST", body: "{}" }) : await api("/api/lenovo");
  if (!ok || !Array.isArray(body)) return;
  const label = { "not-connected": "not connected", ok: "connected", alert: "alert", fail: "FAIL", "not-measured": "not measured" };
  const conn = body.filter((a) => a.status !== "not-connected");
  el("lenovoText").textContent = conn.length ? `${conn.length} app(s) use the Lenovo.` : "No app uses the Lenovo.";
  el("lenovoList").innerHTML = body.map((a) => {
    const cls = a.status === "ok" ? " ok" : a.status === "alert" || a.status === "fail" ? " bad" : "";
    const detail = (a.checks || []).map((c) => `<div class="note" style="margin:0">${c.status === "pass" ? "✓" : "✗"} ${esc(c.title)}: ${esc(c.detail)}</div>`).join("");
    const when = a.checkedAt ? ` · checked ${esc(formatDateTime(a.checkedAt))}` : "";
    return `<div style="margin:6px 0"><b>${esc(a.app)}</b> <span class="badge${cls}">${esc(label[a.status] || a.status)}</span> <span class="note" style="margin:0">${esc(a.summary)}${when}</span>${detail}</div>`;
  }).join("");
}
async function refreshLenovoQuestions() {
  const { ok, body } = await api("/api/lenovo/questions");
  if (!ok || !Array.isArray(body)) return;
  if (!body.length) { el("lenovoQ").textContent = "No app uses the Lenovo."; return; }
  const badge = (q) => q.status === "ok" ? '<span class="badge ok">ok</span>' : q.status === "fail" ? '<span class="badge bad">failing</span>' : '<span class="badge">not measured</span>';
  el("lenovoQ").innerHTML = '<div style="overflow-x:auto"><table><thead><tr><th>App</th><th>Question</th><th>Answer received</th><th>Result</th><th>Time</th></tr></thead><tbody>' +
    body.map((q) => `<tr><td>${esc(q.app)}</td><td>${esc(q.question)}</td><td>${esc(q.answer || "-")}</td><td>${badge(q)}${q.reason && q.status !== "ok" ? " " + esc(q.reason) : ""}</td><td>${q.at ? esc(formatDateTime(q.at)) + (q.ms != null ? " · " + (q.ms / 1000).toFixed(1) + " s" : "") : "-"}</td></tr>`).join("") +
    "</tbody></table></div>";
}
el("lenovoBtn").onclick = async () => {
  el("lenovoBtn").disabled = true;
  el("lenovoText").textContent = "Checking the Lenovo (up to 2 minutes)…";
  await refreshLenovo(true);
  await refreshLenovoQuestions();
  el("lenovoBtn").disabled = false;
};
// Lenovo monitor: runs ONLY when Refresh is pressed (Livio, 12 Nov 2026). No timer, no e-mail.
/** Dates shown as "03 Nov 2026, 14:05" (standing date rule). */
function fmtDateTime(iso) {
  const d = new Date(iso);
  if (isNaN(d)) return "";
  const m = ["Jan","Feb","Mar","Apr","May","Jun","Jul","Aug","Sep","Oct","Nov","Dec"][d.getMonth()];
  const p = (n) => String(n).padStart(2, "0");
  return `${p(d.getDate())} ${m} ${d.getFullYear()}, ${p(d.getHours())}:${p(d.getMinutes())}`;
}

function renderLenovoMatrix(body) {
  const rows = (body && body.rows) || [];
  const scopeOf = { 1: "shared", 2: "shared", 3: "this app", 4: "this app", 5: "this app" };
  const head = "<tr><th>App</th>" + [1, 2, 3, 4, 5].map((l) => `<th>Level ${l}<br><span class="note">${scopeOf[l]}</span></th>`).join("") + "</tr>";
  const age = (s) => s == null ? "" : s < 90 ? `${s} s ago` : s < 5400 ? `${Math.round(s / 60)} min ago` : s < 172800 ? `${Math.round(s / 3600)} h ago` : `${Math.round(s / 86400)} days ago`;
  const cell = (c) => {
    if (!c.applies) return '<td class="note">not applicable</td>';
    const st = c.status || "unknown";
    const b = st === "ok" ? '<span class="badge ok">ok</span>' : st === "failing" ? '<span class="badge bad">failing</span>' : '<span class="badge">UNKNOWN</span>';
    const lastOk = c.lastOk ? `last ok ${esc(fmtDateTime(c.lastOk))}` : "never ok";
    const why = c.last ? c.last.detail : "never checked";
    const tip = `${c.meaning}. ${st === "unknown" && c.last && c.last.ok !== null ? "Reading too old to count. " : ""}${why}`;
    return `<td title="${esc(tip)}" data-status="${esc(st)}">${b}<br><span class="note">${c.last ? esc(age(c.ageSeconds)) : "not checked"} · ${lastOk}</span></td>`;
  };
  const when = body && body.generatedAt ? `Checked ${esc(fmtDateTime(body.generatedAt))}. ` : "";
  const staleMin = body && body.staleAfterSeconds ? Math.round(body.staleAfterSeconds / 60) : 15;
  el("lenovoMatrix").innerHTML = `<p class="note" id="lenovoAvailability"><b>${esc((body && body.availabilityNote) || "Lenovo 99% availability: NOT MEASURED.")}</b></p>` +
    `<p class="note">${when}Levels 1-2 are the shared Lenovo (one measurement used by every app): Lenovo available. Level 3 sign-in, level 4 app connected, level 5 AI jobs actually completed, each for that app. A reading older than ${staleMin} minutes, missing or not measured shows UNKNOWN, never ok. Hover a cell for the reason.</p>` +
    `<div class="tablewrap"><table>${head}${rows.map((r) => `<tr><td><b>${esc(r.app)}</b></td>${r.cells.map(cell).join("")}</tr>`).join("")}</table></div>`;
}
el("lenovoMatrixBtn").onclick = async () => {
  el("lenovoMatrixBtn").disabled = true;
  el("lenovoMatrix").textContent = "Checking every app (can take up to 5 minutes)…";
  const { ok, body } = await api("/api/lenovo/matrix/refresh", { method: "POST", body: "{}" });
  if (ok) renderLenovoMatrix(body);
  else el("lenovoMatrix").textContent = (body && body.error) || "The check could not run.";
  el("lenovoMatrixBtn").disabled = false;
};
let rollbackArmed = null;
async function refreshRollback() {
  const { ok, body } = await api("/api/deploys");
  if (!ok) return;
  const label = { ok: "connected", "not-connected": "not connected", error: "error" }[body.status] || body.status;
  el("rollbackText").innerHTML =
    `<span class="badge${body.status === "ok" ? " ok" : ""}">${esc(label)}</span> ${esc(body.message)}` +
    ` · <a href="${esc(body.link)}" target="_blank" rel="noopener">open Render deploys</a>`;
  el("rollbackList").innerHTML = (body.deploys || []).map((d) => {
    const when = d.createdAt ? formatDateTime(d.createdAt) : "";
    const state = d.current ? "live now" : d.status;
    const btn = d.canRollBack
      ? `<button class="ghost" data-rb="${esc(d.id)}">${rollbackArmed === d.id ? "Really roll back?" : "Roll back to this"}</button>`
      : "";
    return `<div class="row" style="align-items:center"><span class="note" style="flex:1;margin:0"><b>${esc(d.commit)}</b> ${esc(d.message)} · ${esc(state)} · ${esc(when)}</span>${btn}</div>`;
  }).join("");
  for (const b of el("rollbackList").querySelectorAll("button[data-rb]")) {
    b.onclick = async () => {
      const id = b.dataset.rb;
      if (rollbackArmed !== id) { rollbackArmed = id; refreshRollback(); return; }
      rollbackArmed = null;
      b.disabled = true;
      const r = await api("/api/rollback", { method: "POST", body: JSON.stringify({ deployId: id }) });
      el("rollbackText").textContent = (r.body && (r.body.message || r.body.error)) || "Rollback request sent.";
      refreshAudit();
    };
  }
}
el("drillBtn").onclick = async () => {
  el("drillBtn").disabled = true;
  el("backupText").textContent = "Restoring the backup into a scratch file…";
  await api("/api/backup/drill", { method: "POST", body: "{}" });
  el("drillBtn").disabled = false;
  refreshBackup();
  refreshAudit();
};

function refreshAll() {
  refreshAllowlist();
  refreshScans();
  refreshAudit();
  refreshSchedule();
  refreshBackup();
  refreshDropbox();
  refreshRollback();
  refreshDashboard();
  if (currentTab === "tests") refreshTests();
  if (currentTab === "usage") refreshUsage();
  if (currentTab === "aeos") refreshAeos();
  if (currentTab === "relationships") refreshRelationships();
  if (currentTab === "eees") refreshEees();
  if (currentTab === "delivery") refreshDelivery(false);

}

el("tokenSave").onclick = async () => {
  const v = el("tokenInput").value.trim();
  if (!v) return;
  el("tokenSave").disabled = true;
  const status = await signIn(v);
  el("tokenSave").disabled = false;
  if (status === 429) return askForToken("Too many wrong tries. Wait a minute, then paste it again.");
  if (status !== 200) return askForToken(WRONG);
  el("tokenInput").value = "";
  el("tokenMsg").textContent = "";
  el("tokenBox").hidden = true;
  // Clear any "needs your token" messages left from before.
  for (const id of ["scanMsg", "scheduleMsg"]) el(id).textContent = "";
  // The data is private, so load it now that the page is signed in.
  refreshAll();
};

el("signOut").onclick = async () => {
  await api("/api/session/end", { method: "POST", body: "{}" });
  location.reload();
};

refreshKillSwitch();
// Runs after the rest of this script, so everything below is defined.
(async () => {
  await migrateOldToken();
  for (const d of pendingDomains()) watchProof(d);
  refreshAll();
})();

// --- Health dashboard --------------------------------------------------------
// One table row per app, one column per criterion. A cell shows the measured
// score (secval checked it) when there is one, else the latest pasted
// estimate. Clicking an app or a cell opens its evidence and infrastructure.
const tone = (n) => (n >= 85 ? "good" : n >= 65 ? "mid" : "bad");
const day = (iso) => esc(formatDate(iso));

function scoreHtml(s, main) {
  const ev = `<details><summary>why</summary><ul>${s.evidence
    .map((e) => `<li>${esc(e)}</li>`)
    .join("")}<li>${day(s.at)}</li></ul></details>`;
  const fail = (s.failingNow || [])
    .map((f) => `<div class="note"><b>Failing now:</b> <a href="${esc(f.url)}" target="_blank" rel="noopener">${esc(f.name)}</a></div>`)
    .join("");
  return main
    ? `<div class="num ${tone(s.score)}">${s.score}<span class="tag ${s.source}">${s.source}</span></div>${fail}${ev}`
    : `<div class="alt">${s.score} <span class="tag ${s.source}">${s.source}</span></div>${ev}`;
}

// The Database criterion's checklist (same as reports/database-checklist.md).
const DB_RULES = `<details class="note"><summary>How the Database score is worked out</summary>
<p>Ten rules, 10 points each (10 = done, 5 = partly, 0 = missing).</p><ol>${[
  "One master database: all business data in one place, copies are only copies.",
  "No duplicated data: each fact stored once.",
  "Links between records: every required link is a foreign key the database enforces and checks (independent tables do not count against it).",
  "Unique IDs and rules: primary keys, unique and not-null rules.",
  "Versioned schema changes: tracked migrations, never by hand.",
  "Backups and proven restores: automatic, off-server, restore tested.",
  "Indexes on main lookups.",
  "Sensitive data protected: passwords hashed, personal data minimal or masked.",
  "No secrets in code: database passwords come from settings.",
  "Clear naming and a documented schema.",
].map((r) => `<li>${r}</li>`).join("")}</ol></details>`;

// The SEO and GEO checklists (same as reports/seo-checklist.md and geo-checklist.md).
const rulesNote = (title, rules) => `<details class="note"><summary>${title}</summary>
<p>Ten rules, 10 points each (10 = done, 5 = partly, 0 = missing). Rated for 10bonds and eendigo only, and not counted in the overall score.</p><ol>${rules
  .map((r) => `<li>${r}</li>`).join("")}</ol></details>`;
const SEO_RULES = rulesNote("How the SEO score is worked out", [
  "Google and Bing can read the site: robots.txt allows them, no stray noindex, one canonical address.",
  "Sitemap sent to Google Search Console and Bing Webmaster Tools.",
  "Pages indexed: most sitemap pages are in Google's and Bing's index.",
  "No crawl errors: no broken pages, server errors or redirect chains.",
  "Titles and descriptions: unique, the right length, with the main search words.",
  "Content covers the topics people search for, with enough depth.",
  "Structured data (schema.org) that Google can read.",
  "Fast and phone-friendly (Core Web Vitals).",
  "Backlinks: other relevant websites link to the site.",
  "Found in search: the site shows on page 1 for its target searches.",
]);
const GEO_RULES = rulesNote("How the GEO score is worked out", [
  "AI crawlers allowed: robots.txt lets ChatGPT, Claude, Perplexity, Copilot and Google read the public pages.",
  "llms.txt: a short guide to the site for AI assistants.",
  "Readable without JavaScript: the main text is in the page itself.",
  "Answer-first content: pages start with a short direct answer, question headings, FAQs.",
  "Clear identity: Organization data and links to the official profiles.",
  "Trust signals: named authors, sources and dates on the facts.",
  "Mentioned on other trusted sites (press, directories, LinkedIn, Wikipedia).",
  "In Bing's and Google's index (ChatGPT and Copilot search through Bing, AI Overviews through Google).",
  "Cited in AI answers to the test questions.",
  "Kept fresh: content updated within the last 12 months.",
]);

// The Secrets in Code checklist (same as reports/secrets-checklist.md).
const SECRETS_RULES = `<details class="note"><summary>How the Secrets score is worked out</summary>
<p>Ten rules, 10 points each (10 = done, 5 = partly, 0 = missing). Rated from the app's code and its full history, scanned with gitleaks. It shows the risk if the code were made public.</p><ol>${[
  "No real password, key or token in today's code.",
  "No real password, key or token anywhere in the code's history.",
  "Settings files (.env) and key files are ignored, so they can't be added by mistake.",
  "No settings or key file was ever added to the code.",
  "The app reads its passwords and keys from the host's settings.",
  "No secrets in notes, reports or docs kept with the code.",
  "Tests use obvious fake values, never real ones.",
  "Every change is scanned for secrets automatically.",
  "Any key that ever leaked has been replaced (10 if none leaked).",
  "Automatic jobs (GitHub workflows) take secrets from GitHub's secret store only.",
].map((r) => `<li>${r}</li>`).join("")}</ol></details>`;

// The Personal Data in Code checklist (same as reports/personal-data-checklist.md).
const PERSONAL_RULES = `<details class="note"><summary>How the Personal data score is worked out</summary>
<p>Ten rules, 10 points each (10 = done, 5 = partly, 0 = missing). Rated from the app's code, its full history and GitHub's pull-request copies. It shows what personal data would be exposed if the code were made public. Values are never shown, only where they are.</p><ol>${[
  "No real money data (balances, holdings, account numbers) in today's code.",
  "No real health data in today's code.",
  "No real names, emails, phones or addresses of people in today's code (beyond the owner's own alert address).",
  "No ID data (tax code, date of birth, passport, IBAN) in today's code.",
  "Real starting data lives only in the database, not in seed files.",
  "Tests and examples use made-up people and numbers.",
  "Notes files (CLAUDE.md, docs, reports) hold no personal details.",
  "No personal data anywhere in the code's history.",
  "No personal data in GitHub's pull-request copies (only GitHub Support can delete those).",
  "Every change is checked for personal data automatically.",
].map((r) => `<li>${r}</li>`).join("")}</ol></details>`;

function renderApp(a) {
  const empty = !a.areas.some((ar) => ar.measured || ar.estimate);
  const areas = empty
    ? '<div class="note">No evidence yet. Prove ownership for measured checks, or paste a report.</div>'
    : a.areas
    .filter((ar) => ar.applies !== false)
    .map((ar) => {
      const main = ar.measured;
      const second = ar.estimate ? `<div class="alt">written note, not counted:</div>` + scoreHtml(ar.estimate, false) : "";
      return `<div class="area"><div class="name">${esc(ar.label)}</div>${
        (main ? scoreHtml(main, true) : '<div class="alt">not measured</div>') + second
      }</div>`;
    })
    .join("");
  const grid = empty ? areas : `<div class="areas">${areas}</div>`;
  const infra = `<table class="infra"><tbody>${a.infra
    .map(
      (f) => `<tr><td class="muted">${esc(f.label)}</td><td>${
        f.value
          ? `${esc(f.value)} <span class="tag ${f.source}">${f.source}</span>`
          : '<span class="muted">not known yet</span>'
      }<div class="note" style="margin:0">${esc(f.note)}${f.at ? " " + day(f.at) : ""}</div></td></tr>`,
    )
    .join("")}</tbody></table>`;
  const other = a.other.length
    ? `<div class="note">Also in the last report: ${a.other
        .map((o) => `${esc(o.label)} ${o.score}`)
        .join(", ")}</div>`
    : "";
  return `<div class="app">
    <div class="apphead">
      <code>${esc(a.host)}</code>
      ${a.overall !== null ? `<span class="overall ${tone(a.overall)}">${a.overall}</span><span class="muted">overall, from ${a.coverage.measured} of ${a.coverage.rated} areas measured${a.coverage.estimateOnly ? ` (${a.coverage.estimateOnly} only estimated, not counted)` : ""}</span>` : ""}
      ${a.proven ? "" : '<span class="badge">unproven: no measured checks</span>'}
      <span class="muted">${a.reports} report(s) pasted</span>
    </div>
    ${grid}${other}${DB_RULES}${a.areas.some((ar) => ar.key === "secrets" && ar.applies) ? SECRETS_RULES : ""}${a.areas.some((ar) => ar.key === "personal" && ar.applies) ? PERSONAL_RULES : ""}${a.areas.some((ar) => ar.key === "seo" && ar.applies) ? SEO_RULES + GEO_RULES : ""}
    <h3 class="sub3">Infrastructure</h3>${infra}
  </div>`;
}

// Short column names; the full criterion name is the column's tooltip.
const SHORT = {
  security: "Security", secrets: "Secrets", personal: "Personal data", privacy: "Privacy", integrity: "Integrity", persistence: "Backup & recovery",
  database: "Database", ux: "UX", performance: "Speed", reliability: "Reliability",
  code: "Code", deploy: "Deploy & ops", seo: "SEO", geo: "GEO",
};
let dashData = [];
let openHost = null;

function cellHtml(a, ar) {
  const label = `data-label="${esc(SHORT[ar.key] || ar.label)}"`;
  if (ar.applies === false) return `<td class="cell none" ${label} title="${esc(ar.label)}: not rated for this app">-</td>`;
  const s = ar.measured;
  if (!s && ar.estimate) {
    // Written estimate: grey "E", never counted in the overall score.
    const e = ar.estimate;
    const tip = `${ar.label}: ${e.score}% ESTIMATE from a written report (${formatDate(e.at)}), not measured and not counted in the overall score.\n${e.evidence.join("\n")}`;
    return `<td class="cell none est" ${label} title="${esc(tip)}" data-open="${esc(a.host)}">${e.score}%<sup>E</sup></td>`;
  }
  if (!s) {
    return `<td class="cell none" ${label} title="${esc(ar.label)}: not measured, no estimate" data-open="${esc(a.host)}">not measured</td>`;
  }
  const mark = s.source === "measured" ? "M" : "E";
  const tip = `${ar.label}: ${s.score}% (${s.source}, ${formatDate(s.at)})\n${s.evidence.join("\n")}`;
  return `<td class="cell ${tone(s.score)} ${s.source}" ${label} title="${esc(tip)}" data-open="${esc(a.host)}">${s.score}%<sup>${s.failingNow ? "failing now" : mark}</sup></td>`;
}

// "Lenovo AI" column: Yes / No per app (connected to the Lenovo's local AI or not).
function lenovoCell(a) {
  const l = a.lenovo || { status: "not-measured", summary: "not measured" };
  const label = 'data-label="Lenovo AI"';
  const tip = esc("Lenovo AI: " + l.summary);
  const open = `data-open="${esc(a.host)}"`;
  if (l.status === "not-connected") return `<td class="cell none" ${label} title="${tip}" ${open}>not connected</td>`;
  if (l.status === "ok") return `<td class="cell good" ${label} title="${tip}" ${open}>Yes</td>`;
  if (l.status === "alert" || l.status === "fail") return `<td class="cell bad" ${label} title="${tip}" ${open}>Yes, failing</td>`;
  return `<td class="cell none" ${label} title="${tip}" ${open}>not measured</td>`;
}

function renderTable(apps) {
  if (!apps.length) return "No apps on the allowlist yet.";
  const head = apps[0].areas
    .map((ar) => `<th title="${esc(ar.label)}">${esc(SHORT[ar.key] || ar.label)}</th>`)
    .join("") + '<th title="Is the Lenovo local AI connected to this app?">Lenovo AI</th>';
  const rows = apps
    .map(
      (a) => `<tr>
        <th class="appname"><button class="link" data-open="${esc(a.host)}">${esc(a.host)}</button></th>
        ${a.overall === null ? '<td class="cell none" data-label="Overall">–</td>' : `<td class="cell ${tone(a.overall)} overallc" data-label="Overall">${a.overall}%</td>`}
        ${a.areas.map((ar) => cellHtml(a, ar)).join("")}${lenovoCell(a)}
      </tr>`,
    )
    .join("");
  return `<div class="tablewrap"><table class="dash"><thead><tr><th class="appname">App</th><th>Overall</th>${head}</tr></thead><tbody>${rows}</tbody></table></div>`;
}

function renderDetail() {
  const a = dashData.find((x) => x.host === openHost);
  el("dashDetail").innerHTML = a
    ? `<div class="row" style="align-items:center"><strong style="flex:1">Details: ${esc(a.host)}</strong><button class="ghost" id="closeDetail">Close</button></div>${renderApp(a)}`
    : "";
  if (a) el("closeDetail").onclick = () => { openHost = null; renderDetail(); };
}

document.addEventListener("click", (ev) => {
  const host = ev.target.closest?.("[data-open]")?.dataset.open;
  if (!host) return;
  openHost = openHost === host ? null : host;
  renderDetail();
  if (openHost) el("dashDetail").scrollIntoView({ behavior: "smooth", block: "start" });
});

async function refreshDashboard() {
  const { ok, body } = await api("/api/dashboard");
  if (!ok) return;
  dashData = body;
  el("dash").innerHTML = renderTable(body);
  el("dash").className = "";
  renderDetail();
  const sel = el("reportApp");
  const current = sel.value;
  sel.innerHTML = body.map((a) => `<option value="${esc(a.host)}">${esc(a.host)}</option>`).join("");
  if (current) sel.value = current;
}

el("checkNowBtn").onclick = async () => {
  el("checkNowBtn").disabled = true;
  el("dashMsg").textContent = "Checking all proven apps…";
  const { ok, body } = await api("/api/dashboard/check-now", { method: "POST", body: "{}" });
  el("dashMsg").textContent = ok ? `Checked ${body.checked} app(s).` : "Could not check: " + (body.error || "error");
  el("checkNowBtn").disabled = false;
  refreshDashboard();
};

let guessTimer;
el("reportText").addEventListener("input", () => {
  clearTimeout(guessTimer);
  guessTimer = setTimeout(async () => {
    const text = el("reportText").value;
    if (!text.trim() || !signedIn) return;
    const { ok, body } = await api("/api/dashboard/guess", { method: "POST", body: JSON.stringify({ text }) });
    if (ok && body.host) el("reportApp").value = body.host;
  }, 400);
});

el("reportBtn").onclick = async () => {
  const text = el("reportText").value;
  if (!text.trim()) { el("reportMsg").textContent = "Paste a report first."; return; }
  const { ok, body } = await api("/api/dashboard/report", {
    method: "POST",
    body: JSON.stringify({ app: el("reportApp").value, text }),
  });
  if (!ok) {
    el("reportMsg").textContent = "Not saved: " + (body.error || "error");
    return;
  }
  const facts = body.infra.length ? ` and ${body.infra.length} infrastructure fact(s)` : "";
  el("reportMsg").textContent = `Saved ${body.scores.length} score(s)${facts} for ${body.host}${
    body.scores.length ? ": " + body.scores.map((s) => `${s.label} ${s.score}`).join(", ") : ""
  }.`;
  el("reportText").value = "";
  refreshDashboard();
  refreshAudit();
};

setInterval(refreshDashboard, 60 * 60_000); // hourly; scans, checks and saved reports refresh it at once

// --- Usage counters ----------------------------------------------------------
// GitHub, Render, Fly and Backblaze use against the free allowances. The server
// reads them with read-only tokens and keeps the result for 15 minutes.
const STATUS_BADGE = {
  ok: '<span class="badge ok">connected</span>',
  "not-connected": '<span class="badge">not connected</span>',
  error: '<span class="badge sev high">error</span>',
  info: '<span class="badge">no counters</span>',
};
const fmt = (n, unit) =>
  unit === "USD" ? "$" + Number(n).toFixed(2) : Number(n).toLocaleString("en-US") + " " + unit;

function meterHtml(m) {
  const tag = m.estimate ? ' <span class="tag estimate">E</span>' : "";
  if (m.used === null) {
    return `<div class="umeter"><div class="ul"><span>${esc(m.label)}${tag}</span><span class="muted">not available</span></div>${m.note ? `<div class="note">${esc(m.note)}</div>` : ""}</div>`;
  }
  let bar = "";
  let cls = "";
  let value = esc(fmt(m.used, m.unit));
  if (m.limit) {
    const pct = Math.round((m.used / m.limit) * 100);
    cls = pct >= 90 ? "bad" : pct >= 70 ? "mid" : "good";
    value = `${esc(fmt(m.used, m.unit))} of ${esc(fmt(m.limit, m.unit))} (${pct}%)`;
    bar = `<div class="ubar" aria-hidden="true"><span class="${cls}" style="width:${Math.min(100, pct)}%"></span></div>`;
  } else if (m.unit === "USD") {
    cls = m.used > 0 ? "mid" : "good";
  }
  return `<div class="umeter"><div class="ul"><span>${esc(m.label)}${tag}</span><span class="uv ${cls}${m.unit === "USD" && isBigCost(m.used) ? " bigcost" : ""}">${value}</span></div>${bar}${m.note ? `<div class="note">${esc(m.note)}</div>` : ""}</div>`;
}

const lineMetric = (m) => {
  const isUsd = m.unit.startsWith("USD");
  const text = esc(isUsd ? "$" + Number(m.value).toFixed(2) + m.unit.slice(3) : fmt(m.value, m.unit));
  return `<b${isUsd && isBigCost(m.value) ? ' class="bigcost"' : ""}>${text}</b> ${esc(m.label.toLowerCase())}${m.estimate ? ' <span class="tag estimate">E</span>' : ""}`;
};

function appCardHtml(a, providers) {
  const off = providers.filter((p) => p.status === "not-connected" || p.status === "error").map((p) => p.name);
  const lines = a.lines.length
    ? a.lines
        .map(
          (l) => `<div class="uline"><div class="un">${esc(l.provider)}: ${esc(l.name)}${l.note ? ` <span class="muted">(${esc(l.note)})</span>` : ""}</div>
          <div class="um">${l.metrics.length ? l.metrics.map(lineMetric).join(" · ") : "no numbers yet"}</div></div>`,
        )
        .join("")
    : `<div class="note">Nothing found for this app${off.length ? ` (not connected yet: ${esc(off.join(", "))})` : " on GitHub, Render or Fly"}.</div>`;
  return `<div class="uprov"><h3>${esc(a.app)}</h3>${lines}</div>`;
}

async function refreshUsage(force) {
  const { ok, status, body } = await api("/api/usage" + (force ? "?refresh=1" : ""));
  if (!ok) {
    const msg = status === 401 ? NEED_TOKEN : "Could not load usage: " + (body.error || status);
    el("usageApps").textContent = msg;
    el("usageList").textContent = msg;
    return;
  }
  el("usageApps").innerHTML = `<div class="ugrid">${body.byApp.map((a) => appCardHtml(a, body.providers)).join("")}</div>`;
  el("usageList").innerHTML = `<div class="ugrid">${body.providers
    .map(
      (p) => `<div class="uprov">
        <h3>${esc(p.name)} ${STATUS_BADGE[p.status] || ""}</h3>
        ${p.meters.map(meterHtml).join("")}
        ${p.message ? `<div class="note">${esc(p.message)}</div>` : ""}
        ${p.noSplit ? `<div class="note">${esc(p.noSplit)}</div>` : ""}
        ${p.items.length ? `<ul>${p.items.map((i) => `<li>${esc(i.name)}: ${esc(i.detail)}</li>`).join("")}</ul>` : ""}
        <div style="margin-top:8px"><a href="${esc(p.link)}" target="_blank" rel="noopener noreferrer">Open ${esc(p.name)} billing page</a></div>
      </div>`,
    )
    .join("")}</div>`;
  el("usageMsg").textContent = "Last checked " + formatDateTime(body.cachedAt);
}

const APP_MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
// Dates shown to people are written like "03 Nov 2026" (CLAUDE.md); with a time: "03 Nov 2026, 14:05" (local time).
function niceDate(iso, withTime) {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return String(iso);
  const day = `${String(d.getDate()).padStart(2, "0")} ${APP_MONTHS[d.getMonth()]} ${d.getFullYear()}`;
  return withTime ? `${day}, ${String(d.getHours()).padStart(2, "0")}:${String(d.getMinutes()).padStart(2, "0")}` : day;
}
// "2026-11-05 12:31 UTC" (as written in HANDOFF.md) -> "05 Nov 2026, 12:31 UTC"
const niceCheckpoint = (t) => String(t).replace(/(\d{4})-(\d{2})-(\d{2})/, (_m, y, mo, dd) => `${dd} ${APP_MONTHS[Number(mo) - 1]} ${y},`);

// --- AEOS compliance ----------------------------------------------------------
// Read-only view of data that scripts/aeos/collect.py wrote after running each app's own
// checks. Never live: the date it was collected is always shown, and old data gets a banner.
const yn = (ok) => (ok ? '<span class="badge ok">yes</span>' : '<span class="badge sev high">no</span>');
const safePrUrl = (u) => (typeof u === "string" && u.startsWith("https://github.com/") ? u : null);

function aeosAppHtml(a) {
  if (!a.installed) {
    return `<div class="uprov"><h3>${esc(a.application)}</h3><div class="note">Not enrolled: AEOS is not installed here yet. Score 0.</div></div>`;
  }
  const line = (name, value) => `<div class="uline"><div class="un">${esc(name)}</div><div class="um">${value}</div></div>`;
  const b = a.backlog;
  const pr = a.pr && safePrUrl(a.pr.html_url);
  const prText = pr
    ? `<a href="${esc(pr)}" rel="noopener noreferrer" target="_blank">PR #${esc(a.pr.number ?? "")}</a> ${esc(a.pr.state)}${a.pr.draft ? ", draft" : ""}, mergeable: ${esc(a.pr.mergeable_state || "unknown")}`
    : "no pull request recorded";
  const fs = a.fresh_session ? `${esc(a.fresh_session.passed)} of ${esc(a.fresh_session.total)} passed` : "not tested";
  const score = Math.round(a.score);
  const cls = score >= 85 ? "good" : score >= 60 ? "mid" : "bad";
  const parts = a.score_parts
    ? Object.entries(a.score_parts).map(([k, v]) => `${k.replace(/_/g, " ")} ${v}`).join(", ")
    : "";
  return `<div class="uprov">
    <h3>${esc(a.application)} <span class="uv ${cls}">${score}/100</span></h3>
    ${line("AEOS version", `${esc(a.aeos_version || "unknown")} · installed ${yn(true)}`)}
    ${line("Validation (hash, config, state files, hook)", a.validate ? (a.validate.ok ? '<span class="badge ok">passed</span>' : `<span class="badge sev high">failed</span> ${esc((a.validate.output || []).slice(1, 3).join("; "))}`) : "not run")}
    ${line("AEOS tests in the repo", a.own_tests ? `${esc(a.own_tests.ran)} ran, ${a.own_tests.ok ? '<span class="badge ok">passed</span>' : '<span class="badge sev high">failed</span>'}` : "not run")}
    ${line("Tasks", b ? `${esc(b.total)} recorded: ${esc(b.verified)} verified, ${esc(b.unverified)} not verified · open P0/P1: <b>${esc(b.open_p0_p1)}</b>` : "no task register")}
    ${line("Open blockers", esc(a.open_blockers ?? 0))}
    ${line("Pull request", prText)}
    ${line("Fresh-session tests", fs)}
    ${line("Release readiness", esc(a.release_readiness || "unknown"))}
    ${line("Approvals still needed", esc((a.outstanding_approvals || []).join("; ") || "none recorded"))}
    ${a.unverified_items && a.unverified_items.length ? line("Not verified", esc(a.unverified_items.join("; "))) : ""}
    ${a.last_checkpoint ? line("Last checkpoint", esc(niceCheckpoint(a.last_checkpoint))) : ""}
    <div class="note" title="${esc(parts)}">Score parts: ${esc(parts)}</div>
  </div>`;
}

async function refreshAeos() {
  const { ok, status, body } = await api("/api/aeos");
  if (!ok) {
    const msg = status === 401 ? NEED_TOKEN : "Could not load AEOS data: " + (body.error || status);
    el("aeosSummary").textContent = msg;
    el("aeosApps").innerHTML = "";
    el("aeosBanner").textContent = "";
    return;
  }
  const banner = el("aeosBanner");
  if (body.status === "no-data" || body.status === "invalid") {
    banner.innerHTML = `<strong>${body.status === "no-data" ? "No data yet." : "Data cannot be shown."}</strong> ${esc(body.error || "")} ${esc(body.refresh || "")}`;
    el("aeosSummary").textContent = "";
    el("aeosApps").innerHTML = "";
    el("aeosBasis").textContent = "";
    el("aeosMsg").textContent = "";
    return;
  }
  banner.innerHTML =
    body.status === "stale"
      ? `<strong>This data is ${esc(Math.round(body.ageDays))} days old.</strong> It may no longer match the repositories. ${esc(body.refresh)}`
      : "";
  const s = body.summary;
  el("aeosSummary").innerHTML = `<div class="uline"><div class="un">${esc(s.apps)} apps · installed ${esc(s.installed)} · validation passed ${esc(s.validationOk)} · AEOS tests passing ${esc(s.testsPassing)}</div>
    <div class="um">Average score <b>${esc(s.averageScore)}/100</b> · tasks verified ${esc(s.verifiedTasks)}, not verified ${esc(s.unverifiedTasks)} · open P0/P1 <b>${esc(s.openP0P1)}</b> · not verified items ${esc(s.unverifiedItems)} · approvals still needed ${esc(s.outstandingApprovals)}</div></div>`;
  el("aeosApps").innerHTML = `<div class="ugrid">${body.apps.map(aeosAppHtml).join("")}</div>`;
  el("aeosBasis").textContent =
    "Out of 100: " + Object.entries(body.scoreBasis).map(([k, v]) => `${k.replace(/_/g, " ")} ${v}`).join(", ") +
    ". Each part is all-or-nothing and comes from a check that was actually run when the data was collected.";
  el("aeosMsg").textContent = "Collected " + niceDate(body.collectedAt, true) + " (not live).";
}

// --- Database relationships ---------------------------------------------------
// Required foreign keys per app (docs/database-relationships.md). Every percentage shows
// its numerator and denominator; anything not measured and reviewed says so.
const relBasis = (b) => (b === "verified" ? '<span class="badge ok">verified</span>' : b === "provisional" ? '<span class="badge">provisional</span>' : '<span class="badge sev medium">unverified</span>');
const relFact = (f) => (f && f.value !== null ? `${esc(f.value)}${f.basis === "measured" ? "" : ` <small>${esc(f.basis)}</small>`}` : '<span class="sev medium">UNVERIFIED</span>');
const relNum = (n) => (n === null || n === undefined ? '<span class="sev medium">UNVERIFIED</span>' : esc(n));
const relRatio = (r) => (r.pct === null ? `<span class="sev medium">UNVERIFIED</span><small>${esc(r.text.replace(/^UNVERIFIED: /, ""))}</small>` : `${esc(r.text)} ${relBasis(r.basis)}`);

function relRow(a) {
  const td = (label, html, cls = "") => `<td class="${cls}" data-label="${esc(label)}">${html}</td>`;
  return `<tr>${td("App", `${esc(a.app)} <span class="relstat ${esc(a.status)}">${esc(a.status)}</span>`, "app")}${td("Total tables", relFact(a.totalTables), "n")}${td("FK-linked tables", relFact(a.linkedTables), "n")}${td("Independent tables", relFact(a.independentTables), "n")}${td("Unresolved tables", relNum(a.unresolvedTables), "n")}${td("Required FKs", relNum(a.requiredFks), "n")}${td("Valid FKs", relFact(a.validFks), "n")}${td("Missing/invalid FKs", relNum(a.missingOrInvalid), "n")}${td("FK coverage", relRatio(a.fkCoverage))}${td("Classification", relRatio(a.classification))}</tr>`;
}

function relAppHtml(a) {
  const line = (name, value) => `<div class="uline"><div class="un">${esc(name)}</div><div class="um">${value}</div></div>`;
  const list = (xs) => (xs && xs.length ? `<ul>${xs.map((x) => `<li>${esc(x)}</li>`).join("")}</ul>` : "none");
  const orphans = a.orphanIssues.length
    ? `<ul>${a.orphanIssues.map((o) => `<li><b>${esc(o.rows)}</b> rows: ${esc(o.link)} (${esc(o.basis)}). ${esc(o.status)}</li>`).join("")}</ul>`
    : "none recorded";
  const b = a.backlog;
  return `<div class="uprov">
    <h3>${esc(a.app)} <span class="relstat ${esc(a.status)}">${esc(a.status)}</span></h3>
    <div class="note">${esc(a.line)}</div>
    ${line("Why this status", esc(a.statusWhy.join("; ") || "all checks met"))}
    ${line("Schemas", esc(a.schemas.map((s) => `${s.name} ${s.tables}${s.note ? ` (${s.note})` : ""}`).join(" · ")))}
    ${line("Discovery (investigated candidates)", relRatio(a.discovery))}
    ${line("Independent tables", relRatio(a.independent))}
    ${line("Backlog", `valid ${relFact(b.valid)} · missing ${relFact(b.missing)} · not validated or invalid ${relNum(b.notValidatedOrInvalid)} · candidates open ${relFact(b.candidatesOpen)} · justified non-FK ${relFact(b.exceptions)} · orphan issues <b>${esc(b.orphanIssues)}</b>`)}
    ${line("Orphan data", orphans)}
    ${a.links ? line("Required links (measured live)", `<ul>${a.links.map((l) => `<li>${esc(l.child)}.${esc(l.columns)} → ${esc(l.parent)}.${esc(l.parentColumns)}: <b>${esc(l.status)}</b>${l.orphans ? `, ${esc(l.orphans)} orphan rows` : ""}${l.indexed ? "" : ", no index"}</li>`).join("")}</ul>`) : ""}
    ${a.ownerClaim ? line("Owner's own figures (not verified)", esc(a.ownerClaim)) : ""}
    ${line("Limits of the evidence", list(a.discoveryLimits))}
    ${line("Next steps", list(a.nextSteps))}
    ${line("Pull requests", esc(a.prs.join(", ") || "none"))}
    ${line("Independent review", esc(a.review))}
    <div class="note">Source: ${esc(a.source)}</div>
  </div>`;
}

async function refreshRelationships() {
  const { ok, status, body } = await api("/api/db-relationships");
  if (!ok) {
    el("relTable").textContent = status === 401 ? NEED_TOKEN : "Could not load the relationship register: " + (body.error || status);
    el("relApps").innerHTML = "";
    return;
  }
  el("relBanner").innerHTML = body.status === "ok" ? "" : `<strong>${body.status === "no-data" ? "No register yet." : "Register cannot be shown."}</strong> ${esc(body.error || "")}`;
  const head = ["App", "Total tables", "FK-linked tables", "Independent tables", "Unresolved tables", "Required FKs", "Valid FKs", "Missing/invalid FKs", "FK coverage", "Classification"];
  el("relTable").innerHTML = body.apps.length
    ? `<table class="rel"><thead><tr>${head.map((h) => `<th scope="col">${esc(h)}</th>`).join("")}</tr></thead><tbody>${body.apps.map(relRow).join("")}</tbody></table>`
    : "";
  el("relApps").innerHTML = `<div class="ugrid" style="margin-top:12px">${body.apps.map(relAppHtml).join("")}</div>`;
  el("relMsg").textContent = body.collectedAt ? `Register recorded ${niceDate(body.collectedAt, true)}; Secval is measured live.` : "";
}

// --- EEES v1.0 quality standard ---------------------------------------------------
// 30 dimensions per app from eees/evidence/*.json plus Secval's own monitors.
// The assured score is conservative: UNKNOWN counts as 0 and hard gates cap it.
// Every number opens to its checks and evidence; nothing here is a decoration.
const eeesCls = (n) => (n === null || n === undefined ? "" : n >= 8 ? "good" : n >= 5 ? "mid" : "bad");
const eeesNum = (n) => (n === null || n === undefined ? "–" : Number(n).toFixed(1));
const EEES_STATUS = { verified: "verified", failed: "FAILED", unknown: "UNKNOWN", na: "N/A" };
let eeesData = null;

function eeesRow(a) {
  const td = (label, html, cls = "") => `<td class="${cls}" data-label="${esc(label)}">${html}</td>`;
  const dom = (id) => {
    const d = a.domains.find((x) => x.id === id);
    return d && d.assured !== null ? `<span class="eq ${eeesCls(d.assured)}">${eeesNum(d.assured)}</span>` : "N/A";
  };
  const ver = a.productionVersion ? `${esc(a.productionVersion.sha || "unknown")}<small>${esc(niceDate(a.productionVersion.checkedAt))}</small>` : '<span class="sev medium">UNKNOWN</span>';
  const trend = a.trend ? `${a.trend.delta >= 0 ? "+" : ""}${esc(a.trend.delta)}<small>since ${esc(niceDate(a.trend.date))}</small>` : "<small>first assessment</small>";
  const rel = a.releaseStatus === "BLOCKED" ? "sev high" : a.releaseStatus === "NOT READY" ? "sev medium" : "badge ok";
  return `<tr>${td("App", `<button class="link" data-eees="${esc(a.id)}">${esc(a.name)}</button>${a.kind === "subsystem" ? `<small>part of ${esc(a.parent)} (not in ESII)</small>` : ""}`, "app")}${td("Production version", ver, "n")}${td("Assured /10", `<b class="eq ${eeesCls(a.assured)}">${eeesNum(a.assured)}</b>${a.cap !== null ? `<small>capped at ${esc(a.cap)}</small>` : ""}`, "n")}${["DATA", "SEC", "BIZ", "OPS", "ENG"].map((id) => td(id, dom(id), "n")).join("")}${td("Audit coverage", `${esc(a.coverage)}%`, "n")}${td("Production confidence", `${esc(a.productionConfidence.label)}<small>${esc(a.productionConfidence.pct)}%</small>`, "n")}${td("Critical findings", `<b>${esc(a.criticalFindings.length)}</b>`, "n")}${td("Last independent verification", a.lastIndependentVerification ? esc(niceDate(a.lastIndependentVerification)) : "none yet", "n")}${td("Trend", trend, "n")}${td("Release status", `<span class="${rel}">${esc(a.releaseStatus)}</span>`)}</tr>`;
}

function eeesCheckHtml(c) {
  const ev = c.evidence.length
    ? `<ul>${c.evidence.map((e) => `<li>${esc(e.kind)}, ${esc(e.environment)}, ${esc(niceDate(e.date))}${e.reviewer ? `, reviewer ${esc(e.reviewer)}` : ""}: <code>${esc(e.link)}</code></li>`).join("")}</ul>`
    : "";
  const st = c.status === "verified" ? "badge ok" : c.status === "failed" ? "sev high" : "sev medium";
  return `<div class="uline"><div class="un">${esc(c.id)} ${esc(c.title)} <span class="${st}">${esc(EEES_STATUS[c.status])}</span>${c.level ? ` <span class="badge">${esc(c.level)}, credit ${esc(Math.round(c.credit * 100))}%</span>` : ""}</div>
    <div class="um">${c.note ? `${esc(c.note)}. ` : ""}${c.reason ? `<i>${esc(c.reason)}</i>. ` : ""}Test: ${esc(c.acceptance)} <small>(${esc(c.method)}, ${esc(c.cadence)}; source: ${esc(c.source)}${c.references.length ? `; ${esc(c.references.join(", "))}` : ""})</small></div>${ev}</div>`;
}

function eeesDimHtml(d) {
  const n = d.counts;
  const score = d.state === "na" ? "N/A" : d.state === "unknown" ? "UNKNOWN (0)" : eeesNum(d.adjusted);
  return `<details class="eeesdim"><summary><span class="eq ${d.state === "scored" ? eeesCls(d.adjusted) : "mid"}">${esc(score)}</span> ${esc(d.id)} ${esc(d.name)} <small>(${esc(d.effectiveWeight)}% · ${n.verified} verified, ${n.failed} failed, ${n.unknown} unknown${n.na ? `, ${n.na} N/A` : ""} of ${n.required})</small></summary>
    <div class="note"><b>10/10 means:</b> ${esc(d.definitionOf10)}</div>
    <div class="note">Raw ${eeesNum(d.raw)} · evidence-adjusted ${eeesNum(d.adjusted)} · evidence date ${d.evidenceDate ? esc(niceDate(d.evidenceDate)) : "none"} · environments ${esc(d.environments.join(", ") || "none")} · reviewers ${esc(d.reviewers.join(", ") || "none")}${d.naJustification ? ` · N/A: ${esc(d.naJustification)}` : ""}</div>
    ${d.defects.length ? `<div class="note"><b>Open defects:</b> ${d.defects.map((x) => `${esc(x.id)} ${esc(x.severity)} (${esc(x.status)}) ${esc(x.title)}`).join("; ")}</div>` : ""}
    ${d.checks.map(eeesCheckHtml).join("")}
  </details>`;
}

function eeesAppHtml(a) {
  const line = (name, value) => `<div class="uline"><div class="un">${esc(name)}</div><div class="um">${value}</div></div>`;
  const list = (xs) => (xs && xs.length ? `<ul>${xs.map((x) => `<li>${esc(x)}</li>`).join("")}</ul>` : "none");
  const gates = `<ul>${a.gates.map((g) => `<li><b>${esc(g.id)}</b> ${esc(g.status.toUpperCase())}${g.applied ? ` (caps at ${esc(g.cap)})` : ""}: ${esc(g.text)}. <i>${esc(g.reason)}</i></li>`).join("")}</ul>`;
  const rgates = a.releaseGates.map((r) => `${esc(r.id)} ${esc(r.status.toUpperCase())}`).join(" · ");
  const imp = a.improvements.slice(0, 10);
  const imps = imp.length
    ? `<ol>${imp.map((i) => `<li><b>${esc(i.check || i.dimension)} ${esc(i.title)}</b> (${esc(i.realOrUnverified)}, +${esc(i.expectedGain)} points). ${esc(i.why)}. Impact: ${esc(i.businessImpact)}. Effort: ${esc(i.effort)}. Risk: ${esc(i.risk)}. Owner: ${esc(i.owner)}.${i.defects.length ? ` Defects: ${esc(i.defects.join(", "))}.` : ""} Proof needed: ${esc(i.testsToClose)}</li>`).join("")}</ol>${a.improvements.length > 10 ? `<div class="note">${a.improvements.length - 10} more in /api/eees.</div>` : ""}`
    : "none below 9.5";
  return `<div class="app">
    <div class="apphead"><span class="overall ${eeesCls(a.assured)}">${eeesNum(a.assured)}</span><h3 class="sub3" style="margin:0">${esc(a.name)}</h3>
      <span class="note">tier ${esc(a.tier)} · owner ${esc(a.owner)} · assessed ${a.assessedAt ? esc(niceDate(a.assessedAt)) : "never"}</span></div>
    ${line("How the score is made", `weighted evidence-adjusted ${eeesNum(a.weighted)}${a.cap !== null ? `, capped at ${esc(a.cap)} by hard gates` : ""} → assured <b>${eeesNum(a.assured)}</b>. Raw share of verified checks (no ceilings, not an assurance figure): ${eeesNum(a.raw)}.`)}
    ${line("Release status", `<b>${esc(a.releaseStatus)}</b>. ${esc(a.releaseReasons.join("; "))}. Release gates: ${rgates}. A ready status still needs Livio's exact-SHA approval.`)}
    ${line("Production-readiness threshold", `<b>${esc(a.readiness.label)}</b>${a.readiness.unmet.length ? `: ${esc(a.readiness.unmet.join("; "))}` : ""}`)}
    ${line("Hard gates", gates)}
    ${line("Critical findings", list(a.criticalFindings))}
    ${line("Recommended improvements (highest business risk first)", imps)}
    ${a.defectRegister ? line("Defect register", `${esc(Object.entries(a.defectRegister.counts).map(([k, v]) => `${k} ${v}`).join(" · "))}. ${esc(a.defectRegister.note || "")} <code>${esc(a.defectRegister.link)}</code>`) : ""}
    ${a.notes.length ? line("Notes", list(a.notes)) : ""}
    <h3 class="sub3">30 dimensions (open one to see its checks and evidence)</h3>
    ${a.domains.map((dom) => `<h3 class="tgroup">${esc(dom.name)} · ${dom.assured === null ? "N/A" : eeesNum(dom.assured)} · ${esc(dom.weight)}%</h3>${a.dimensions.filter((d) => d.domain === dom.id).map(eeesDimHtml).join("")}`).join("")}
  </div>`;
}

function showEeesApp(id) {
  const a = eeesData && eeesData.apps.find((x) => x.id === id);
  el("eeesDetail").innerHTML = a ? eeesAppHtml(a) : "";
}

async function refreshEees() {
  const { ok, status, body } = await api("/api/eees");
  if (!ok) {
    el("eeesTable").textContent = status === 401 ? NEED_TOKEN : "Could not load EEES: " + (body.error || status);
    el("eeesDetail").innerHTML = "";
    return;
  }
  eeesData = body;
  const p = body.portfolio;
  el("eeesBanner").innerHTML = body.problems.length ? `<strong>File problems:</strong> ${esc(body.problems.join("; "))}` : "";
  el("eeesSummary").innerHTML = `<div class="tsum"><span><b class="eq ${eeesCls(p.esii)}">${eeesNum(p.esii)}</b>ESII portfolio index /10</span><span><b>${esc(p.coverage)}%</b>audit coverage</span><span><b>${esc(p.appsAssessed)}/${esc(p.appsTotal)}</b>apps with evidence</span><span><b class="f">${esc(p.blocked.length)}</b>release blocked</span></div><div class="note">${esc(p.formula)}</div>`;
  const head = ["App", "Production version", "Assured /10", "DATA", "SEC", "BIZ", "OPS", "ENG", "Audit coverage", "Production confidence", "Critical findings", "Last independent verification", "Trend", "Release status"];
  el("eeesTable").innerHTML = `<table class="rel eees"><thead><tr>${head.map((h) => `<th scope="col">${esc(h)}</th>`).join("")}</tr></thead><tbody>${body.apps.map(eeesRow).join("")}</tbody></table>`;
  el("eeesTop").innerHTML = `<h3 class="sub3">Top three improvements per app</h3>${body.apps.filter((a) => a.top3.length).map((a) => `<div class="uline"><div class="un">${esc(a.name)}</div><div class="um">${a.top3.map((i) => `${esc(i.check || i.dimension)} ${esc(i.title)} (${esc(i.realOrUnverified)})`).join(" · ")}</div></div>`).join("")}`;
  el("eeesMsg").textContent = `EEES ${body.standard.version}, computed ${niceDate(body.computedAt, true)} from the evidence files and Secval's monitors.`;
  if (eeesData && el("eeesDetail").dataset.app) showEeesApp(el("eeesDetail").dataset.app);
}
el("eeesTable").addEventListener("click", (e) => {
  const b = e.target.closest("button[data-eees]");
  if (!b) return;
  el("eeesDetail").dataset.app = b.dataset.eees;
  showEeesApp(b.dataset.eees);
  el("eeesDetail").scrollIntoView({ block: "start" });
});

// --- Menus (tabs) -------------------------------------------------------------
// Each menu is a section of this one page. The address (#health, #scans,
// #tests, #usage, #aeos, #backup, #settings) picks the menu, so links and reloads keep it; the last one
// used is remembered in this browser. The token box sits above the menus, so it
// shows whichever menu is open.
const TABS = ["health", "delivery", "eees", "scans", "tests", "usage", "aeos", "relationships", "database", "backup", "settings"];
let currentTab = "health";
function showTab(name) {
  const tab = TABS.includes(name) ? name : "health";
  currentTab = tab;
  for (const sec of document.querySelectorAll("[data-panel]")) sec.hidden = sec.dataset.panel !== tab;
  for (const a of document.querySelectorAll("nav.tabs a")) a.setAttribute("aria-selected", String(a.dataset.tab === tab));
  try { localStorage.setItem("secval_tab", tab); } catch { /* not remembered */ }
  if (typeof showRefreshStamp === "function") showRefreshStamp(tab);
  if (tab === "tests" && signedIn) refreshTests();
  if (tab === "settings" && signedIn && !lenovoLoaded) { lenovoLoaded = true; refreshLenovo(false); refreshLenovoQuestions(); }
  if (tab === "usage" && signedIn) refreshUsage();
  if (tab === "aeos" && signedIn) refreshAeos();
  if (tab === "relationships" && signedIn) refreshRelationships();
  if (tab === "eees" && signedIn) refreshEees();
  if (tab === "delivery" && signedIn) refreshDelivery(false);
  if (tab === "database" && signedIn && typeof loadDbarch === "function") loadDbarch();
}
function storedTab() {
  try { return localStorage.getItem("secval_tab"); } catch { return null; }
}
window.addEventListener("hashchange", () => showTab(location.hash.slice(1)));

// --- All tests ---------------------------------------------------------------
// Every check secval runs on the chosen app, with a green tick for pass, a red
// cross for fail (and what to do about it), and grey for checks not run yet.
let testsData = null;
let testsFilter = "all";

async function loadTestApps() {
  const { ok, body } = await api("/api/tests");
  if (!ok) return;
  const sel = el("testsApp");
  const keep = sel.value || storedTestsApp();
  sel.innerHTML = body.map((h) => `<option>${esc(h)}</option>`).join("");
  if (keep && body.includes(keep)) sel.value = keep;
}
function storedTestsApp() {
  try { return localStorage.getItem("secval_tests_app"); } catch { return null; }
}

async function refreshTests() {
  if (!el("testsApp").options.length) await loadTestApps();
  const host = el("testsApp").value;
  if (!host) {
    el("testsList").textContent = signedIn ? "No apps yet. Add one in Security scans." : NEED_TOKEN;
    noteProblem("no app to read tests for");
    return;
  }
  const { ok, status, body } = await api("/api/tests/" + encodeURIComponent(host));
  if (!ok) {
    el("testsList").textContent = status === 401 ? NEED_TOKEN : "Could not load tests: " + (body.error || "error");
    return;
  }
  testsData = body;
  renderTests();
}

function renderTests() {
  const d = testsData;
  if (!d) return;
  const when = d.lastScan ? `Last scan ${day(d.lastScan.finishedAt)} (${esc(d.lastScan.mode)})` : "Not scanned yet";
  const rep = d.reportDate ? ` · health report ${day(d.reportDate)}` : "";
  el("testsSummary").innerHTML =
    `<span class="p"><b>${d.passed}</b>passed</span><span class="f"><b>${d.failed}</b>failed</span>` +
    `<span class="n"><b>${d.notRun}</b>not run</span><span class="muted" style="align-self:center">of ${d.total} tests · ${when}${rep}</span>`;
  const rows = d.checks.filter((c) => testsFilter === "all" || c.status === testsFilter);
  // Failed first within each group, worst severity first.
  const sevRank = { high: 0, medium: 1, low: 2, info: 3 };
  const stRank = { fail: 0, pass: 1, "not-run": 2 };
  const groups = [];
  for (const c of rows) {
    let g = groups.find((x) => x.label === c.groupLabel);
    if (!g) groups.push((g = { label: c.groupLabel, items: [] }));
    g.items.push(c);
  }
  const icon = { pass: "✓", fail: "✕", "not-run": "–" };
  el("testsList").innerHTML = groups.length
    ? groups
        .map((g) => {
          const items = g.items
            .sort((a, b) => stRank[a.status] - stRank[b.status] || sevRank[a.severity] - sevRank[b.severity])
            .map(
              (c) => `<div class="trow">
                <span class="ticon ${c.status}" aria-label="${c.status}">${icon[c.status]}</span>
                <div class="tbody">
                  <div class="tt">${esc(c.title)}${c.status === "fail" && c.group !== "health" ? ` <span class="sev ${c.severity}">${c.severity}</span>` : ""}</div>
                  ${c.advice ? `<div class="tadv ${c.status}">${c.status === "fail" ? "<strong>Fix:</strong> " : ""}${esc(c.advice)}</div>` : ""}
                  ${c.detail ? `<details><summary>details</summary><div class="tdet">${esc(c.detail)}</div></details>` : ""}
                </div>
              </div>`,
            )
            .join("");
          const fails = g.items.filter((c) => c.status === "fail").length;
          return `<h3 class="tgroup">${esc(g.label)} (${g.items.length}${fails ? `, ${fails} failed` : ""})</h3>${items}`;
        })
        .join("")
    : `<div class="muted">Nothing to show here.</div>`;
}

// One plain-text report of every failed check, all apps together, built from
// data secval already holds (no new scans). Only titles, severity, fix text and
// scores go in; check "details" are left out so nothing sensitive is copied.
async function buildFailedReport() {
  const apps = await api("/api/tests");
  if (!apps.ok) throw new Error(apps.status === 401 ? NEED_TOKEN : "Could not load apps");
  const dash = await api("/api/dashboard");
  const scores = new Map((dash.ok ? dash.body : []).map((a) => [a.host, a]));
  const lines = [];
  let total = 0;
  let newest = "";
  const sections = [];
  for (const host of apps.body) {
    const r = await api("/api/tests/" + encodeURIComponent(host));
    if (!r.ok) throw new Error("Could not load tests for " + host);
    const d = r.body;
    if (d.lastScan?.finishedAt && d.lastScan.finishedAt > newest) newest = d.lastScan.finishedAt;
    const fails = d.checks.filter((c) => c.status === "fail");
    total += fails.length;
    const a = scores.get(host);
    const sc = a
      ? a.areas
          .filter((ar) => ar.applies !== false)
          .map((ar) => `${SHORT[ar.key] || ar.label} ${ar.measured ? ar.measured.score + "%" : "not measured"}`)
          .join(", ")
      : "";
    const sevRank = { high: 0, medium: 1, low: 2, info: 3 };
    fails.sort((x, y) => sevRank[x.severity] - sevRank[y.severity]);
    const out = [`## ${host}: ${fails.length} failed of ${d.total} tests` + (a && a.overall !== null ? ` (overall ${a.overall}%)` : "")];
    out.push(`Last scan: ${d.lastScan ? day(d.lastScan.finishedAt) + " (" + d.lastScan.mode + ")" : "not scanned yet"}`);
    if (sc) out.push(`Scores (measured only): ${sc}`);
    if (!fails.length) out.push("No failed tests.");
    fails.forEach((c, i) => {
      out.push(`${i + 1}. [${c.group === "health" ? "health" : c.severity}] ${c.groupLabel}: ${c.title}`);
      if (c.advice) out.push(`   Fix: ${c.advice}`);
    });
    sections.push(out.join("\n"));
  }
  lines.push(`secval failed-tests report, ${formatDate(new Date())}`);
  lines.push(`${total} failed across ${apps.body.length} apps. Newest scan: ${newest ? day(newest) : "none yet"}.`);
  lines.push("Please fix these one by one, worst first.", "");
  return lines.join("\n") + sections.join("\n\n") + "\n";
}

el("copyFailedBtn").onclick = async () => {
  const msg = el("testsMsg");
  el("copyFailedBox").hidden = true;
  msg.textContent = "Building report…";
  let text;
  try { text = await buildFailedReport(); } catch (e) { msg.textContent = String(e.message || e); return; }
  try {
    await navigator.clipboard.writeText(text);
    msg.textContent = "Copied! Paste it into the chat.";
  } catch {
    msg.textContent = "Could not copy automatically.";
    el("copyFailedText").value = text;
    el("copyFailedBox").hidden = false;
    el("copyFailedText").select();
  }
};

el("testsApp").onchange = () => {
  try { localStorage.setItem("secval_tests_app", el("testsApp").value); } catch { /* not remembered */ }
  refreshTests();
};
for (const b of document.querySelectorAll("[data-tfilter]")) {
  b.onclick = () => {
    testsFilter = b.dataset.tfilter;
    for (const x of document.querySelectorAll("[data-tfilter]")) x.setAttribute("aria-pressed", String(x === b));
    renderTests();
  };
}
// Runs the fullest scan the safety rules allow: an active scan when the app is
// cleared for it, otherwise a passive scan. The policy engine decides either way.
el("testsRunBtn").onclick = async () => {
  const target = el("testsApp").value;
  if (!target) return;
  el("testsRunBtn").disabled = true;
  el("testsMsg").textContent = "Running all tests on " + target + "…";
  try {
    let r = await api("/api/scan/active", { method: "POST", body: JSON.stringify({ target }) });
    let kind = "full";
    if (r.status === 403) {
      r = await api("/api/scan", { method: "POST", body: JSON.stringify({ target }) });
      kind = "basic";
    }
    if (r.status === 401) el("testsMsg").textContent = NEED_TOKEN;
    else if (r.status === 403) el("testsMsg").textContent = "Blocked by the safety rules: " + r.body.reason;
    else if (!r.ok) el("testsMsg").textContent = "Scan could not finish: " + (r.body.reason || r.body.error || r.status);
    else
      el("testsMsg").textContent =
        kind === "full"
          ? "Done: full scan finished."
          : "Done: basic scan finished. The other checks need the app cleared for active scans.";
  } finally {
    el("testsRunBtn").disabled = false;
    refreshTests();
    refreshScans();
    refreshDashboard();
    refreshAudit();
  }
};

// --- Delivery ledger -----------------------------------------------------------
// One sub-menu per app; each shows that app's docs/delivery-ledger.json (read
// from GitHub by the server, read only) as one row per atom. Default: open only.
const DL_ICON = { yes: "✅", no: "❌", parked: "⏸️", unknown: "❓" };
const DL_WORD = { yes: "done", no: "not done", parked: "parked", unknown: "unknown" };
const DL_STAGES = [["implemented", "Implemented"], ["tested", "Tested"], ["merged", "Merged"], ["deployed", "Deployed"], ["live_checked", "Live checked"]];
const DL_SHORT = { implemented: "Coded", tested: "Tested", merged: "Merged", deployed: "Deploy", live_checked: "Live" };
let dlData = null;
let dlApp = null;
let dlFilter = "open";
try { dlApp = localStorage.getItem("secval_dl_app"); } catch { /* not remembered */ }

function dlAsked(a) {
  const d = /^\d{4}-\d{2}-\d{2}/.test(a.asked_at) ? formatDate(a.asked_at.slice(0, 10)) : a.asked_at || "Unknown";
  const t = /^\d{1,2}:\d{2}/.test(a.asked_time || "") ? a.asked_time.slice(0, 5) : "time unknown";
  return `${d}, ${t}`;
}

// Progress bar 0-100%, computed by the server from the requirement stages (never typed in).
function dlBar(pct, label, small) {
  const p = Math.max(0, Math.min(100, Number(pct) || 0));
  return `<div class="dlbar${small ? " sm" : ""}"><div class="dltrack" role="progressbar" aria-valuemin="0" aria-valuemax="100" aria-valuenow="${p}" aria-label="${esc(label)}"><div class="dlfill${p === 100 ? " full" : ""}" style="width:${p}%"></div></div>` +
    `<b>${p}%</b><span>${esc(label)}</span></div>`;
}

function dlActionRow(x) {
  const n = x.atom_ids.length;
  const nf = (v) => esc(v || "Unknown");
  const sha = x.head_sha ? `<code>${esc(x.head_sha)}</code>${x.from_github ? " (from GitHub)" : ""}` : "Unknown";
  const next = x.next
    ? `<b>${esc(x.next.id)}</b> ${esc(x.next.atom)}${x.next.next_step ? ` → ${esc(x.next.next_step)}` : ""}`
    : "Nothing left: every requirement is at 100%.";
  return `<div class="dlact"><div class="dlact-top"><span class="dlcode">${esc(x.code)}</span><span class="dldesc">${esc(x.description)}</span></div>` +
    dlBar(x.percent, x.stage_label) +
    `<dl class="dlmeta"><div><dt>Asked</dt><dd>${esc(dlAsked(x))}</dd></div><div><dt>Owner</dt><dd>${nf(x.owner)}</dd></div>` +
    `<div><dt>Requirements at 100%</dt><dd>${x.atoms_done} of ${n}</dd></div><div><dt>Branch / PR</dt><dd>${x.branch || x.pr ? esc([x.branch, x.pr].filter(Boolean).join(" · ")) : "Unknown"}${x.pr_url ? ` <a href="${esc(x.pr_url)}" target="_blank" rel="noopener noreferrer">open</a>` : ""}</dd></div>` +
    `<div><dt>Head SHA</dt><dd>${sha}</dd></div><div><dt>PR housekeeping</dt><dd>${esc(x.pr_housekeeping || "Not recorded")}</dd></div></dl>` +
    `<div class="dlnext"><span>Next action</span> ${next}</div></div>`;
}

function renderDelivery() {
  const d = dlData;
  if (!d) return;
  if (!d.apps.some((a) => a.repo === dlApp)) dlApp = (d.apps.find((a) => a.status === "ok") || d.apps[0] || {}).repo;
  el("dlApps").innerHTML = d.apps
    .map((a) => `<button class="ghost" data-dlapp="${esc(a.repo)}" aria-pressed="${a.repo === dlApp}">${esc(a.project)}${a.status === "ok" ? ` (${a.counts.open})` : ""}</button>`)
    .join("");
  const a = d.apps.find((x) => x.repo === dlApp);
  for (const b of document.querySelectorAll("[data-dlfilter]")) b.setAttribute("aria-pressed", String(b.dataset.dlfilter === dlFilter));
  if (!a) {
    el("dlSummary").textContent = "No apps.";
    el("dlActions").innerHTML = "";
    el("dlTable").innerHTML = "";
    return;
  }
  // Plain yes/no on the live ledger, with where it was looked for. "Does not exist" is only said when GitHub
  // answered that the file is not there; if it could not be read, the page says it does not know.
  const LEDGER_FILE = "docs/delivery-ledger.json";
  const where = `${esc(a.repo)}/${LEDGER_FILE}`;
  const ledgerLine =
    a.status === "ok"
      ? `<div class="dlledger"><b>Live ledger: exists</b> <span class="note">checked ${where}${a.branch ? ` on branch ${esc(a.branch)}` : ""}</span></div>`
      : a.status === "missing"
        ? `<div class="dlledger"><b>Live ledger: does not exist</b> <span class="note">checked ${where} on GitHub: no such file${a.snapshot ? "; the pasted summary below is only a starting point" : ""}</span></div>`
        : `<div class="dlledger"><b>Live ledger: unknown</b> <span class="note bad">could not read ${where} (${a.status === "no-access" ? "no access" : "error"})</span></div>`;
  const prBox = ledgerLine +
    `<a class="dlpr" href="${esc(a.prsLink)}" target="_blank" rel="noopener noreferrer"><b>${a.openPrs == null ? "?" : esc(a.openPrs)}</b>` +
    `<span>open pull requests${a.openPrs == null ? " (could not be read)" : ""}</span></a>`;
  if (a.status !== "ok") {
    el("dlSummary").innerHTML = prBox + `<div><span class="muted">${esc(a.message || "No ledger yet.")}</span> <a href="${esc(a.link)}" target="_blank" rel="noopener noreferrer">Open on GitHub</a></div>`;
    el("dlActions").innerHTML = "";
    el("dlTable").innerHTML = a.snapshot ? dlSnapshotHtml(a.snapshot) : "";
    return;
  }
  const c = a.counts;
  el("dlSummary").innerHTML =
    prBox + `<div class="dlsum"><div><b>${c.total}</b>atoms</div><div><b>${c.open}</b>open</div>` +
    DL_STAGES.map(([k, label]) => `<div><b>${c[k]}</b>${esc(label)}</div>`).join("") +
    `<div><b>${c.done}</b>done</div></div>` +
    `<div class="note">${a.branch ? `Read from branch <code>${esc(a.branch)}</code>. ` : ""}${a.lastSynced ? `Ledger last synced ${esc(formatDateTime(a.lastSynced))}.` : ""}</div>` +
    (a.message ? `<div class="note">${esc(a.message)}</div>` : "");
  const acts = (a.actions || []).filter((x) => dlFilter === "all" || (dlFilter === "done" ? x.done : !x.done));
  el("dlActions").innerHTML = acts.length
    ? `<h3 class="dlh">Progress by action</h3><div class="dlacts">` + acts.map(dlActionRow).join("") + "</div>"
    : "";
  const rows = a.atoms.filter((x) => dlFilter === "all" || (dlFilter === "done" ? x.done : !x.done));
  if (!rows.length) {
    el("dlTable").innerHTML = `<p class="muted">${dlFilter === "done" ? "No atoms fully done yet." : dlFilter === "open" ? "No open atoms." : "No atoms."}</p>`;
    return;
  }
  const st = (x, k, label) => `<td class="st" data-label="${esc(DL_SHORT[k])}" title="${esc(label)}: ${DL_WORD[x[k]]}"><span role="img" aria-label="${DL_WORD[x[k]]}">${DL_ICON[x[k]]}</span></td>`;
  el("dlTable").innerHTML =
    `<h3 class="dlh">Each requirement</h3>` +
    `<table class="ledger"><thead><tr><th scope="col">Atom ID</th><th scope="col">Asked</th><th scope="col">Original ask</th><th scope="col">This atom</th><th scope="col">Progress</th>` +
    DL_STAGES.map(([, label]) => `<th scope="col" class="st">${esc(label)}</th>`).join("") +
    `<th scope="col">Next step</th></tr></thead><tbody>` +
    rows
      .map(
        (x) =>
          `<tr><td class="aid wide" data-label="Atom ID">${esc(x.id)}</td><td class="wide" data-label="Asked">${esc(dlAsked(x))}</td>` +
          `<td class="ask wide" data-label="Original ask">${esc(x.original_ask)}</td><td class="wide" data-label="This atom">${esc(x.atom)}<div class="note ev">Evidence: ${esc(x.evidence || "none recorded")}</div><div class="note">PR housekeeping: ${esc(x.pr_housekeeping || "not recorded")}${x.sources && x.sources.pr_housekeeping === "github" ? " (from GitHub)" : ""}</div></td>` +
          `<td class="wide" data-label="Progress">${dlBar(x.percent, x.stage_label, true)}${x.tested_stale && x.tested_sha ? `<div class="note">Tests ran on ${esc(x.tested_sha.slice(0, 8))}, not the current version${x.head_sha ? " " + esc(x.head_sha.slice(0, 8)) : ""}, so they do not count.</div>` : ""}${(x.notes || []).map((n) => `<div class="note">${esc(n)}</div>`).join("")}${x.kind === "non-code" ? `<div class="note">Not code: 100% only when the deliverable is confirmed complete.</div>` : ""}</td>` +
          DL_STAGES.map(([k, label]) => st(x, k, label)).join("") +
          `<td class="wide" data-label="Next step">${esc(x.next_step)}</td></tr>`,
      )
      .join("") +
    "</tbody></table>";
}

// A pasted registry summary, shown as written until the live ledger file can be read.
function dlSnapshotHtml(sn) {
  return `<h3 class="sub3">${esc(sn.label)}</h3><div class="note">${esc(sn.source)}</div>` +
    (sn.headline ? `<p><b>${esc(sn.headline)}</b></p>` : "") +
    (sn.check ? `<p class="note">${esc(sn.check)}</p>` : "") +
    `<table class="ledger snap"><thead><tr><th scope="col">Group</th><th scope="col">Atoms</th><th scope="col">Stages (Implemented, Tested, Merged, Deployed, Live)</th><th scope="col">Next step</th></tr></thead><tbody>` +
    sn.groups.map((g) => `<tr><td class="wide" data-label="Group"><b>${esc(g.group)}</b></td><td class="wide" data-label="Atoms">${esc(g.atoms)}</td><td class="wide" data-label="Stages">${esc(g.stages)}</td><td class="wide" data-label="Next step">${esc(g.next_step)}</td></tr>`).join("") +
    "</tbody></table>" +
    (sn.counts ? `<p class="note">${esc(sn.counts)}</p>` : "") +
    (sn.blockers.length ? `<div class="note">Blockers:<ul>${sn.blockers.map((b) => `<li>${esc(b)}</li>`).join("")}</ul></div>` : "") +
    (sn.footer ? `<p class="note">${esc(sn.footer)}</p>` : "");
}

async function refreshDelivery(force) {
  const { ok, status, body } = await api("/api/delivery" + (force ? "?refresh=1" : ""));
  if (!ok) {
    el("dlSummary").textContent = status === 401 ? NEED_TOKEN : "Could not load the ledgers: " + (body.error || status);
    return;
  }
  dlData = body;
  renderDelivery();
  el("dlMsg").textContent =
    (body.checkedAt ? "Last checked " + formatDateTime(body.checkedAt) : "") +
    (body.tokenSet ? "" : " · No GitHub token set: private repositories cannot be read.");
}
el("dlApps").onclick = (e) => {
  const b = e.target.closest("[data-dlapp]");
  if (!b) return;
  dlApp = b.dataset.dlapp;
  try { localStorage.setItem("secval_dl_app", dlApp); } catch { /* not remembered */ }
  renderDelivery();
};
for (const b of document.querySelectorAll("[data-dlfilter]")) {
  b.onclick = () => { dlFilter = b.dataset.dlfilter; renderDelivery(); };
}
// Every 10 minutes while the Delivery menu is open.
setInterval(() => { if (currentTab === "delivery" && signedIn && !document.hidden) refreshTab("delivery"); }, 10 * 60_000);

// --- Refresh (one button under the menus, works on every menu) ---------------
// Pressing it re-reads that menu's data from the server, which re-reads the
// live source (ledger, GitHub, Render, Dropbox) instead of a saved copy: the
// browser is told not to reuse anything, and the server is asked to skip its
// own short-term copy (?refresh=1). The result is written next to the button:
// when it was read, or exactly what could not be read.
const REFRESHERS = {
  health: () => [refreshDashboard(), refreshAllowlist()],
  delivery: () => [refreshDelivery(true)],
  eees: () => [refreshEees()],
  scans: () => [refreshScans(), refreshAudit(), refreshSchedule(), refreshAllowlist()],
  tests: () => [refreshTests()],
  usage: () => [refreshUsage(true)],
  aeos: () => [refreshAeos()],
  relationships: () => [refreshRelationships()],
  database: () => [typeof loadDbarch === "function" ? loadDbarch() : (noteProblem("the database scorecard did not load"), Promise.resolve())],
  backup: () => [refreshBackup(), refreshDropbox(true), refreshRollback()],
  settings: () => [refreshLenovo(false), refreshLenovoQuestions(), refreshKillSwitch()],
};
const lastRefreshed = {};
let refreshingTab = null; // only one Refresh runs at a time, so one run cannot hide another's failures
function showRefreshStamp(tab, problems) {
  const box = el("refreshStamp");
  if (refreshingTab) { box.className = "note"; box.textContent = "Refreshing " + refreshingTab + "…"; return; }
  const at = lastRefreshed[tab];
  const when = at ? "Last refreshed " + formatDateTime(at) : "Press Refresh to re-read this menu from the live sources.";
  if (problems && problems.length) {
    box.className = "note bad";
    box.textContent = "Could not read: " + [...new Set(problems)].join("; ") + ". " + (at ? "Showing data from " + formatDateTime(at) + "." : "Showing the data already on screen.");
  } else {
    box.className = "note";
    box.textContent = when;
  }
}
async function refreshTab(tab) {
  if (!REFRESHERS[tab] || refreshingTab) return;
  refreshingTab = tab;
  const btn = el("refreshBtn");
  btn.disabled = true;
  el("refreshStamp").className = "note";
  el("refreshStamp").textContent = "Refreshing…";
  const problems = [];
  refreshProblems = problems;
  try {
    const results = await Promise.allSettled(REFRESHERS[tab]());
    for (const r of results) if (r.status === "rejected") problems.push("an unexpected error (" + (r.reason?.message || r.reason) + ")");
  } finally {
    refreshProblems = null;
    refreshingTab = null;
    btn.disabled = false;
  }
  if (!problems.length) lastRefreshed[tab] = new Date().toISOString();
  if (tab === currentTab) showRefreshStamp(tab, problems);
}
el("refreshBtn").onclick = () => {
  if (!signedIn) return askForToken(NEED_TOKEN);
  refreshTab(currentTab);
};

showTab(location.hash.slice(1) || storedTab() || "health");

