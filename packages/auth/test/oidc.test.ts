import { identities, identityProviders, organizations, users } from "@gustwork/db";
import { eq } from "drizzle-orm";
import { afterAll, beforeEach, describe, expect, it } from "vitest";
import { beginOidc, clearOidcCache, emailVerified, finishOidc, matchIdentity, OidcError, testSignInProblem, type OidcSettings } from "../src/oidc";
import { testDb } from "./db";
import { fakeIdp, type Flavor } from "./fake-idp";

const db = await testDb();
const REDIRECT = "https://gustwork.acme.internal/auth/oidc/callback";
const client = { clientId: "gustwork", clientSecret: "s3cret" };

for (const flavor of ["google", "keycloak"] as Flavor[]) {
  describe(`OIDC sign-in with ${flavor === "google" ? "Google" : "Keycloak"}`, async () => {
    const idp = await fakeIdp(flavor, client);
    const name = flavor === "google" ? "Google" : "Keycloak";
    const settings: OidcSettings & { name: string } = { issuer: idp.issuer, clientId: client.clientId, clientSecret: client.clientSecret, name };
    let providerId: string;
    let ana: string;

    afterAll(() => idp.close());
    beforeEach(async () => {
      clearOidcCache();
      idp.skewClock(0);
      await db.reset();
      const [org] = await db.insert(organizations).values({ name: "Acme", setupCompletedAt: new Date() }).returning();
      providerId = (await db.insert(identityProviders).values({ organizationId: org!.id, name, issuer: idp.issuer, clientId: client.clientId, enabled: true }).returning())[0]!.id;
      ana = (await db.insert(users).values({ organizationId: org!.id, name: "Ana", email: "ana@acme.com", role: "member" }).returning())[0]!.id;
    });

    const signIn = async (user: Parameters<typeof idp.approve>[1], s = settings) => {
      const { url, pending } = await beginOidc(s, REDIRECT, { providerId, returnTo: "/runs", test: false });
      return finishOidc(s, idp.approve(url, user), pending);
    };

    it("signs in an existing member, linking by verified email, then by subject ID", async () => {
      const claims = await signIn({ sub: "idp-123", email: "Ana@acme.com", email_verified: true, name: "Ana Ruiz", groups: ["eng-payments"] });
      expect(claims).toMatchObject({ subject: "idp-123", email: "Ana@acme.com", emailVerified: true, name: "Ana Ruiz" });
      // Group mappings read the groups claim from the verified token (docs/sign-in.md).
      expect(claims.raw?.groups).toEqual(["eng-payments"]);
      expect(await matchIdentity(db, providerId, claims)).toEqual({ ok: true, userId: ana, linked: true });

      // Later the email changes at the provider; the subject ID still finds Ana.
      const again = await signIn({ sub: "idp-123", email: "ana.ruiz@acme.com", email_verified: true });
      expect(await matchIdentity(db, providerId, again)).toEqual({ ok: true, userId: ana, linked: false });
      expect(await db.select({ subject: identities.subject }).from(identities)).toEqual([{ subject: "idp-123" }]);
    });

    it("uses PKCE, state and nonce", async () => {
      const { url } = await beginOidc(settings, REDIRECT, { providerId, returnTo: "/", test: false });
      const params = new URL(url).searchParams;
      expect(params.get("code_challenge_method")).toBe("S256");
      expect(params.get("state")).toBeTruthy();
      expect(params.get("nonce")).toBeTruthy();
      expect(params.get("scope")).toBe("openid email profile");
      expect(params.get("redirect_uri")).toBe(REDIRECT);
    });

    it("refuses a removed person, even with a known subject ID", async () => {
      const claims = await signIn({ sub: "idp-5", email: "ana@acme.com", email_verified: true });
      expect((await matchIdentity(db, providerId, claims)).ok).toBe(true);
      await db.update(users).set({ status: "removed" }).where(eq(users.id, ana));
      expect(await matchIdentity(db, providerId, claims)).toEqual({ ok: false, error: "not_member" });
    });

    it("never links by an unverified email", async () => {
      const claims = await signIn({ sub: "idp-9", email: "ana@acme.com", email_verified: false });
      expect(await matchIdentity(db, providerId, claims)).toEqual({ ok: false, error: "email_unverified" });
    });

    it("refuses people who aren't in the organization", async () => {
      const claims = await signIn({ sub: "idp-7", email: "zoe@acme.com", email_verified: true });
      expect(await matchIdentity(db, providerId, claims)).toEqual({ ok: false, error: "not_member" });
    });

    it("rejects a callback whose state doesn't match", async () => {
      const first = await beginOidc(settings, REDIRECT, { providerId, returnTo: "/", test: false });
      const second = await beginOidc(settings, REDIRECT, { providerId, returnTo: "/", test: false });
      const back = idp.approve(first.url, { sub: "x" });
      await expect(finishOidc(settings, back, second.pending)).rejects.toMatchObject({ kind: "state" });
    });

    it("explains a refusal from the provider", async () => {
      const { url, pending } = await beginOidc(settings, REDIRECT, { providerId, returnTo: "/", test: false });
      const err = await finishOidc(settings, idp.deny(url, "User is not assigned to the application"), pending).catch((e) => e);
      expect(err).toBeInstanceOf(OidcError);
      expect(err.message).toBe(`${name} didn't sign you in: User is not assigned to the application. If Gustwork isn't assigned to you in ${name}, ask your IT admin.`);
    });

    it("reports a wrong client secret as a setup problem", async () => {
      const err = await signIn({ sub: "x" }, { ...settings, clientSecret: "wrong" }).catch((e) => e);
      expect(err).toMatchObject({ kind: "config" });
      expect(err.message).toContain("Check the client ID and secret");
    });

    it("reports clock skew on its own", async () => {
      idp.skewClock(-3600);
      await expect(signIn({ sub: "x" })).rejects.toMatchObject({ kind: "clock" });
    });
  });
}

describe("OIDC sign-in with Microsoft Entra ID", async () => {
  // Entra never sends email_verified; with the optional claims turned on it sends email and xms_edov.
  const idp = await fakeIdp("entra", client);
  const settings: OidcSettings & { name: string } = { issuer: idp.issuer, clientId: client.clientId, clientSecret: client.clientSecret, name: "Entra" };
  let providerId: string;
  let ana: string;
  afterAll(() => idp.close());
  beforeEach(async () => {
    clearOidcCache();
    await db.reset();
    const [org] = await db.insert(organizations).values({ name: "Acme", setupCompletedAt: new Date() }).returning();
    providerId = (await db.insert(identityProviders).values({ organizationId: org!.id, name: "Entra", issuer: idp.issuer, clientId: client.clientId, enabled: true }).returning())[0]!.id;
    ana = (await db.insert(users).values({ organizationId: org!.id, name: "Ana", email: "ana@acme.com", role: "member" }).returning())[0]!.id;
  });
  const signIn = async (user: Parameters<typeof idp.approve>[1]) => {
    const { url, pending } = await beginOidc(settings, REDIRECT, { providerId, returnTo: "/", test: false });
    return finishOidc(settings, idp.approve(url, user), pending);
  };

  it("links an existing member when the xms_edov claim says the email domain is verified", async () => {
    const claims = await signIn({ sub: "entra-1", email: "ana@acme.com", xms_edov: true });
    expect(claims.emailVerified).toBe(true);
    expect(testSignInProblem(settings, claims)).toBeNull();
    expect(await matchIdentity(db, providerId, claims)).toEqual({ ok: true, userId: ana, linked: true });
  });

  it("fails the owner's test sign-in, with the fix, when the optional claims are off", async () => {
    const noEdov = await signIn({ sub: "entra-2", email: "ana@acme.com" });
    expect(noEdov.emailVerified).toBe(false);
    expect(testSignInProblem({ name: "Entra", issuer: "https://login.microsoftonline.com/acme-tenant/v2.0" }, noEdov)).toContain("add the optional ID token claims email and xms_edov");
    const noEmail = await signIn({ sub: "entra-3" });
    expect(testSignInProblem(settings, noEmail)).toContain("sent no email address");
    expect(await matchIdentity(db, providerId, noEdov)).toEqual({ ok: false, error: "email_unverified" });
  });
});

describe("verified email", () => {
  it("accepts email_verified (Google, Okta, Keycloak) and xms_edov (Entra), as booleans or strings", () => {
    for (const yes of [{ email_verified: true }, { email_verified: "true" }, { xms_edov: true }, { xms_edov: "true" }, { xms_edov: 1 }]) expect(emailVerified(yes)).toBe(true);
    for (const no of [{}, { email_verified: false }, { email_verified: "false" }, { xms_edov: false }, { xms_edov: 0 }]) expect(emailVerified(no)).toBe(false);
  });

  it("makes a test sign-in fail for any provider that doesn't vouch for the email", async () => {
    const google = { name: "Google", issuer: "https://accounts.google.com" };
    expect(testSignInProblem(google, { subject: "s", email: "a@acme.com", emailVerified: true, name: null })).toBeNull();
    const msg = testSignInProblem(google, { subject: "s", email: "a@acme.com", emailVerified: false, name: null });
    expect(msg).toContain("without saying it is verified");
    expect(msg).not.toContain("Entra");
  });
});

describe("OIDC settings", () => {
  it("explain an issuer that can't be reached", async () => {
    clearOidcCache();
    await expect(beginOidc({ issuer: "http://127.0.0.1:1/realms/none", clientId: "x" }, REDIRECT, { providerId: "p", returnTo: "/", test: false })).rejects.toMatchObject({ kind: "config" });
  });
});
