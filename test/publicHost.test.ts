import { describe, it, expect } from "vitest";
import { assertPublicHost, isPrivateAddress } from "../server/util/publicHost.js";

describe("public host guard", () => {
  it("flags private, loopback, link-local and reserved addresses", () => {
    for (const ip of ["127.0.0.1", "10.1.2.3", "172.16.0.1", "172.31.255.1", "192.168.1.1", "169.254.169.254", "100.64.0.1", "0.0.0.0", "::1", "fd00::1", "fe80::1", "::ffff:10.0.0.1", "not-an-ip"]) {
      expect(isPrivateAddress(ip), ip).toBe(true);
    }
  });
  it("accepts public addresses", () => {
    for (const ip of ["93.184.216.34", "172.32.0.1", "2606:4700::1111"]) expect(isPrivateAddress(ip), ip).toBe(false);
  });
  it("refuses a name that resolves to any private address, or to nothing", async () => {
    await expect(assertPublicHost("a.example", async () => ["93.184.216.34", "10.0.0.5"])).rejects.toThrow(/non-public/);
    await expect(assertPublicHost("a.example", async () => [])).rejects.toThrow(/does not resolve/);
    await expect(assertPublicHost("a.example", async () => { throw new Error("ENOTFOUND"); })).rejects.toThrow();
    await expect(assertPublicHost("a.example", async () => ["93.184.216.34"])).resolves.toBeUndefined();
  });
});
