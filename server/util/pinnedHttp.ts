import http from "node:http";
import https from "node:https";
import { isIP, type LookupFunction } from "node:net";
import { isPrivateAddress, type Lookup } from "./publicHost.js";
import { lookup as dnsLookup } from "node:dns/promises";

/**
 * SSRF / DNS-rebinding guard. The name is resolved ONCE, every answer is checked
 * to be public, and the connection is then made to that exact address. The
 * transport's own resolution (`lookup` option) just hands back the pinned
 * address, so a second DNS answer can never redirect the connection. The Host
 * header and TLS SNI still use the original name.
 */

const realLookup: Lookup = async (host) => (await dnsLookup(host, { all: true })).map((r) => r.address);

export interface PinnedTarget {
  address: string;
  family: 4 | 6;
  lookup: LookupFunction;
}

/** Resolves `host` once; throws unless every address is public. Fail closed. */
export async function resolvePinned(host: string, resolve: Lookup = realLookup): Promise<PinnedTarget> {
  const addrs = await resolve(host);
  if (addrs.length === 0) throw new Error(`${host} does not resolve`);
  if (addrs.some(isPrivateAddress)) throw new Error(`${host} resolves to a non-public address; refused`);
  const address = addrs[0] as string;
  const family = isIP(address) as 4 | 6;
  const lookup: LookupFunction = (_name, options, cb) => {
    if ((options as { all?: boolean }).all) {
      (cb as unknown as (e: null, a: { address: string; family: number }[]) => void)(null, [{ address, family }]);
    } else {
      cb(null, address, family);
    }
  };
  return { address, family, lookup };
}

export interface PinnedRequestOptions {
  method?: string;
  headers?: Record<string, string>;
  body?: string;
  timeoutMs: number;
  /** Keep up to this many bytes of the body (default 0: discard unread). */
  maxBodyBytes?: number;
  resolve?: Lookup;
  /** Test seam; defaults to node:http(s).request. */
  requestImpl?: typeof https.request;
}

export interface PinnedResponse {
  status: number;
  headers: Record<string, string>;
  setCookies: string[];
  text: string;
}

export async function pinnedRequest(url: string, opts: PinnedRequestOptions): Promise<PinnedResponse> {
  const u = new URL(url);
  const pinned = await resolvePinned(u.hostname, opts.resolve);
  const secure = u.protocol === "https:";
  if (!secure && u.protocol !== "http:") throw new Error(`unsupported protocol ${u.protocol}`);
  const impl = opts.requestImpl ?? (secure ? https.request : (http.request as unknown as typeof https.request));
  const max = opts.maxBodyBytes ?? 0;
  const headers = { ...(opts.headers ?? {}) };
  if (opts.body !== undefined) headers["content-length"] = String(Buffer.byteLength(opts.body));

  return new Promise<PinnedResponse>((resolve, reject) => {
    const req = impl(
      {
        protocol: u.protocol,
        hostname: u.hostname.replace(/^\[|\]$/g, ""),
        port: u.port || (secure ? 443 : 80),
        path: u.pathname + u.search,
        method: opts.method ?? "GET",
        headers,
        lookup: pinned.lookup,
        servername: isIP(u.hostname) ? undefined : u.hostname,
        signal: AbortSignal.timeout(opts.timeoutMs),
      },
      (res) => {
        const out: Record<string, string> = {};
        for (const [k, v] of Object.entries(res.headers)) {
          if (v !== undefined) out[k.toLowerCase()] = Array.isArray(v) ? v.join(", ") : v;
        }
        const raw = res.headers["set-cookie"];
        const setCookies = Array.isArray(raw) ? raw : raw ? [raw] : [];
        const chunks: Buffer[] = [];
        let size = 0;
        const finish = () => resolve({ status: res.statusCode ?? 0, headers: out, setCookies, text: Buffer.concat(chunks).toString("utf8") });
        if (max === 0) {
          res.destroy(); // discard the body unread
          finish();
          return;
        }
        res.on("data", (c: Buffer) => {
          if (size < max) chunks.push(c.subarray(0, max - size));
          size += c.length;
          if (size >= max) res.destroy();
        });
        res.on("end", finish);
        res.on("close", finish);
        res.on("error", () => finish());
      },
    );
    req.on("error", reject);
    if (opts.body !== undefined) req.write(opts.body);
    req.end();
  });
}
