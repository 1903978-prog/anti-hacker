import { describe, it, expect } from "vitest";
import request from "supertest";
import { openDb } from "../server/db.js";
import { createApp } from "../server/app.js";
import { failedAuthLimiter } from "../server/middleware.js";

const TOKEN = "test-token-123";
const auth = { authorization: `Bearer ${TOKEN}` };

function app() {
  return createApp(openDb(":memory:"), { apiToken: TOKEN });
}

describe("http api", () => {
  it("reports health", async () => {
    const res = await request(app()).get("/health");
    expect(res.status).toBe(200);
    expect(res.body.ok).toBe(true);
  });

  it("caches the favicon for a day but never app.js or index.html", async () => {
    const a = app();
    expect((await request(a).get("/favicon.svg")).headers["cache-control"]).toBe("public, max-age=86400");
    expect((await request(a).get("/app.js")).headers["cache-control"]).toBe("public, max-age=0");
    expect((await request(a).get("/index.html")).headers["cache-control"]).toBe("public, max-age=0");
  });

  it("serves the seeded allowlist with the token", async () => {
    const res = await request(app()).get("/api/allowlist").set(auth);
    expect(res.status).toBe(200);
    expect(res.body.length).toBeGreaterThanOrEqual(5);
    expect(res.headers["cache-control"]).toBe("no-store");
  });

  it("keeps every read page private without the token", async () => {
    const a = app();
    for (const path of ["/api/allowlist", "/api/audit", "/api/scans", "/api/dashboard", "/api/schedule"]) {
      expect((await request(a).get(path)).status).toBe(401);
      expect((await request(a).get(path).set({ authorization: "Bearer wrong" })).status).toBe(401);
    }
    // the public liveness check stays open for the uptime pinger
    expect((await request(a).get("/health")).status).toBe(200);
  });

  it("refuses a preflight for an unproven target", async () => {
    const res = await request(app())
      .post("/api/scan/preflight")
      .set(auth)
      .send({ target: "eendigo.com", mode: "passive" });
    expect(res.status).toBe(403);
    expect(res.body.allowed).toBe(false);
  });

  it("issues a challenge token with placement instructions", async () => {
    const a = app();
    const ch = await request(a).post("/api/allowlist/eendigo.com/challenge").set(auth).send({});
    expect(ch.status).toBe(200);
    expect(ch.body.token).toMatch(/^secval-/);
    expect(ch.body.instructions["dns-txt"]).toContain("_secval-challenge.eendigo.com");
  });

  it("rejects a challenge for a domain not on the allowlist", async () => {
    const res = await request(app()).post("/api/allowlist/not-listed.example/challenge").set(auth).send({});
    expect(res.status).toBe(400);
  });

  it("engages and releases the kill switch", async () => {
    const a = app();
    const on = await request(a).post("/api/kill-switch/engage").set(auth).send({ reason: "test" });
    expect(on.body.killSwitch).toBe("engaged");
    const off = await request(a).post("/api/kill-switch/release").set(auth).send({});
    expect(off.body.killSwitch).toBe("released");
  });
});

describe("control-plane hardening", () => {
  it("sets security headers on responses", async () => {
    const res = await request(app()).get("/health");
    expect(res.headers["strict-transport-security"]).toContain("max-age=");
    expect(res.headers["content-security-policy"]).toContain("default-src 'self'");
    expect(res.headers["x-content-type-options"]).toBe("nosniff");
    expect(res.headers["x-frame-options"]).toBe("DENY");
    expect(res.headers["x-powered-by"]).toBeUndefined();
  });

  it("rejects a state-changing request without a token", async () => {
    const res = await request(app()).post("/api/kill-switch/engage").send({});
    expect(res.status).toBe(401);
  });

  it("rejects a state-changing request with a wrong token", async () => {
    const res = await request(app())
      .post("/api/kill-switch/engage")
      .set({ authorization: "Bearer wrong" })
      .send({});
    expect(res.status).toBe(401);
  });

  it("signs a browser in with an HttpOnly cookie instead of storing the token", async () => {
    const a = app();
    expect((await request(a).post("/api/session").send({ token: "nope" })).status).toBe(401);
    const login = await request(a).post("/api/session").send({ token: TOKEN });
    expect(login.status).toBe(200);
    const cookie = String(login.headers["set-cookie"]);
    expect(cookie).toMatch(/HttpOnly/);
    expect(cookie).toMatch(/Secure/);
    expect(cookie).toMatch(/SameSite=Strict/);
    expect(cookie).not.toContain(TOKEN);
    const session = cookie.split(";")[0] ?? "";
    const read = await request(a).get("/api/allowlist").set("Cookie", session);
    expect(read.status).toBe(200);
    // the sign-in lasts 30 days from sign-in (not renewed on use), and a restarted server still accepts it
    expect(cookie).toMatch(/Max-Age=2592000/);
    expect(read.headers["set-cookie"]).toBeUndefined();
    expect((await request(app()).get("/api/allowlist").set("Cookie", session)).status).toBe(200);
    // a change from secval's own page works; one from another site is refused
    const host = "secval.example";
    const own = await request(a)
      .post("/api/kill-switch/release")
      .set({ Cookie: session, Host: host, Origin: `https://${host}` })
      .send({});
    expect(own.status).toBe(200);
    const foreign = await request(a)
      .post("/api/kill-switch/engage")
      .set({ Cookie: session, Host: host, Origin: "https://evil.example" })
      .send({});
    expect(foreign.status).toBe(403);
    // a forged or old cookie does not work
    const forged = await request(a).get("/api/allowlist").set("Cookie", "secval_session=forged");
    expect(forged.status).toBe(401);
    expect(forged.body.reason).toBe("token-changed");
    expect((await request(a).get("/api/allowlist")).body.reason).toBe("not-signed-in");
    const out = await request(a).post("/api/session/end").send({});
    expect(String(out.headers["set-cookie"])).toMatch(/Max-Age=0/);
  });

  it("cannot dodge the per-address rate limit by faking X-Forwarded-For", async () => {
    const a = app();
    let blocked = false;
    for (let i = 0; i < 260; i++) {
      const r = await request(a).get("/api/allowlist").set(auth).set("X-Forwarded-For", `203.0.113.${i % 250}, 198.51.100.7`);
      if (r.status === 429) blocked = true;
    }
    expect(blocked).toBe(true);
  });

  it("one visitor flooding the API does not use up another visitor's allowance (internal proxy hops are skipped)", async () => {
    const a = app();
    const hop = "10.0.0.9"; // the platform's own internal hop, appended after the visitor's address
    for (let i = 0; i < 250; i++) {
      await request(a).get("/api/allowlist").set(auth).set("X-Forwarded-For", `198.51.100.7, ${hop}`);
    }
    const flooder = await request(a).get("/api/allowlist").set(auth).set("X-Forwarded-For", `198.51.100.7, ${hop}`);
    const other = await request(a).get("/api/allowlist").set(auth).set("X-Forwarded-For", `198.51.100.8, ${hop}`);
    expect(flooder.status).toBe(429);
    expect(other.status).toBe(200);
  });

  it("slows down token guessing without locking out the right token", async () => {
    const a = app();
    for (let i = 0; i < 10; i++) {
      expect((await request(a).post("/api/session").send({ token: "guess" + i })).status).toBe(401);
    }
    expect((await request(a).post("/api/session").send({ token: "guess-more" })).status).toBe(429);
    expect((await request(a).get("/api/allowlist").set({ authorization: "Bearer guess" })).status).toBe(429);
    expect((await request(a).post("/api/session").send({ token: TOKEN })).status).toBe(200);
    expect((await request(a).get("/api/allowlist").set(auth)).status).toBe(200);
  });

  it("one client's wrong-token flood does not lock out a different client (per-address failed-auth limit)", async () => {
    const a = app();
    const hop = "10.0.0.9";
    const xff = (ip: string) => `${ip}, ${hop}`;
    for (let i = 0; i < 10; i++) {
      expect((await request(a).post("/api/session").set("X-Forwarded-For", xff("198.51.100.7")).send({ token: "guess" + i })).status).toBe(401);
    }
    // the flooding client is slowed down ...
    expect((await request(a).post("/api/session").set("X-Forwarded-For", xff("198.51.100.7")).send({ token: "more" })).status).toBe(429);
    // ... a different client who mistypes still gets a plain 401, not 429
    expect((await request(a).post("/api/session").set("X-Forwarded-For", xff("198.51.100.8")).send({ token: "typo" })).status).toBe(401);
    expect((await request(a).get("/api/allowlist").set({ authorization: "Bearer typo" }).set("X-Forwarded-For", xff("198.51.100.8"))).status).toBe(401);
    // and the correct token passes for the other client, and for the flooder too
    expect((await request(a).get("/api/allowlist").set(auth).set("X-Forwarded-For", xff("198.51.100.8"))).status).toBe(200);
    expect((await request(a).post("/api/session").set("X-Forwarded-For", xff("198.51.100.7")).send({ token: TOKEN })).status).toBe(200);
  });

  it("failed-auth limiter memory is bounded and expires windows", () => {
    const l = failedAuthLimiter({ windowMs: 1000, max: 2 }, 5);
    for (let i = 0; i < 50; i++) l.fail("ip" + i, 0);
    expect(l.size()).toBeLessThanOrEqual(5);
    l.fail("x", 0);
    l.fail("x", 0);
    expect(l.blocked("x", 10)).toBe(true);
    expect(l.blocked("x", 1000)).toBe(false);
    expect(l.blocked("never-seen", 10)).toBe(false);
  });

  it("fails closed when no token is configured", async () => {
    const noToken = createApp(openDb(":memory:"), { apiToken: undefined });
    const res = await request(noToken).post("/api/kill-switch/engage").send({});
    expect(res.status).toBe(503);
    // reads are refused too
    expect((await request(noToken).get("/api/allowlist")).status).toBe(503);
  });
});

describe("speed and error handling", () => {
  it("compresses the page script for browsers that accept gzip", async () => {
    const res = await request(app()).get("/app.js").set("accept-encoding", "gzip");
    expect(res.status).toBe(200);
    expect(res.headers["content-encoding"]).toBe("gzip");
  });

  it("answers a failing request with a plain JSON 500 and no stack", async () => {
    const db = openDb(":memory:");
    const a = createApp(db, { apiToken: TOKEN });
    db.exec("DROP TABLE scans"); // makes the scans route throw
    const res = await request(a).get("/api/scans").set(auth);
    expect(res.status).toBe(500);
    expect(res.body).toEqual({ error: "Something went wrong on the server." });
    expect(JSON.stringify(res.body)).not.toContain("scans");
  });
});

describe("bad requests are the caller's error, not a server fault", () => {
  it("broken JSON answers 400 and an over-large body answers 413, never 500", async () => {
    const a = createApp(openDb(":memory:"), { apiToken: "t" });
    const auth = { authorization: "Bearer t" };
    const bad = await request(a).post("/api/allowlist").set(auth).set("content-type", "application/json").send("{not json");
    expect(bad.status).toBe(400);
    expect(bad.body.error).toContain("JSON");
    const big = await request(a).post("/api/allowlist").set(auth).set("content-type", "application/json").send(JSON.stringify({ domain: "x".repeat(40_000) }));
    expect(big.status).toBe(413);
  });
});
