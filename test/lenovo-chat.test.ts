import { describe, it, expect } from "vitest";
import request from "supertest";
import { openDb } from "../server/db.js";
import { seedAllowlist, markProven, addDomain } from "../server/ownership/allowlist.js";
import { createApp } from "../server/app.js";
import { requestOwnerEndpointApproval } from "../server/governance/policy.js";
import { engage } from "../server/governance/killswitch.js";
import { CHAT_LIMITS, CHAT_MODEL, parseMessages, type ChatFetch } from "../server/lenovo/chat.js";

const ENV = {
  OLLAMA_BASE_URL: "https://lenovo.example.com/",
  OLLAMA_CF_ACCESS_CLIENT_ID: "id-abc",
  OLLAMA_CF_ACCESS_CLIENT_SECRET: "super-secret-xyz",
};
const AUTH = { authorization: "Bearer tok" };
const MSGS = { messages: [{ role: "user", content: "Hi" }] };

function db(proven = true) {
  const d = openDb(":memory:");
  seedAllowlist(d);
  addDomain(d, "lenovo.example.com", "test", "test gateway");
  if (proven) markProven(d, "lenovo.example.com", "dns-txt", "test");
  return d;
}

function ndjson(lines: object[]): ChatFetch {
  return async () => ({
    status: 200,
    body: (async function* () { for (const l of lines) yield JSON.stringify(l) + "\n"; })(),
  });
}

const parse = (text: string) => text.trim().split("\n").map((l) => JSON.parse(l) as Record<string, unknown>);

describe("lenovo chat", () => {
  it("needs the sign-in like every other API call", async () => {
    const app = createApp(db(), { apiToken: "tok", lenovoEnv: ENV, lenovoChatFetch: ndjson([]) });
    await request(app).post("/api/lenovo/chat").send(MSGS).expect(401);
  });

  it("streams the answer piece by piece and ends with done", async () => {
    const app = createApp(db(), {
      apiToken: "tok", lenovoEnv: ENV,
      lenovoChatFetch: ndjson([{ message: { content: "Hel" } }, { message: { content: "lo" } }, { done: true }]),
    });
    const r = await request(app).post("/api/lenovo/chat").set(AUTH).send(MSGS).expect(200);
    expect(r.headers["content-type"]).toContain("application/x-ndjson");
    expect(parse(r.text)).toEqual([{ t: "Hel" }, { t: "lo" }, { done: true }]);
  });

  // The Lenovo gateway turns streaming off: the whole answer arrives as one JSON object with no line break.
  const whole = (text: string): ChatFetch => async () => ({
    status: 200,
    body: (async function* () {
      const bytes = new TextEncoder().encode(text);
      yield bytes.slice(0, bytes.length - 6); // cut mid-reply, inside the emoji
      yield bytes.slice(bytes.length - 6);
    })(),
  });
  const ask = async (f: ChatFetch) => {
    const app = createApp(db(), { apiToken: "tok", lenovoEnv: ENV, lenovoChatFetch: f });
    return parse((await request(app).post("/api/lenovo/chat").set(AUTH).send(MSGS).expect(200)).text);
  };

  it("shows the answer when it arrives in one block without a line break", async () => {
    expect(await ask(whole('{"done":true,"message":{"content":"Hello! 😊"}}'))).toEqual([{ t: "Hello! 😊" }, { done: true }]);
  });

  it("reports an error that arrives without a line break", async () => {
    expect(await ask(whole('{"error":"out of memory"}'))).toEqual([{ error: "The Lenovo reported a problem." }]);
  });

  it("always asks for qwen3:8b with keep_alive, whatever the browser sends, and sends the secret only as a header", async () => {
    let seen: { url: string; headers: Record<string, string>; body: Record<string, unknown> } | null = null;
    const f: ChatFetch = async (url, init) => {
      seen = { url, headers: init.headers, body: JSON.parse(init.body) };
      return { status: 200, body: (async function* () { yield '{"done":true}\n'; })() };
    };
    const app = createApp(db(), { apiToken: "tok", lenovoEnv: ENV, lenovoChatFetch: f });
    await request(app).post("/api/lenovo/chat").set(AUTH).send({ ...MSGS, model: "qwen3.5:2b" }).expect(200);
    expect(seen!.url).toBe("https://lenovo.example.com/api/chat");
    expect(seen!.body.model).toBe(CHAT_MODEL);
    expect(seen!.body.keep_alive).toBe("30m");
    expect((seen!.body.options as { num_predict: number }).num_predict).toBe(CHAT_LIMITS.maxAnswerTokens);
    expect(JSON.stringify(seen!.body)).not.toContain("super-secret-xyz");
    expect(seen!.headers["CF-Access-Client-Secret"]).toBe("super-secret-xyz");
    expect((seen!.body.messages as { role: string }[])[0]!.role).toBe("system");
  });

  it("logs in with the gateway bearer key alone, like compplan, and never echoes it", async () => {
    let headers: Record<string, string> = {};
    const f: ChatFetch = async (_u, init) => {
      headers = init.headers;
      return { status: 200, body: (async function* () { yield '{"message":{"content":"ok"},"done":true}\n'; })() };
    };
    const app = createApp(db(), { apiToken: "tok", lenovoEnv: { OLLAMA_BASE_URL: "https://lenovo.example.com", OLLAMA_AUTH_BEARER: "gw-secret-1" }, lenovoChatFetch: f });
    const r = await request(app).post("/api/lenovo/chat").set(AUTH).send(MSGS).expect(200);
    expect(headers.authorization).toBe("Bearer gw-secret-1");
    expect(headers["CF-Access-Client-Id"]).toBeUndefined();
    expect(r.text).not.toContain("gw-secret-1");
  });

  it("names the missing login when only the address is set", async () => {
    const app = createApp(db(), { apiToken: "tok", lenovoEnv: { OLLAMA_BASE_URL: "https://lenovo.example.com" }, lenovoChatFetch: ndjson([]) });
    const r = await request(app).post("/api/lenovo/chat").set(AUTH).send(MSGS).expect(503);
    expect(r.body.error).toContain("OLLAMA_AUTH_BEARER");
  });

  it("works without an ownership proof for the owner-configured Lenovo, and logs it", async () => {
    const d = db(false);
    const app = createApp(d, { apiToken: "tok", lenovoEnv: ENV, lenovoChatFetch: ndjson([{ message: { content: "ok" } }, { done: true }]) });
    await request(app).post("/api/lenovo/chat").set(AUTH).send(MSGS).expect(200);
    const row = d.prepare("SELECT decision, reason FROM audit_log WHERE actor = 'lenovo-chat' ORDER BY id DESC LIMIT 1").get() as { decision: string; reason: string };
    expect(row).toEqual({ decision: "allow", reason: "owner-configured endpoint" });
  });

  it("fails closed: kill switch engaged means nothing is sent", async () => {
    let called = false;
    const f: ChatFetch = async () => { called = true; return { status: 200, body: null }; };
    const d = db();
    engage(d, "test", "test");
    const app = createApp(d, { apiToken: "tok", lenovoEnv: ENV, lenovoChatFetch: f });
    const r = await request(app).post("/api/lenovo/chat").set(AUTH).send(MSGS).expect(403);
    expect(r.body.error).toContain("policy refused");
    expect(called).toBe(false);
  });

  it("the owner-endpoint gate refuses any other host and cannot be used for scans", () => {
    const d = db();
    expect(requestOwnerEndpointApproval(d, { actor: "t", target: "evil.example.com", ownerEndpointHost: "lenovo.example.com" }).allowed).toBe(false);
    expect(requestOwnerEndpointApproval(d, { actor: "t", target: "lenovo.example.com", ownerEndpointHost: "" }).allowed).toBe(false);
    expect(requestOwnerEndpointApproval(d, { actor: "t", target: "lenovo.example.com", ownerEndpointHost: "lenovo.example.com" }).allowed).toBe(true);
  });

  it("says plainly when the Lenovo is not set up, and sends nothing", async () => {
    let called = false;
    const app = createApp(db(), { apiToken: "tok", lenovoEnv: {}, lenovoChatFetch: async () => { called = true; return { status: 200, body: null }; } });
    const r = await request(app).post("/api/lenovo/chat").set(AUTH).send(MSGS).expect(503);
    expect(r.body.error).toContain("OLLAMA_BASE_URL");
    expect(called).toBe(false);
  });

  it("reports a Lenovo failure inside the stream without leaking secrets", async () => {
    const app = createApp(db(), { apiToken: "tok", lenovoEnv: ENV, lenovoChatFetch: async () => ({ status: 403, body: null }) });
    const r = await request(app).post("/api/lenovo/chat").set(AUTH).send(MSGS).expect(200);
    expect(parse(r.text)[0]!.error).toContain("refused");
    expect(r.text).not.toContain("super-secret-xyz");
  });

  it("reports a network error as a stream error", async () => {
    const app = createApp(db(), { apiToken: "tok", lenovoEnv: ENV, lenovoChatFetch: async () => { throw new Error("boom"); } });
    const r = await request(app).post("/api/lenovo/chat").set(AUTH).send(MSGS).expect(200);
    expect(parse(r.text)).toEqual([{ error: "No answer from the Lenovo (tunnel down or too slow)." }]);
  });

  it("stops an over-long answer at the cap", async () => {
    const big = "x".repeat(CHAT_LIMITS.maxAnswerChars + 1);
    const app = createApp(db(), { apiToken: "tok", lenovoEnv: ENV, lenovoChatFetch: ndjson([{ message: { content: big } }, { done: true }]) });
    const r = await request(app).post("/api/lenovo/chat").set(AUTH).send(MSGS).expect(200);
    expect(parse(r.text)).toEqual([{ t: "", done: true, truncated: true }]);
  });

  it("writes the request to the audit trail without the text", async () => {
    const d = db();
    const app = createApp(d, { apiToken: "tok", lenovoEnv: ENV, lenovoChatFetch: ndjson([{ done: true }]) });
    await request(app).post("/api/lenovo/chat").set(AUTH).send({ messages: [{ role: "user", content: "SECRET-QUESTION" }] }).expect(200);
    const rows = d.prepare("SELECT * FROM audit_log").all() as Record<string, unknown>[];
    expect(rows.some((x) => JSON.stringify(x).includes("lenovo-chat"))).toBe(true);
    expect(JSON.stringify(rows)).not.toContain("SECRET-QUESTION");
  });

  it("rejects bad conversations before anything is sent", () => {
    const u = (content: string) => ({ role: "user", content });
    expect(parseMessages(undefined).ok).toBe(false);
    expect(parseMessages([]).ok).toBe(false);
    expect(parseMessages([{ role: "system", content: "x" }]).ok).toBe(false);
    expect(parseMessages([{ role: "user", content: 5 }]).ok).toBe(false);
    expect(parseMessages([u("a"), { role: "assistant", content: "b" }]).ok).toBe(false); // last must be user
    expect(parseMessages([u("   ")]).ok).toBe(false);
    expect(parseMessages([u("x".repeat(CHAT_LIMITS.maxCharsPerMessage + 1))]).ok).toBe(false);
    expect(parseMessages(Array.from({ length: CHAT_LIMITS.maxMessages + 1 }, () => u("a"))).ok).toBe(false);
    expect(parseMessages([u("hello")]).ok).toBe(true);
  });

  it("is limited to 20 chats a minute per address", async () => {
    const app = createApp(db(), { apiToken: "tok", lenovoEnv: ENV, lenovoChatFetch: ndjson([{ done: true }]) });
    for (let i = 0; i < 20; i++) await request(app).post("/api/lenovo/chat").set(AUTH).send(MSGS).expect(200);
    await request(app).post("/api/lenovo/chat").set(AUTH).send(MSGS).expect(429);
  });
});

describe("Lenovo error reason", () => {
  it("shows a short reason from the Lenovo on a 404 and hides secrets", async () => {
    const body = (async function* () { yield JSON.stringify({ error: "model 'qwen3:8b' not found, gw-secret-1" }); })();
    const app = createApp(db(), { apiToken: "tok", lenovoEnv: { OLLAMA_BASE_URL: "https://lenovo.example.com", OLLAMA_AUTH_BEARER: "gw-secret-1" }, lenovoChatFetch: async () => ({ status: 404, body }) });
    const r = await request(app).post("/api/lenovo/chat").set(AUTH).send(MSGS).expect(200);
    const err = String(parse(r.text)[0]!.error);
    expect(err).toContain("HTTP 404");
    expect(err).toContain("not found");
    expect(err).not.toContain("gw-secret-1");
  });
});
