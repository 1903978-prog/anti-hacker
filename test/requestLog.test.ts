import { describe, it, expect } from "vitest";
import request from "supertest";
import { openDb } from "../server/db.js";
import { createApp } from "../server/app.js";
import { requestIdFrom } from "../server/util/log.js";

const TOKEN = "tok-secret-value-123456";
function mk() {
  const lines: string[] = [];
  const app = createApp(openDb(":memory:"), { apiToken: TOKEN, logSink: (l) => lines.push(l) });
  return { app, lines };
}

describe("request id and request log", () => {
  it("accepts a plain incoming id and generates one otherwise", async () => {
    expect(requestIdFrom("abc-12345678")).toBe("abc-12345678");
    expect(requestIdFrom("short")).not.toBe("short");
    expect(requestIdFrom("bad id with spaces\nand newline")).toMatch(/^[0-9a-f-]{36}$/);
    const { app } = mk();
    const a = await request(app).get("/api/allowlist").set("X-Request-Id", "req-abcdef12").set("Authorization", `Bearer ${TOKEN}`);
    expect(a.headers["x-request-id"]).toBe("req-abcdef12");
    const b = await request(app).get("/api/allowlist").set("X-Request-Id", "no good!");
    expect(b.headers["x-request-id"]).toMatch(/^[0-9a-f-]{36}$/);
  });

  it("logs one JSON line with the route pattern and never a secret", async () => {
    const { app, lines } = mk();
    await request(app)
      .delete("/api/allowlist/secret-host.example.com?apikey=QUERYSECRET")
      .set("Authorization", `Bearer ${TOKEN}`)
      .set("Cookie", "secval_session=COOKIESECRET")
      .set("X-Request-Id", "req-abcdef12");
    expect(lines.length).toBe(1);
    const rec = JSON.parse(lines[0]!);
    expect(Object.keys(rec).sort()).toEqual(["id", "method", "ms", "route", "status", "t"]);
    expect(rec.id).toBe("req-abcdef12");
    expect(rec.method).toBe("DELETE");
    expect(rec.route).toBe("/api/allowlist/:domain");
    expect(typeof rec.status).toBe("number");
    for (const secret of [TOKEN, "QUERYSECRET", "COOKIESECRET", "secret-host.example.com", "Bearer"]) {
      expect(lines.join("\n")).not.toContain(secret);
    }
  });

  it("logs unauthenticated and unmatched API calls without the raw path, skips /health", async () => {
    const { app, lines } = mk();
    await request(app).get("/api/nope-QUERYSECRET");
    await request(app).get("/health");
    await request(app).get("/health/store");
    expect(lines.length).toBe(1);
    expect(lines[0]).not.toContain("QUERYSECRET");
    expect(JSON.parse(lines[0]!).route).toBe("unmatched");
  });

  it("/health exposes only a boolean for the audit chain", async () => {
    const { app } = mk();
    const r = await request(app).get("/health");
    expect(typeof r.body.store.auditChainOk).toBe("boolean");
  });
});
