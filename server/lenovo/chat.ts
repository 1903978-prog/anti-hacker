/**
 * Chat with the Lenovo (local Ollama), one conversation at a time, streamed word by word.
 *
 * Rules kept here (CLAUDE.md sections 2 and 5):
 *  - Only `qwen3:8b`, always with keep_alive. The browser can never choose another model.
 *  - Every request passes the policy gate first. Refused, or gate unreachable = nothing is sent (fail closed).
 *  - Hard caps: messages, characters, answer length and run time. Exceeding one stops the answer.
 *  - Nothing is stored here: the conversation lives only in the browser tab. The audit trail
 *    (written by the policy gate) records the fact of the request, never the text.
 *  - Login to the gateway: `OLLAMA_AUTH_BEARER` (as compplan) and/or the Cloudflare pair. Secrets are only read from secval's own environment and are never returned or logged.
 */
import type { Request, Response } from "express";

export const CHAT_MODEL = "qwen3:8b"; // the only model allowed on the Lenovo (Livio, 04 Nov 2026)
export const CHAT_LIMITS = {
  maxMessages: 40,
  maxCharsPerMessage: 8_000,
  maxTotalChars: 24_000,
  maxAnswerTokens: 2_048,
  maxRuntimeMs: 180_000,
  maxAnswerChars: 20_000,
} as const;

const SYSTEM_PROMPT =
  "You are a helpful, friendly assistant. Answer clearly and concisely in the user's language. " +
  "Use Markdown when it helps (lists, code blocks). If you are not sure, say so.";

export interface ChatMessage {
  role: "user" | "assistant";
  content: string;
}

export interface ChatFetchResult {
  status: number;
  body: AsyncIterable<Uint8Array | string> | null;
}
export type ChatFetch = (
  url: string,
  init: { method: string; headers: Record<string, string>; body: string; signal: AbortSignal },
) => Promise<ChatFetchResult>;

export interface ChatDeps {
  fetch?: ChatFetch;
  /** Policy gate (secval rule 5). Refused = nothing is sent. */
  approve?: (target: string) => { allowed: boolean; reason: string };
}

/** A short, secret-free reason from the Lenovo's own error body (for example "model not found"), so a 404 is diagnosable. */
async function errorReason(body: ChatFetchResult["body"], secrets: string[]): Promise<string> {
  if (!body) return "";
  try {
    const dec = new TextDecoder();
    let text = "";
    for await (const c of body) {
      text += typeof c === "string" ? c : dec.decode(c, { stream: true });
      if (text.length > 600) break;
    }
    for (const sec of secrets) if (sec && sec.length >= 6) text = text.split(sec).join("[hidden]");
    let reason = text;
    try { const j = JSON.parse(text) as { error?: unknown }; if (typeof j.error === "string") reason = j.error; } catch { /* not JSON */ }
    reason = reason.replace(/<[^>]*>/g, " ").split("").map((ch) => (ch.charCodeAt(0) < 32 ? " " : ch)).join("").replace(/\s+/g, " ").trim().slice(0, 160);
    return reason ? ` (${reason})` : "";
  } catch { return ""; }
}

const realFetch: ChatFetch = async (url, init) => {
  const r = await fetch(url, { ...init, redirect: "manual" });
  return { status: r.status, body: r.body as unknown as AsyncIterable<Uint8Array> | null };
};

/** Checks the conversation the browser sent. Returns the clean list or the reason it was refused. */
export function parseMessages(raw: unknown): { ok: true; messages: ChatMessage[] } | { ok: false; error: string } {
  if (!Array.isArray(raw) || raw.length === 0) return { ok: false, error: "Send at least one message." };
  if (raw.length > CHAT_LIMITS.maxMessages) return { ok: false, error: `This chat is too long (more than ${CHAT_LIMITS.maxMessages} messages). Start a new chat.` };
  const out: ChatMessage[] = [];
  let total = 0;
  for (const m of raw) {
    const role = (m as { role?: unknown })?.role;
    const content = (m as { content?: unknown })?.content;
    if ((role !== "user" && role !== "assistant") || typeof content !== "string") return { ok: false, error: "A message is not valid." };
    if (content.length > CHAT_LIMITS.maxCharsPerMessage) return { ok: false, error: `A message is too long (limit ${CHAT_LIMITS.maxCharsPerMessage} characters).` };
    total += content.length;
    out.push({ role, content });
  }
  if (total > CHAT_LIMITS.maxTotalChars) return { ok: false, error: "This chat is too long. Start a new chat." };
  if (out[out.length - 1]!.role !== "user") return { ok: false, error: "The last message must be yours." };
  if (!out[out.length - 1]!.content.trim()) return { ok: false, error: "The message is empty." };
  return { ok: true, messages: out };
}

function line(res: Response, obj: Record<string, unknown>): void {
  res.write(JSON.stringify(obj) + "\n");
}

/**
 * Answers one chat turn as a stream of JSON lines: {"t":"text"} pieces, then {"done":true}
 * or {"error":"reason"}. Status codes are used only before the stream starts.
 */
export async function handleChat(
  req: Request,
  res: Response,
  env: Record<string, string | undefined> = process.env,
  deps: ChatDeps = {},
): Promise<void> {
  const parsed = parseMessages((req.body as { messages?: unknown } | undefined)?.messages);
  if (!parsed.ok) {
    res.status(400).json({ error: parsed.error });
    return;
  }
  const base = (env.OLLAMA_BASE_URL ?? "").trim().replace(/\/+$/, "");
  const cid = env.OLLAMA_CF_ACCESS_CLIENT_ID ?? "";
  const secret = env.OLLAMA_CF_ACCESS_CLIENT_SECRET ?? "";
  const bearer = env.OLLAMA_AUTH_BEARER ?? ""; // the gateway password compplan uses (Tailscale Funnel gateway)
  const hasCf = Boolean(cid && secret);
  const missing = [!base && "OLLAMA_BASE_URL", !bearer && !hasCf && "OLLAMA_AUTH_BEARER"].filter(Boolean);
  if (missing.length || !base.startsWith("https://")) {
    res.status(503).json({ error: missing.length ? `The Lenovo is not set up in secval (missing: ${missing.join(", ")}).` : "OLLAMA_BASE_URL must start with https://." });
    return;
  }
  // Fail closed: no gate, or a refusal, means nothing leaves secval.
  if (!deps.approve) {
    res.status(503).json({ error: "The policy gate is not available, so nothing was sent." });
    return;
  }
  let host = "";
  try { host = new URL(base).hostname; } catch { /* handled below */ }
  const decision = host ? deps.approve(host) : { allowed: false, reason: "the address is not valid" };
  if (!decision.allowed) {
    res.status(403).json({ error: `secval's policy refused this chat (${decision.reason}).` });
    return;
  }

  const ctl = new AbortController();
  const timer = setTimeout(() => ctl.abort(), CHAT_LIMITS.maxRuntimeMs);
  // Stop pressed or tab closed: stop asking the Lenovo too.
  res.on("close", () => ctl.abort());

  res.status(200);
  res.setHeader("content-type", "application/x-ndjson; charset=utf-8");
  res.setHeader("cache-control", "no-store");
  res.setHeader("x-accel-buffering", "no");
  res.flushHeaders?.();

  try {
    const f = deps.fetch ?? realFetch;
    const r = await f(base + "/api/chat", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        ...(hasCf ? { "CF-Access-Client-Id": cid, "CF-Access-Client-Secret": secret } : {}),
        ...(bearer ? { authorization: `Bearer ${bearer}` } : {}),
      },
      body: JSON.stringify({
        model: CHAT_MODEL,
        stream: true,
        think: false,
        keep_alive: "30m",
        options: { num_predict: CHAT_LIMITS.maxAnswerTokens },
        messages: [{ role: "system", content: SYSTEM_PROMPT }, ...parsed.messages],
      }),
      signal: ctl.signal,
    });
    if (r.status !== 200 || !r.body) {
      if (r.status === 403 || r.status === 401) { line(res, { error: "The Lenovo refused the connection (token or tunnel)." }); return; }
      line(res, { error: `The Lenovo answered HTTP ${r.status}${await errorReason(r.body, [bearer, secret])}.` });
      return;
    }
    const dec = new TextDecoder();
    let buf = "";
    let chars = 0;
    // Passes one JSON object from the Lenovo on to the browser. True = the answer is over.
    const take = (raw: string): boolean => {
      let j: { message?: { content?: unknown }; done?: boolean; error?: unknown };
      try { j = JSON.parse(raw); } catch { return false; }
      if (j.error) { line(res, { error: "The Lenovo reported a problem." }); return true; }
      const t = typeof j.message?.content === "string" ? j.message.content : "";
      if (t) {
        chars += t.length;
        if (chars > CHAT_LIMITS.maxAnswerChars) { line(res, { t: "", done: true, truncated: true }); return true; }
        line(res, { t });
      }
      if (j.done) { line(res, { done: true }); return true; }
      return false;
    };
    for await (const chunk of r.body) {
      buf += typeof chunk === "string" ? chunk : dec.decode(chunk, { stream: true });
      let nl: number;
      while ((nl = buf.indexOf("\n")) >= 0) {
        const raw = buf.slice(0, nl).trim();
        buf = buf.slice(nl + 1);
        if (raw && take(raw)) return;
      }
    }
    // The gateway can send the whole answer as one object with no line break after it.
    const rest = (buf + dec.decode()).trim();
    if (rest && take(rest)) return;
    line(res, { done: true });
  } catch {
    if (!res.writableEnded) line(res, { error: ctl.signal.aborted ? "Stopped (too slow or cancelled)." : "No answer from the Lenovo (tunnel down or too slow)." });
  } finally {
    clearTimeout(timer);
    if (!res.writableEnded) res.end();
  }
}
