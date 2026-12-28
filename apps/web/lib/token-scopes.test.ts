import { describe, expect, it } from "vitest";
import { accessLabel, requiredScope, scopesFor, tokenAllows, tokenDays, tokenExpired } from "./token-scopes";

describe("token scopes", () => {
  it("asks admin for /api/v1/admin, read for other GETs, write for the rest", () => {
    expect(requiredScope("GET", "/api/v1/admin/config")).toBe("admin");
    expect(requiredScope("PUT", "/api/v1/admin/providers/x")).toBe("admin");
    expect(requiredScope("GET", "/api/v1/administrators")).toBe("read");
    expect(requiredScope("GET", "/api/v1/runs")).toBe("read");
    expect(requiredScope("POST", "/api/v1/runs/1/cancel")).toBe("write");
  });

  it("lets an older token without scopes do what its role allows", () => {
    expect(tokenAllows(null, "admin")).toBe(true);
    expect(tokenAllows(["read"], "write")).toBe(false);
    expect(tokenAllows(["read", "write"], "write")).toBe(true);
  });

  it("names access levels and refuses unknown choices", () => {
    expect(accessLabel(null)).toBe("Full access");
    expect(accessLabel(scopesFor("read"))).toBe("Read only");
    expect(accessLabel(scopesFor("admin"))).toBe("Read, write and admin");
    expect(() => scopesFor("root")).toThrow();
    expect(tokenDays("90")).toBe(90);
    expect(() => tokenDays("10000")).toThrow();
  });

  it("expires a token at its own expiry, or at the cut-off when it has none", () => {
    const now = new Date("2027-01-10T00:00:00Z");
    expect(tokenExpired({ expiresAt: new Date("2027-01-09T00:00:00Z") }, null, now)).toBe(true);
    expect(tokenExpired({ expiresAt: new Date("2027-02-01T00:00:00Z") }, new Date("2027-01-01T00:00:00Z"), now)).toBe(false);
    expect(tokenExpired({ expiresAt: null }, null, now)).toBe(false);
    expect(tokenExpired({ expiresAt: null }, new Date("2027-01-01T00:00:00Z"), now)).toBe(true);
    expect(tokenExpired({ expiresAt: null }, new Date("2027-02-01T00:00:00Z"), now)).toBe(false);
  });
});
