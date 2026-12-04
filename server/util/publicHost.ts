import { lookup } from "node:dns/promises";
import { isIP } from "node:net";

/** True for addresses that must never be scanned: this machine, private networks, link-local (cloud metadata), reserved. */
export function isPrivateAddress(ip: string): boolean {
  const v = isIP(ip);
  if (v === 4) {
    const [a, b] = ip.split(".").map(Number) as [number, number];
    return (
      a === 0 || a === 10 || a === 127 || a >= 224 ||
      (a === 169 && b === 254) ||
      (a === 172 && b >= 16 && b <= 31) ||
      (a === 192 && b === 168) ||
      (a === 100 && b >= 64 && b <= 127)
    );
  }
  if (v === 6) {
    const x = ip.toLowerCase();
    const mapped = /^::ffff:(\d+\.\d+\.\d+\.\d+)$/.exec(x);
    if (mapped) return isPrivateAddress(mapped[1] as string);
    return x === "::" || x === "::1" || /^f[cd]/.test(x) || /^fe[89ab]/.test(x) || x.startsWith("ff");
  }
  return true; // not an address at all: refuse
}

export type Lookup = (host: string) => Promise<string[]>;

const realLookup: Lookup = async (host) => (await lookup(host, { all: true })).map((r) => r.address);

/**
 * Fail-closed check run right before any network contact with a target: every
 * address the name resolves to must be public. Throws otherwise (also when the
 * name does not resolve). Leaves the policy engine untouched; this is an extra
 * guard on top of it.
 */
export async function assertPublicHost(host: string, resolve: Lookup = realLookup): Promise<void> {
  const addrs = await resolve(host);
  if (addrs.length === 0) throw new Error(`${host} does not resolve`);
  const bad = addrs.find(isPrivateAddress);
  if (bad) throw new Error(`${host} resolves to a non-public address; refused`);
}

/**
 * Which proxy hops Express may believe (`trust proxy`). The direct peer (Render's load balancer) is trusted,
 * and so is any further hop with an internal address (the platform's own proxies, which compplan measured on
 * Render on 11 Nov 2026 to be all that a single trusted hop ever shows). Express then takes the RIGHTMOST
 * PUBLIC entry of X-Forwarded-For as the client: whatever a visitor writes sits to the left of it, so faking
 * the header cannot choose or rotate the address, and different visitors do not share one bucket.
 */
export function trustProxy(addr: string, hop: number): boolean {
  return hop < 1 || isPrivateAddress(addr);
}
