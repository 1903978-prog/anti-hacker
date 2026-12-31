import { describe, it, expect } from "vitest";
import { freshDb } from "./helpers.js";
import {
  addDomain,
  getEntry,
  listAllowlist,
  removeDomain,
  setActiveEligible,
  SEED_DOMAINS,
} from "../server/ownership/allowlist.js";
import { createChallenge, verifyOwnership, DNS_TXT_NAME } from "../server/ownership/proof.js";

describe("allowlist", () => {
  it("seeds the expected domains, all unproven", () => {
    const db = freshDb();
    const list = listAllowlist(db);
    expect(list.map((e) => e.domain).sort()).toEqual([...SEED_DOMAINS].sort());
    expect(list.every((e) => !e.ownershipProven && !e.activeEligible)).toBe(true);
  });

  it("normalizes a URL down to its host when adding", () => {
    const db = freshDb();
    const host = addDomain(db, "https://Example.com/some/path?q=1", "op");
    expect(host).toBe("example.com");
    expect(getEntry(db, "example.com")).not.toBeNull();
  });

  it("never accepts an IP address or an internal name as a domain", () => {
    const db = freshDb();
    for (const bad of ["127.0.0.1", "http://169.254.169.254/latest", "10.0.0.5", "0x7f.1", "localhost", "internal", "[::1]"]) {
      expect(addDomain(db, bad, "op"), bad).toBeNull();
    }
    expect(addDomain(db, "example.com", "op")).toBe("example.com");
  });

  it("rejects garbage input", () => {
    const db = freshDb();
    expect(addDomain(db, "not a domain!!", "op")).toBeNull();
  });

  it("removes a domain", () => {
    const db = freshDb();
    expect(removeDomain(db, "eendigo.com", "op")).toBe(true);
    expect(getEntry(db, "eendigo.com")).toBeNull();
  });

  it("refuses active-eligible until ownership is proven", () => {
    const db = freshDb();
    expect(setActiveEligible(db, "eendigo.com", true, "op")).toBe(false);
    expect(getEntry(db, "eendigo.com")?.activeEligible).toBe(false);
  });
});

describe("proof of ownership", () => {
  it("verifies via DNS TXT when the issued token is present", async () => {
    const db = freshDb();
    const challenge = createChallenge(db, "eendigo.com", "op");
    expect(challenge).not.toBeNull();
    const token = challenge!.token;

    const resolveTxt = async (name: string) => {
      expect(name).toBe(DNS_TXT_NAME("eendigo.com"));
      return [["some-other"], [token]];
    };
    const result = await verifyOwnership(db, "eendigo.com", "dns-txt", "op", { resolveTxt });
    expect(result.verified).toBe(true);
    expect(getEntry(db, "eendigo.com")?.ownershipProven).toBe(true);
  });

  it("fails closed when the TXT token is absent", async () => {
    const db = freshDb();
    createChallenge(db, "eendigo.com", "op");
    const resolveTxt = async () => [["unrelated"]];
    const result = await verifyOwnership(db, "eendigo.com", "dns-txt", "op", { resolveTxt });
    expect(result.verified).toBe(false);
    expect(getEntry(db, "eendigo.com")?.ownershipProven).toBe(false);
  });

  it("fails closed when a resolver throws", async () => {
    const db = freshDb();
    createChallenge(db, "eendigo.com", "op");
    const resolveTxt = async () => {
      throw new Error("ENOTFOUND");
    };
    const result = await verifyOwnership(db, "eendigo.com", "dns-txt", "op", { resolveTxt });
    expect(result.verified).toBe(false);
  });

  it("verifies via token file", async () => {
    const db = freshDb();
    const { token } = createChallenge(db, "10bonds.com", "op")!;
    const fetchTokenFile = async () => `# secval\n${token}\n`;
    const result = await verifyOwnership(db, "10bonds.com", "token-file", "op", { fetchTokenFile });
    expect(result.verified).toBe(true);
  });

  it("refuses verification without a challenge", async () => {
    const db = freshDb();
    const result = await verifyOwnership(db, "eendigo.com", "dns-txt", "op", {
      resolveTxt: async () => [["anything"]],
    });
    expect(result.verified).toBe(false);
    expect(result.reason).toMatch(/no challenge/);
  });

  it("allows active-eligible once ownership is proven", async () => {
    const db = freshDb();
    const { token } = createChallenge(db, "eendigo.com", "op")!;
    await verifyOwnership(db, "eendigo.com", "dns-txt", "op", {
      resolveTxt: async () => [[token]],
    });
    expect(setActiveEligible(db, "eendigo.com", true, "op")).toBe(true);
    expect(getEntry(db, "eendigo.com")?.activeEligible).toBe(true);
  });
});

describe("ownership verification and the kill switch", () => {
  it("makes no network call and audits a refusal while the kill switch is engaged", async () => {
    const { engage } = await import("../server/governance/killswitch.js");
    const { listAudit } = await import("../server/audit/log.js");
    const db = freshDb();
    const { token } = createChallenge(db, "eendigo.com", "op")!;
    engage(db, "test");
    let calls = 0;
    const verifiers = {
      resolveTxt: async () => { calls++; return [[token]]; },
      fetchTokenFile: async () => { calls++; return token; },
    };
    for (const method of ["dns-txt", "token-file"] as const) {
      const result = await verifyOwnership(db, "eendigo.com", method, "op", verifiers);
      expect(result.verified).toBe(false);
      expect(result.reason).toMatch(/kill switch/i);
    }
    expect(calls).toBe(0);
    expect(getEntry(db, "eendigo.com")?.ownershipProven).toBe(false);
    const denied = listAudit(db, 20).filter((a) => a.action === "ownership.verify" && a.decision === "deny");
    expect(denied).toHaveLength(2);
    expect(denied[0]?.reason).toMatch(/kill switch/i);
  });

  it("the verify route answers 423 with no network call while engaged", async () => {
    const { default: request } = await import("supertest");
    const { createApp } = await import("../server/app.js");
    const { engage } = await import("../server/governance/killswitch.js");
    const db = freshDb();
    createChallenge(db, "eendigo.com", "op");
    engage(db, "test");
    const app = createApp(db, { apiToken: "t" });
    const res = await request(app).post("/api/allowlist/eendigo.com/verify").set({ Authorization: "Bearer t" }).send({ method: "dns-txt" });
    expect(res.status).toBe(423);
    expect(res.body.verified).toBe(false);
    expect(getEntry(db, "eendigo.com")?.ownershipProven).toBe(false);
  });
});
