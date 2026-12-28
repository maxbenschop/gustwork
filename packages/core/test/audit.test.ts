import { describe, expect, it } from "vitest";
import {
  AUDIT_ACTIONS,
  AUDIT_CATEGORIES,
  REDACTED,
  SYSTEM_ACTOR,
  auditEvent,
  auditRetentionDays,
  csvCell,
  csvHeader,
  csvLine,
  diffFields,
  jsonLine,
  keyLast4,
  scrubSecrets,
  type StoredAuditEvent,
} from "../src/audit";

/** Fake credentials, assembled at runtime so secret scanners don't flag the test file. */
const SK = "sk-";
const FAKE_ANTHROPIC = `${SK}ant-api03-0123456789abcdefghij`;

const ORG = "org-1";
const ana = { id: "u-ana", name: "Ana Ruiz", kind: "person" as const };

describe("audit events", () => {
  it("writes the sentence a person reads, with names as they are now", () => {
    const e = auditEvent(
      { action: "member.role_changed", target: { type: "person", id: "u-sam", name: "Sam Lee" }, changes: [{ field: "Role", before: "Member", after: "Admin" }] },
      { organizationId: ORG, actor: ana, ip: "10.0.0.1" },
    );
    expect(e.summary).toBe("Changed Sam Lee's role from Member to Admin");
    expect(e).toMatchObject({ category: "people", actorName: "Ana Ruiz", actorKind: "person", targetName: "Sam Lee", source: "web", ip: "10.0.0.1" });
  });

  it("names the egress presets an environment save added", () => {
    const target = { type: "environment" as const, id: "e", name: "node-22" };
    const one = auditEvent({ action: "environment.hosts_changed", target, data: { presets: ["GitHub downloads"] } }, { organizationId: ORG, actor: ana });
    expect(one.summary).toBe("Changed the hosts node-22 may reach, adding the GitHub downloads preset");
    const three = auditEvent({ action: "environment.added", target, data: { presets: ["Prisma", "Rust toolchains", "Playwright browsers"] } }, { organizationId: ORG, actor: ana });
    expect(three.summary).toBe("Added the environment node-22, adding the Prisma, Rust toolchains and Playwright browsers presets");
    const none = auditEvent({ action: "environment.hosts_changed", target }, { organizationId: ORG, actor: ana });
    expect(none.summary).toBe("Changed the hosts node-22 may reach");
  });

  it("describes hand-offs with the plan version", () => {
    const e = auditEvent({ action: "plan.handed_off", target: { type: "plan", id: "p", name: "Fix checkout" }, data: { version: 3 } }, { organizationId: ORG, actor: ana });
    expect(e.summary).toBe("Handed off version 3 of Fix checkout to an agent");
  });

  it("names refused attempts by the permission, not its id", () => {
    const e = auditEvent({ action: "access.denied", data: { permission: "manage_models" } }, { organizationId: ORG, actor: ana });
    expect(e.summary).toBe("Tried to manage models and was refused");
  });

  it("names each sign-in method, so passkeys, GitHub, SSO and email links read apart (HALL-108)", () => {
    const said = (method: string, action: "sign_in.succeeded" | "sign_in.failed" = "sign_in.succeeded") =>
      auditEvent({ action, target: { type: "person", name: "Ana" }, data: { method } }, { organizationId: ORG, actor: ana }).summary;
    expect(said("passkey")).toBe("Signed in with a passkey");
    expect(said("github")).toBe("Signed in with GitHub");
    expect(said("email_link")).toBe("Signed in with an email link");
    expect(said("oidc")).toBe("Signed in with single sign-on (OIDC)");
    expect(said("github", "sign_in.failed")).toBe("Failed to sign in as Ana with GitHub");
    expect(new Set(["passkey", "github", "email_link", "email_code", "cli_link", "invite", "oidc", "saml", "setup"].map((m) => said(m))).size).toBe(9);
    const glass = auditEvent({ action: "sign_in.break_glass", target: { type: "person", name: "Ana" }, data: { method: "passkey", domain: "acme.com" } }, { organizationId: ORG, actor: ana });
    expect(glass.summary).toBe("Signed in with a passkey although acme.com requires single sign-on (owner break-glass)");
  });

  it("attributes automatic actions to System", () => {
    const e = auditEvent({ action: "audit.purged", data: { count: 1200, retentionDays: 365 } }, { organizationId: ORG, actor: SYSTEM_ACTOR });
    expect(e).toMatchObject({ actorName: "System", actorKind: "system", source: "system", actorId: null });
    expect(e.summary).toBe("Deleted 1,200 audit events older than 365 days");
  });

  it("every action has a known category and a sentence that doesn't throw on empty input", () => {
    const categories = new Set<string>(AUDIT_CATEGORIES.map((c) => c.id));
    for (const [action, def] of Object.entries(AUDIT_ACTIONS)) {
      expect(categories.has(def.category), action).toBe(true);
      expect(def.sentence({ target: "X", changes: [], data: {} }), action).toBeTruthy();
    }
  });
});

describe("secrets never reach the audit log", () => {
  it("keeps only the last 4 characters of a key, and nothing of a short one", () => {
    expect(keyLast4(`${SK}ant-api03-abcdefghijkl-WXYZ`)).toBe("WXYZ");
    expect(keyLast4("short")).toBe("");
  });

  it("redacts values under secret-sounding keys, but not last-4 fields", () => {
    expect(scrubSecrets({ apiKey: "anything", api_key: "x", token: "t", password: "p", keyLast4: "WXYZ", apiKeyLast4: "WXYZ", name: "OpenAI" })).toEqual({
      apiKey: REDACTED,
      api_key: REDACTED,
      token: REDACTED,
      password: REDACTED,
      keyLast4: "WXYZ",
      apiKeyLast4: "WXYZ",
      name: "OpenAI",
    });
  });

  it("redacts strings that look like credentials, wherever they are", () => {
    // GitHub App tokens are `ghs_<app id>_<JWT>` since 2026.
    const installationToken = `${"gh"}s_1234567_${Buffer.from('{"alg":"RS256","typ":"JWT"}').toString("base64url")}.${Buffer.from('{"iss":"github","exp":1798329600}').toString("base64url")}.${"Ab-9_".repeat(68)}`;
    const leaked = [FAKE_ANTHROPIC, `${"gh"}p_0123456789abcdefghijABCDEFGHIJ`, installationToken, `clone of https://x-access-token:${installationToken}@github.com/acme/api failed`, `${"AK"}IAABCDEFGHIJKLMNOP`, `-----BEGIN RSA ${"PRIVATE"} KEY-----\nMII`];
    for (const secret of leaked) expect(scrubSecrets({ nested: [{ note: secret }] })).toEqual({ nested: [{ note: REDACTED }] });
  });

  it("redacts before/after of a change whose field is a secret", () => {
    expect(scrubSecrets({ field: "API key", before: "old", after: "new" })).toEqual({ field: "API key", before: REDACTED, after: REDACTED });
  });

  it("auditEvent scrubs data and changes it is given by mistake", () => {
    const e = auditEvent(
      { action: "provider.added", target: { type: "provider", name: "Anthropic" }, data: { apiKey: FAKE_ANTHROPIC }, changes: [{ field: "Note", before: null, after: FAKE_ANTHROPIC }] },
      { organizationId: ORG, actor: ana },
    );
    expect(JSON.stringify(e)).not.toContain("0123456789");
  });
});

describe("diffFields", () => {
  it("lists only the fields that changed", () => {
    expect(diffFields({ Name: "a", Description: null }, { Name: "b", Description: null })).toEqual([{ field: "Name", before: "a", after: "b" }]);
  });
});

describe("retention", () => {
  it("defaults to a year and can only be raised", () => {
    expect(auditRetentionDays(undefined)).toBe(365);
    expect(auditRetentionDays("30")).toBe(365);
    expect(auditRetentionDays("730")).toBe(730);
    expect(auditRetentionDays("soon")).toBe(365);
  });
});

describe("export", () => {
  const event: StoredAuditEvent = {
    ...auditEvent(
      { action: "member.role_changed", target: { type: "person", id: "u-sam", name: 'Sam "the boss" Lee' }, changes: [{ field: "Role", before: "Member", after: "Admin" }] },
      { organizationId: ORG, actor: { ...ana, name: "=HYPERLINK(\"http://evil\")" } },
    ),
    id: "evt-1",
    createdAt: new Date("2026-07-01T09:30:00+02:00"),
  };

  it("writes CSV with ISO 8601 UTC times, quoted cells and defused formulas", () => {
    const line = csvLine(event);
    expect(csvHeader().startsWith("time,event_id,action,event,actor")).toBe(true);
    expect(line.startsWith("2026-07-01T07:30:00.000Z,evt-1,member.role_changed,")).toBe(true);
    expect(line).toContain('"Changed Sam ""the boss"" Lee\'s role from Member to Admin"');
    expect(line).toContain(`"'=HYPERLINK(""http://evil"")"`);
    expect(line.endsWith("\r\n")).toBe(true);
  });

  it("defuses every spreadsheet formula prefix", () => {
    for (const p of ["=", "+", "-", "@"]) expect(csvCell(`${p}1+1`)).toBe(`'${p}1+1`);
    expect(csvCell("plain")).toBe("plain");
  });

  it("writes one JSON object per line", () => {
    const parsed = JSON.parse(jsonLine(event));
    expect(parsed).toMatchObject({ id: "evt-1", time: "2026-07-01T07:30:00.000Z", action: "member.role_changed", target: { name: 'Sam "the boss" Lee' } });
  });
});
