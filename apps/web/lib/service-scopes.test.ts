import { describe, expect, it } from "vitest";
import { CONFIG_SECTIONS, configPermission } from "@gustwork/core";
import { isServiceToken, scopePermissions, SERVICE_SCOPES, parseServiceScopes, reachesWorkspace, rotatedExpiry, rotationDays, serviceTokenDays, serviceTokenState } from "./service-scopes";

const now = new Date("2026-12-08T12:00:00Z");
const HOUR = 3_600_000;
const DAY = 24 * HOUR;

describe("service account rules", () => {
  it("knows service tokens by their prefix", () => {
    expect(isServiceToken("gustwork_svc_abc")).toBe(true);
    expect(isServiceToken("gustwork_abc")).toBe(false);
  });

  it("keeps scopes in a fixed order and refuses unknown ones", () => {
    expect(parseServiceScopes(["config:read", "deployments:write"])).toEqual(["deployments:write", "config:read"]);
    expect(parseServiceScopes([])).toEqual([]);
    expect(() => parseServiceScopes(["admin"])).toThrow(/no scope called admin/);
  });

  it("offers lifetimes up to a year", () => {
    expect(serviceTokenDays("90")).toBe(90);
    expect(serviceTokenDays(365)).toBe(365);
    expect(() => serviceTokenDays("366")).toThrow();
    expect(() => serviceTokenDays(undefined)).toThrow();
  });

  it("lets a rotated token work 24 hours more, never longer than it had", () => {
    expect(rotatedExpiry(new Date(now.getTime() + 30 * DAY), now)).toEqual(new Date(now.getTime() + DAY));
    expect(rotatedExpiry(new Date(now.getTime() + HOUR), now)).toEqual(new Date(now.getTime() + HOUR));
    expect(rotationDays({ createdAt: now, expiresAt: new Date(now.getTime() + 30 * DAY) })).toBe(30);
  });

  it("refuses revoked, disabled, ownerless and expired tokens", () => {
    const live = { expiresAt: new Date(now.getTime() + DAY), revokedAt: null };
    const active = { disabledAt: null, ownerTeamId: "t" };
    expect(serviceTokenState(live, active, now)).toBe("ok");
    expect(serviceTokenState({ ...live, revokedAt: now }, active, now)).toBe("revoked");
    expect(serviceTokenState(live, { ...active, disabledAt: now }, now)).toBe("disabled");
    expect(serviceTokenState(live, { ...active, ownerTeamId: null }, now)).toBe("disabled");
    expect(serviceTokenState({ ...live, expiresAt: now }, active, now)).toBe("expired");
  });

  it("reaches every workspace without a limit, else only the listed ones", () => {
    expect(reachesWorkspace(null, "w1")).toBe(true);
    expect(reachesWorkspace(["w1"], "w1")).toBe(true);
    expect(reachesWorkspace([], "w1")).toBe(false);
  });

  it("maps each scope to the permissions a person needs to grant it", () => {
    expect(scopePermissions([])).toEqual([]);
    expect(scopePermissions(["deployments:write", "test-maps:write"])).toEqual(["manage_workspaces"]);
    expect(scopePermissions(["runs:read"])).toEqual(["view_workspaces", "manage_workspaces"]);
    // config:read exports every section, so it needs every section's permission.
    for (const s of CONFIG_SECTIONS) expect(scopePermissions(["config:read"])).toContain(configPermission(s));
    // Every scope stands in for something: none can be handed out for free.
    for (const s of SERVICE_SCOPES) expect(scopePermissions([s.id]).length).toBeGreaterThan(0);
  });
});
