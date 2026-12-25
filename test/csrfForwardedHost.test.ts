import { describe, it, expect } from "vitest";
import request from "supertest";
import { openDb } from "../server/db.js";
import { createApp } from "../server/app.js";

// Review of the X-Forwarded-Host allowance in apiAuth's Origin check (W2-csrf).
// Finding: not exploitable. The check only runs for a request that already carries a valid
// signed sign-in cookie (SameSite=Strict, so a browser never sends it cross-site), and a
// cross-site page cannot add X-Forwarded-Host without a CORS preflight, which /api never grants.
// A caller without the cookie gets 401 whatever headers it sets. These tests pin that behaviour.
const TOKEN = "test-token-123";
const HOST = "secval.example";

async function signIn(a: ReturnType<typeof createApp>): Promise<string> {
  const r = await request(a).post("/api/session").send({ token: TOKEN });
  return String(r.headers["set-cookie"]).split(";")[0] ?? "";
}

describe("origin check and X-Forwarded-Host", () => {
  it("refuses a cross-site change that comes with the cookie and no forwarded host", async () => {
    const a = createApp(openDb(":memory:"), { apiToken: TOKEN });
    const cookie = await signIn(a);
    const r = await request(a)
      .post("/api/session/end-all")
      .set({ Cookie: cookie, Host: HOST, Origin: "https://evil.example" })
      .send({});
    expect(r.status).toBe(403);
  });

  it("does not let a forwarded host open the API without the sign-in cookie", async () => {
    const a = createApp(openDb(":memory:"), { apiToken: TOKEN });
    const r = await request(a)
      .post("/api/session/end-all")
      .set({ Host: HOST, "X-Forwarded-Host": "evil.example", Origin: "https://evil.example" })
      .send({});
    expect(r.status).toBe(401);
  });

  it("still accepts the app's own page (Origin equals Host)", async () => {
    const a = createApp(openDb(":memory:"), { apiToken: TOKEN });
    const cookie = await signIn(a);
    const r = await request(a)
      .post("/api/session/end-all")
      .set({ Cookie: cookie, Host: HOST, Origin: `https://${HOST}` })
      .send({});
    expect(r.status).not.toBe(403);
    expect(r.status).not.toBe(401);
  });
});
