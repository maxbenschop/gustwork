import { describe, expect, it } from "vitest";
import { credentialExpiry, currentExpiryAlert, daysLeft, expiryDate, expiryMessage, expiryPhrase, reachedExpiryAlerts } from "../src/credential-expiry";

describe("credential expiry", () => {
  it("reads dates from forms, env and APIs", () => {
    expect(expiryDate("")).toBeNull();
    expect(expiryDate(undefined)).toBeNull();
    expect(expiryDate(" 2027-03-01 ")).toBe("2027-03-01");
    expect(expiryDate("2027-03-01T12:00:00.000Z")).toBe("2027-03-01");
    expect(() => expiryDate("2027-02-30")).toThrow("not a date");
    expect(() => expiryDate("next year")).toThrow("not a date");
  });

  it("counts whole days in UTC", () => {
    const now = new Date("2026-12-10T23:30:00Z");
    expect(daysLeft("2026-12-10", now)).toBe(0);
    expect(daysLeft("2026-12-11", now)).toBe(1);
    expect(daysLeft("2027-01-09", now)).toBe(30);
    expect(daysLeft("2026-12-08", now)).toBe(-2);
  });

  it("words the days left", () => {
    expect(expiryPhrase(5)).toBe("expires in 5 days");
    expect(expiryPhrase(1)).toBe("expires tomorrow");
    expect(expiryPhrase(0)).toBe("expires today");
    expect(expiryPhrase(-1)).toBe("ran out 1 day ago");
  });

  it("alerts at 30, 14 and 3 days, sending only the closest level reached", () => {
    expect(reachedExpiryAlerts(45)).toEqual([]);
    expect(reachedExpiryAlerts(30)).toEqual([30]);
    expect(reachedExpiryAlerts(10)).toEqual([30, 14]);
    expect(reachedExpiryAlerts(0)).toEqual([30, 14, 3]);
    expect(reachedExpiryAlerts(-1)).toEqual([]);
    expect(currentExpiryAlert(10)).toBe(14);
    expect(currentExpiryAlert(2)).toBe(3);
    expect(currentExpiryAlert(31)).toBeNull();
  });
});

describe("credentialExpiry", () => {
  it("takes the stored date, or the environment's for a credential from .env", () => {
    expect(credentialExpiry({}, "github", {})).toBeNull();
    expect(credentialExpiry({}, "bitbucket-dc", { bitbucket: { tokenExpiresAt: "2027-01-01" } })).toMatchObject({ host: "bitbucket", name: "Bitbucket", expiresOn: "2027-01-01", source: "database" });
    expect(credentialExpiry({ BITBUCKET_TOKEN: "t", BITBUCKET_TOKEN_EXPIRES_AT: "2027-02-01" }, "bitbucket", {})).toMatchObject({ expiresOn: "2027-02-01", source: "env" });
    expect(credentialExpiry({ GITLAB_TOKEN: "t" }, "gitlab", {}, "2027-03-01T00:00:00Z")).toMatchObject({ host: "gitlab", expiresOn: "2027-03-01" });
    expect(credentialExpiry({ GITLAB_TOKEN: "t", GUSTWORK_HOSTED: "1" }, "gitlab", {}, "2027-03-01")).toBeNull();
  });
  it("knows that a managed identity has no secret to expire", () => {
    expect(credentialExpiry({}, "azure-devops", { azureDevOps: { authKind: "pat", secretExpiresAt: "2027-01-01" } })).toMatchObject({ what: "personal access token" });
    expect(credentialExpiry({}, "azure-devops", { azureDevOps: { authKind: "managed-identity", secretExpiresAt: null } })).toBeNull();
    const sp = { AZURE_DEVOPS_ORG: "acme", AZURE_DEVOPS_CLIENT_ID: "c", AZURE_DEVOPS_CLIENT_SECRET: "s", AZURE_DEVOPS_TENANT_ID: "t", AZURE_DEVOPS_SECRET_EXPIRES_AT: "2027-01-01" };
    expect(credentialExpiry(sp, "azure-devops", {})).toMatchObject({ what: "client secret", source: "env" });
    expect(credentialExpiry({ AZURE_DEVOPS_ORG: "acme", AZURE_DEVOPS_MANAGED_IDENTITY: "1", AZURE_DEVOPS_SECRET_EXPIRES_AT: "2027-01-01" }, "azure-devops", {})).toBeNull();
  });
  it("words the message for owners", () => {
    const c = { host: "bitbucket", name: "Bitbucket", what: "access token", expiresOn: "2026-12-13", source: "database" } as const;
    expect(expiryMessage(c, new Date("2026-12-10T08:00:00Z"))).toBe(
      "Gustwork's Bitbucket access token expires in 3 days (2026-12-13). After that every run, review and webhook on Bitbucket fails. Create a new one on Bitbucket and reconnect Bitbucket under Admin → Setup.",
    );
    expect(expiryMessage({ ...c, source: "env" }, new Date("2026-12-20T08:00:00Z"))).toMatch(/^Gustwork's Bitbucket access token ran out 7 days ago \(2026-12-13\)\. Every run.*BITBUCKET_TOKEN_EXPIRES_AT/);
  });
});
