/**
 * Admin → Security (HALL-151): sign-in settings are the owner's alone (manage_sign_in). For each
 * action, an admin is refused and nothing changes; the owner's change lands; and it is audited.
 * Against a real Postgres (PGlite with Gustwork's migrations and row-level security) with the app's
 * own permission checks, run as a signed-in person (test/admin-actions.ts). DNS and the mail server
 * are stubbed.
 */
import { beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

const net = vi.hoisted(() => ({ txt: new Map<string, string[][]>(), mails: [] as { to: unknown; subject?: string }[], origin: null as string | null }));

vi.mock("server-only", () => ({}));
vi.mock("next/cache", () => ({ revalidatePath: () => {} }));
vi.mock("next/headers", async () => ({
  ...(await import("@/test/admin-actions")).nextHeaders(),
  headers: async () => new Headers(net.origin ? { origin: net.origin } : {}),
}));
vi.mock("next/navigation", async () => (await import("@/test/admin-actions")).nextNavigation());
vi.mock("@/lib/db", async () => (await import("@/test/admin-actions")).requestDb());
vi.mock("node:dns/promises", async (orig) => ({
  ...(await orig<typeof import("node:dns/promises")>()),
  resolveTxt: async (name: string) => net.txt.get(name) ?? [],
}));
vi.mock("@gustwork/notify/smtp", async (orig) => ({
  ...(await orig<typeof import("@gustwork/notify/smtp")>()),
  sendMail: async (_smtp: unknown, m: { to: unknown; subject?: string }) => void net.mails.push(m),
}));

const { audited, auditRows, expectForbidden, form, harness, notAudited, resetDb, s, signInAs, startDb, system } = await import("@/test/admin-actions");
const { verificationRecord } = await import("@gustwork/auth");
const { eq } = await import("drizzle-orm");
const security = await import("./actions");

type Seed = Awaited<ReturnType<typeof resetDb>>;
let acme: Seed["acme"];
let globex: Seed["globex"];

const CERT = "MII" + "A".repeat(120);
const PROVIDER_ID = "5b3c0f2e-8f7a-4c1d-9e2b-1a2b3c4d5e6f";

const org = async () => (await system().select().from(s.organizations).where(eq(s.organizations.id, acme.org.id)))[0]!;
const providers = () => system().select().from(s.identityProviders).where(eq(s.identityProviders.organizationId, acme.org.id));
const domains = () => system().select().from(s.verifiedDomains).where(eq(s.verifiedDomains.organizationId, acme.org.id));
const smtp = async () => (await system().select().from(s.smtpSettings).where(eq(s.smtpSettings.organizationId, acme.org.id)))[0];

async function addProvider(values: Partial<typeof s.identityProviders.$inferInsert> = {}) {
  const [p] = await system()
    .insert(s.identityProviders)
    .values({ organizationId: acme.org.id, name: "Okta", issuer: "https://acme.okta.com", clientId: "c", enabled: false, ...values })
    .returning();
  return p!;
}
async function addDomainRow(values: Partial<typeof s.verifiedDomains.$inferInsert> = {}) {
  const [d] = await system().insert(s.verifiedDomains).values({ organizationId: acme.org.id, domain: "acme.test", token: "tok-123", ...values }).returning();
  return d!;
}

beforeAll(startDb, 120_000);

beforeEach(async () => {
  ({ acme, globex } = await resetDb());
  net.txt.clear();
  net.mails = [];
  net.origin = null;
  delete process.env.GUSTWORK_SMTP_URL;
});

describe("Admin → Security actions", { timeout: 30_000 }, () => {
  describe("OIDC providers", () => {
    it("refuses an admin adding one, records the refusal and adds nothing", async () => {
      await signInAs(acme.admin);
      await expectForbidden(await security.addOidcProvider(form({ name: "Okta", issuer: "https://acme.okta.com", clientId: "c" })), "manage_sign_in");
      expect(await providers()).toEqual([]);
      await notAudited("sso.provider_added");
    });

    it("adds one for the owner, switched off, and audits it", async () => {
      await signInAs(acme.owner);
      expect(await security.addOidcProvider(form({ name: "Okta", issuer: "https://acme.okta.com", clientId: "c" }))).toMatchObject({ ok: true });
      const [p] = await providers();
      expect(p).toMatchObject({ name: "Okta", issuer: "https://acme.okta.com", clientId: "c", enabled: false, clientSecretEnc: null });
      expect(await audited("sso.provider_added", acme.owner)).toMatchObject({ targetType: "identity_provider", targetId: p!.id, targetName: "Okta", data: { issuer: "https://acme.okta.com", clientId: "c" } });
    });

    it("refuses an admin enabling one", async () => {
      const p = await addProvider({ testedAt: new Date() });
      await signInAs(acme.admin);
      await expectForbidden(await security.setOidcProviderEnabled(p.id, true), "manage_sign_in");
      expect((await providers())[0]!.enabled).toBe(false);
    });

    it("won't enable one that hasn't passed a test sign-in", async () => {
      const p = await addProvider();
      await signInAs(acme.owner);
      expect(await security.setOidcProviderEnabled(p.id, true)).toMatchObject({ ok: false, error: expect.stringContaining("test sign-in") });
      expect((await providers())[0]!.enabled).toBe(false);
    });

    it("enables a tested one for the owner and audits it", async () => {
      const p = await addProvider({ testedAt: new Date() });
      await signInAs(acme.owner);
      expect(await security.setOidcProviderEnabled(p.id, true)).toMatchObject({ ok: true });
      expect((await providers())[0]!.enabled).toBe(true);
      expect(await audited("sso.provider_enabled", acme.owner)).toMatchObject({ targetId: p.id, targetName: "Okta" });
    });

    it("refuses an admin deleting one", async () => {
      const p = await addProvider();
      await signInAs(acme.admin);
      await expectForbidden(await security.deleteOidcProvider(p.id), "manage_sign_in");
      expect(await providers()).toHaveLength(1);
    });

    it("won't delete the last enabled provider while a domain requires SSO", async () => {
      const p = await addProvider({ enabled: true, testedAt: new Date() });
      await addDomainRow({ verifiedAt: new Date(), requireSso: true });
      await signInAs(acme.owner);
      expect(await security.deleteOidcProvider(p.id)).toMatchObject({ ok: false, error: expect.stringContaining("Require SSO") });
      expect(await providers()).toHaveLength(1);
      await notAudited("sso.provider_deleted");
    });

    it("deletes one for the owner and audits it", async () => {
      const p = await addProvider();
      await signInAs(acme.owner);
      expect(await security.deleteOidcProvider(p.id)).toMatchObject({ ok: true });
      expect(await providers()).toEqual([]);
      expect(await audited("sso.provider_deleted", acme.owner)).toMatchObject({ targetId: p.id, data: { issuer: "https://acme.okta.com" } });
    });

    it("doesn't reach another organization's provider", async () => {
      const [theirs] = await system().insert(s.identityProviders).values({ organizationId: globex.org.id, name: "Theirs", issuer: "https://globex.test", clientId: "c" }).returning();
      await signInAs(acme.owner);
      expect(await security.deleteOidcProvider(theirs!.id)).toMatchObject({ ok: false });
      expect(await system().select().from(s.identityProviders).where(eq(s.identityProviders.id, theirs!.id))).toHaveLength(1);
    });
  });

  describe("SAML providers", () => {
    const saml = () => form({ providerId: PROVIDER_ID, name: "Entra", entityId: "https://sts.acme.test/x", ssoUrl: "https://sso.acme.test/saml", cert: CERT });

    it("refuses an admin", async () => {
      await signInAs(acme.admin);
      await expectForbidden(await security.addSamlProvider(saml()), "manage_sign_in");
      expect(await providers()).toEqual([]);
    });

    it("adds one from typed-in values for the owner and audits it", async () => {
      await signInAs(acme.owner);
      expect(await security.addSamlProvider(saml())).toMatchObject({ ok: true });
      const [p] = await providers();
      expect(p).toMatchObject({ id: PROVIDER_ID, kind: "saml", issuer: "https://sts.acme.test/x", enabled: false, saml: { entryPoint: "https://sso.acme.test/saml", certs: [CERT] } });
      expect(await audited("sso.provider_added", acme.owner)).toMatchObject({ targetId: PROVIDER_ID, targetName: "Entra", data: { kind: "saml", entityId: "https://sts.acme.test/x", certificates: 1 } });
    });

    it("refuses an admin refreshing metadata", async () => {
      const p = await addProvider({ kind: "saml", saml: { entryPoint: "https://sso.acme.test", certs: [CERT], metadataUrl: "https://acme.test/md", emailAttribute: null, nameAttribute: null, allowIdpInitiated: false } });
      await signInAs(acme.admin);
      await expectForbidden(await security.refreshSamlMetadata(p.id), "manage_sign_in");
    });
  });

  describe("organization sign-in settings", () => {
    it("refuses an admin changing the session length", async () => {
      const before = (await org()).sessionDays;
      await signInAs(acme.admin);
      await expectForbidden(await security.setSessionLength(form({ days: "3" })), "manage_sign_in");
      expect((await org()).sessionDays).toBe(before);
      await notAudited("sign_in.settings_changed");
    });

    it("saves the session length and audits the change", async () => {
      const before = (await org()).sessionDays;
      await signInAs(acme.owner);
      expect(await security.setSessionLength(form({ days: "3" }))).toMatchObject({ ok: true });
      expect((await org()).sessionDays).toBe(3);
      expect(await audited("sign_in.settings_changed", acme.owner)).toMatchObject({
        targetType: "organization",
        targetId: acme.org.id,
        changes: [{ field: "Session length", before: `${before} days`, after: "3 days" }],
      });
    });

    it("records nothing when the value doesn't change", async () => {
      const before = (await org()).sessionDays;
      await signInAs(acme.owner);
      expect(await security.setSessionLength(form({ days: String(before) }))).toMatchObject({ ok: true });
      await notAudited("sign_in.settings_changed");
    });

    it("saves 'sign in again every', the Gustwork URL, the CLI cut-off and deprovisioned runs, one event each", async () => {
      await signInAs(acme.owner);
      expect(await security.setSessionMaxDays(form({ days: "10" }))).toMatchObject({ ok: true });
      expect(await security.setGustworkUrl(form({ baseUrl: "https://gustwork.acme.test" }))).toMatchObject({ ok: true });
      expect(await security.setLegacyTokensUntil(form({ date: "2027-01-31" }))).toMatchObject({ ok: true });
      expect(await security.setDeprovisionRuns(form({ runs: "cancel" }))).toMatchObject({ ok: true });
      expect(await org()).toMatchObject({ sessionMaxDays: 10, baseUrl: "https://gustwork.acme.test", legacyTokensUntil: new Date("2027-01-31T00:00:00Z"), deprovisionRuns: "cancel" });
      const rows = await auditRows("sign_in.settings_changed");
      expect(rows.map((r) => [r.actorId, r.changes.map((c) => c.field)])).toEqual([
        [acme.owner.id, ["Sign in again every"]],
        [acme.owner.id, ["Gustwork URL"]],
        [acme.owner.id, ["CLI sign-ins without an expiry stop working"]],
        [acme.owner.id, ["Runs of deprovisioned people"]],
      ]);
    });

    // Once the address is https, session cookies are Secure, and browsers drop those over http: saved
    // before https works, it locks everyone out, the owner's break-glass link included (gustwork#411).
    it("won't save an https address from a page opened over http", async () => {
      net.origin = "http://gustwork.acme.test:3000";
      await signInAs(acme.owner);
      expect(await security.setGustworkUrl(form({ baseUrl: "https://gustwork.acme.test/" }))).toMatchObject({
        ok: false,
        field: "baseUrl",
        error: expect.stringMatching(/^Open https:\/\/gustwork\.acme\.test in your browser and save the address there\..*locks everyone out/),
      });
      expect((await org()).baseUrl).toBeNull();
      await notAudited("sign_in.settings_changed");
    });

    it.each([
      ["an https address from that https address", "https://gustwork.acme.test", "https://gustwork.acme.test"],
      ["an http address over http", "http://gustwork.acme.test:3000", "http://10.0.0.5:3000"],
      ["an http address over https", "https://gustwork.acme.test", "http://gustwork.acme.test"],
      // Browsers keep Secure cookies on this machine's own names, and docs/install.md saves a tunnel's URL from there.
      ["a tunnel's https address from localhost", "http://localhost:3000", "https://words-words.trycloudflare.com"],
      ["a tunnel's https address from 127.0.0.1", "http://127.0.0.1:3000", "https://words-words.trycloudflare.com"],
    ])("saves %s", async (_what, origin, baseUrl) => {
      net.origin = origin;
      await signInAs(acme.owner);
      expect(await security.setGustworkUrl(form({ baseUrl }))).toMatchObject({ ok: true });
      expect((await org()).baseUrl).toBe(baseUrl);
    });

    it("refuses an admin on each of the other settings", async () => {
      await signInAs(acme.admin);
      await expectForbidden(await security.setSessionMaxDays(form({ days: "10" })));
      await expectForbidden(await security.setGustworkUrl(form({ baseUrl: "https://evil.test" })));
      await expectForbidden(await security.setLegacyTokensUntil(form({ date: "2027-01-31" })));
      await expectForbidden(await security.setDeprovisionRuns(form({ runs: "cancel" })));
      expect(await org()).toMatchObject({ baseUrl: null, legacyTokensUntil: null });
      expect((await org()).deprovisionRuns).not.toBe("cancel");
      expect(await auditRows("access.denied")).toHaveLength(4);
    });
  });

  describe("verified domains", () => {
    it("refuses an admin adding one", async () => {
      await signInAs(acme.admin);
      await expectForbidden(await security.addDomain(form({ domain: "acme.test" })), "manage_sign_in");
      expect(await domains()).toEqual([]);
    });

    it("adds one for the owner and audits it", async () => {
      await signInAs(acme.owner);
      expect(await security.addDomain(form({ domain: "acme.test" }))).toMatchObject({ ok: true });
      const [d] = await domains();
      expect(d).toMatchObject({ domain: "acme.test", verifiedAt: null, createdBy: acme.owner.id });
      expect(await audited("domain.added", acme.owner)).toMatchObject({ targetType: "domain", targetId: d!.id, targetName: "acme.test" });
    });

    it("verifies it once the TXT record is there, and audits that", async () => {
      const d = await addDomainRow();
      await signInAs(acme.owner);
      expect(await security.checkDomain(d.id)).toMatchObject({ ok: true, data: { verified: false } });
      expect((await domains())[0]!.verifiedAt).toBeNull();
      await notAudited("domain.verified");

      const record = verificationRecord(d.domain, d.token);
      net.txt.set(record.name, [[record.value]]);
      expect(await security.checkDomain(d.id)).toMatchObject({ ok: true, data: { verified: true } });
      expect((await domains())[0]!.verifiedAt).toBeInstanceOf(Date);
      expect(await audited("domain.verified", acme.owner)).toMatchObject({ targetId: d.id, data: { record: record.name } });
    });

    it("refuses an admin checking or removing one", async () => {
      const d = await addDomainRow();
      net.txt.set(verificationRecord(d.domain, d.token).name, [[verificationRecord(d.domain, d.token).value]]);
      await signInAs(acme.admin);
      await expectForbidden(await security.checkDomain(d.id), "manage_sign_in");
      await expectForbidden(await security.removeDomain(d.id), "manage_sign_in");
      expect((await domains())[0]!.verifiedAt).toBeNull();
    });

    it("removes one for the owner and audits it", async () => {
      const d = await addDomainRow();
      await signInAs(acme.owner);
      expect(await security.removeDomain(d.id)).toMatchObject({ ok: true });
      expect(await domains()).toEqual([]);
      expect(await audited("domain.removed", acme.owner)).toMatchObject({ targetId: d.id, data: { requiredSso: false } });
    });

    it("requires SSO for the owner, ending non-SSO sessions at the domain (but not the owner's), and audits it", async () => {
      await addProvider({ enabled: true, testedAt: new Date() });
      const d = await addDomainRow({ verifiedAt: new Date() });
      await signInAs(acme.member);
      await signInAs(acme.owner);
      expect(await security.setRequireSso(d.id, true)).toMatchObject({ ok: true });
      expect((await domains())[0]!.requireSso).toBe(true);
      const sessions = await system().select().from(s.authSessions);
      expect(sessions.map((x) => x.userId)).not.toContain(acme.member.id);
      expect(sessions.map((x) => x.userId)).toContain(acme.owner.id);
      expect(await audited("domain.sso_required", acme.owner)).toMatchObject({ targetId: d.id, data: { requireSso: true, sessionsEnded: 1 } });
    });

    it("refuses an admin requiring SSO", async () => {
      await addProvider({ enabled: true, testedAt: new Date() });
      const d = await addDomainRow({ verifiedAt: new Date() });
      await signInAs(acme.admin);
      await expectForbidden(await security.setRequireSso(d.id, true), "manage_sign_in");
      expect((await domains())[0]!.requireSso).toBe(false);
    });
  });

  describe("SCIM tokens", () => {
    it("refuses an admin creating one", async () => {
      const p = await addProvider();
      await signInAs(acme.admin);
      await expectForbidden(await security.createScimToken(form({ providerId: p.id })), "manage_sign_in");
      expect(await system().select().from(s.scimTokens)).toEqual([]);
    });

    it("creates one for the owner (only its hash is kept), revokes it, and audits both", async () => {
      const p = await addProvider();
      await signInAs(acme.owner);
      const r = await security.createScimToken(form({ providerId: p.id, name: "Okta provisioning" }));
      expect(r).toMatchObject({ ok: true, data: { token: expect.any(String) } });
      const token = (r as { data: { token: string } }).data.token;
      const [row] = await system().select().from(s.scimTokens);
      expect(row).toMatchObject({ providerId: p.id, name: "Okta provisioning", createdBy: acme.owner.id, revokedAt: null });
      expect(JSON.stringify(row)).not.toContain(token);
      const created = await audited("scim.token_created", acme.owner);
      expect(created).toMatchObject({ targetType: "identity_provider", targetId: p.id, data: { label: "Okta provisioning", providerId: p.id } });
      expect(JSON.stringify(created)).not.toContain(token);

      expect(await security.revokeScimToken(row!.id)).toMatchObject({ ok: true });
      expect((await system().select().from(s.scimTokens))[0]!.revokedAt).toBeInstanceOf(Date);
      expect(await audited("scim.token_revoked", acme.owner)).toMatchObject({ targetId: p.id, data: { label: "Okta provisioning" } });
    });

    it("refuses an admin revoking one", async () => {
      const p = await addProvider();
      const [t] = await system().insert(s.scimTokens).values({ organizationId: acme.org.id, providerId: p.id, name: "t", tokenHash: "h" }).returning();
      await signInAs(acme.admin);
      await expectForbidden(await security.revokeScimToken(t!.id), "manage_sign_in");
      expect((await system().select().from(s.scimTokens))[0]!.revokedAt).toBeNull();
    });
  });

  describe("email settings", () => {
    const smtpForm = () => form({ host: "smtp.acme.test", port: "587", security: "starttls", username: "", from: "Gustwork <gustwork@acme.test>" });

    it("refuses an admin saving them", async () => {
      await signInAs(acme.admin);
      await expectForbidden(await security.saveEmailSettings(smtpForm()), "manage_sign_in");
      expect(await smtp()).toBeUndefined();
      await notAudited("email.settings_added");
    });

    it("saves them for the owner, then changes them, auditing each", async () => {
      await signInAs(acme.owner);
      expect(await security.saveEmailSettings(smtpForm())).toMatchObject({ ok: true });
      expect(await smtp()).toMatchObject({ host: "smtp.acme.test", port: 587, security: "starttls", username: null, passwordEnc: null, fromAddress: "Gustwork <gustwork@acme.test>" });
      expect(await audited("email.settings_added", acme.owner)).toMatchObject({ targetType: "organization", targetId: acme.org.id });

      const changed = smtpForm();
      changed.set("port", "2525");
      expect(await security.saveEmailSettings(changed)).toMatchObject({ ok: true });
      expect((await smtp())!.port).toBe(2525);
      const row = await audited("email.settings_changed", acme.owner);
      expect(row.changes).toEqual([expect.objectContaining({ before: expect.stringContaining("587"), after: expect.stringContaining("2525") })]);
    });

    it("won't save them while the environment sets email", async () => {
      process.env.GUSTWORK_SMTP_URL = "smtp://mail.acme.test:25";
      await signInAs(acme.owner);
      expect(await security.saveEmailSettings(smtpForm())).toMatchObject({ ok: false, error: expect.stringContaining("GUSTWORK_SMTP_URL") });
      expect(await smtp()).toBeUndefined();
    });

    it("refuses an admin removing them or sending a test email", async () => {
      await system().insert(s.smtpSettings).values({ organizationId: acme.org.id, host: "smtp.acme.test", port: 587, security: "starttls", fromAddress: "gustwork@acme.test" });
      await signInAs(acme.admin);
      await expectForbidden(await security.removeEmailSettings(), "manage_sign_in");
      await expectForbidden(await security.sendTestEmail(), "manage_sign_in");
      expect(await smtp()).toBeDefined();
      expect(net.mails).toEqual([]);
    });

    it("sends a test email to the owner, marks the settings tested, and audits it", async () => {
      await system().insert(s.smtpSettings).values({ organizationId: acme.org.id, host: "smtp.acme.test", port: 587, security: "starttls", fromAddress: "gustwork@acme.test" });
      await signInAs(acme.owner);
      expect(await security.sendTestEmail()).toMatchObject({ ok: true, data: { to: acme.owner.email } });
      expect(net.mails.map((m) => m.to)).toEqual([acme.owner.email]);
      expect((await smtp())!.testedAt).toBeInstanceOf(Date);
      expect(await audited("email.test_sent", acme.owner)).toMatchObject({ targetId: acme.org.id, data: { to: acme.owner.email } });
    });

    it("removes them for the owner and audits it", async () => {
      await system().insert(s.smtpSettings).values({ organizationId: acme.org.id, host: "smtp.acme.test", port: 587, security: "starttls", fromAddress: "gustwork@acme.test" });
      await signInAs(acme.owner);
      expect(await security.removeEmailSettings()).toMatchObject({ ok: true });
      expect(await smtp()).toBeUndefined();
      expect(await audited("email.settings_removed", acme.owner)).toMatchObject({ targetType: "organization", targetId: acme.org.id });
    });
  });

  it("turns away someone signed in to another organization", async () => {
    await signInAs(globex.owner);
    await expect(security.addDomain(form({ domain: "acme.test" }))).rejects.toThrow(/NEXT_REDIRECT \/sign-in/);
    expect(await domains()).toEqual([]);
    harness.token = undefined;
  });
});
