import { afterAll, beforeAll, describe, expect, it } from "vitest";
import http from "node:http";
import type { AddressInfo } from "node:net";
import type https from "node:https";
import { pinnedRequest, resolvePinned } from "../server/util/pinnedHttp.js";

/** A rebinding resolver: public on the first call, private on every later call. */
function rebindingResolver() {
  const calls: string[] = [];
  const resolve = async (host: string) => {
    calls.push(host);
    return calls.length === 1 ? ["93.184.216.34"] : ["127.0.0.1"];
  };
  return { calls, resolve };
}

describe("DNS pinning (SSRF / rebinding)", () => {
  let server: http.Server;
  let port = 0;
  beforeAll(async () => {
    server = http.createServer((req, res) => {
      res.setHeader("set-cookie", ["a=1", "b=2"]);
      res.setHeader("x-host", String(req.headers.host));
      res.end("token-body");
    });
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
    port = (server.address() as AddressInfo).port;
  });
  afterAll(() => new Promise<void>((r) => server.close(() => r())));

  it("resolves once and hands the transport the pinned (first, public) address", async () => {
    const { calls, resolve } = rebindingResolver();
    type Cb = (e: unknown, a: unknown, f?: unknown) => void;
    type Seen = { lookup: (n: string, o: { all: boolean }, cb: Cb) => void; hostname: string; servername?: string };
    let seen: Seen | undefined;
    const requestImpl = ((opts: Seen) => {
      seen = opts;
      throw new Error("stop before connecting");
    }) as unknown as typeof https.request;

    await expect(
      pinnedRequest("https://rebind.example/x", { timeoutMs: 1000, resolve, requestImpl }),
    ).rejects.toThrow("stop before connecting");

    // The transport asks "its" resolver three times; it must always get the pinned address.
    const answers: unknown[] = [];
    for (const all of [false, true, false]) {
      seen!.lookup("rebind.example", { all }, (_e, a, f) => answers.push(all ? a : [a, f]));
    }
    expect(answers).toEqual([["93.184.216.34", 4], [{ address: "93.184.216.34", family: 4 }], ["93.184.216.34", 4]]);
    expect(calls).toEqual(["rebind.example"]); // exactly one DNS resolution
    expect(seen!.hostname).toBe("rebind.example"); // Host header / SNI keep the name
    expect(seen!.servername).toBe("rebind.example");
  });

  it("refuses when any answer is private, and never connects", async () => {
    let connected = false;
    const requestImpl = (() => {
      connected = true;
      throw new Error("must not connect");
    }) as unknown as typeof https.request;
    await expect(
      pinnedRequest("https://x.example/", { timeoutMs: 1000, resolve: async () => ["8.8.8.8", "10.0.0.1"], requestImpl }),
    ).rejects.toThrow("non-public");
    await expect(resolvePinned("x.example", async () => [])).rejects.toThrow("does not resolve");
    expect(connected).toBe(false);
  });

  it("end to end: parses status, headers, cookies and keeps the Host header", async () => {
    const { calls, resolve } = rebindingResolver();
    // Redirect only the socket to the local test server; validation and pinning stay real.
    type LookupCb = (e: null, a: string | { address: string; family: number }[], f?: number) => void;
    const toLocal = (_n: string, o: { all?: boolean }, c: LookupCb) =>
      o.all ? c(null, [{ address: "127.0.0.1", family: 4 }]) : c(null, "127.0.0.1", 4);
    const requestImpl = ((opts: http.RequestOptions, cb: (r: http.IncomingMessage) => void) =>
      http.request({ ...opts, port, lookup: toLocal as never }, cb)) as unknown as typeof https.request;
    const res = await pinnedRequest(`http://rebind.example:${port}/p`, { timeoutMs: 2000, resolve, requestImpl, maxBodyBytes: 4096 });
    expect(res.status).toBe(200);
    expect(res.setCookies).toEqual(["a=1", "b=2"]);
    expect(res.headers["x-host"]).toBe(`rebind.example:${port}`);
    expect(res.text).toBe("token-body");
    expect(calls).toHaveLength(1);
  });
});
