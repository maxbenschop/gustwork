import { inflateRawSync } from "node:zlib";
import { organizations, identityProviders } from "@gustwork/db";
import { beforeAll, describe, expect, it } from "vitest";
import { beginSaml, claimsFromProfile, finishSaml, normalizeCert, parseIdpMetadata, recordAssertion, SamlError, samlSp, samlTestProblem, spMetadata, type SamlSettings } from "../src/saml";
import { testDb } from "./db";
import { idpMetadata, samlResponse, signingKey, type SigningKey } from "./fake-saml-idp";

const IDP = "http://www.okta.com/exk1fake";
const SSO = "https://acme.okta.com/app/gustwork/sso/saml";
const sp = samlSp("https://gustwork.acme.internal", "11111111-1111-1111-1111-111111111111");

let idp: SigningKey;
let other: SigningKey;
let settings: SamlSettings;

beforeAll(() => {
  idp = signingKey();
  other = signingKey();
  settings = { providerId: "11111111-1111-1111-1111-111111111111", name: "Okta", idpEntityId: IDP, entryPoint: SSO, certs: [idp.certBody], allowIdpInitiated: false };
});

const respond = (over: Partial<Parameters<typeof samlResponse>[0]> = {}) =>
  samlResponse({ idpEntityId: IDP, audience: sp.entityId, acsUrl: sp.acsUrl, nameId: "ana@acme.com", signWith: idp, attributes: { firstName: "Ana", lastName: "Lima", groups: ["eng-payments", "gustwork-admins"] }, ...over });

async function start() {
  const { url, pending } = await beginSaml(settings, sp, { returnTo: "/runs", test: false });
  return { url: new URL(url), pending };
}

const rejects = async (p: Promise<unknown>, kind: SamlError["kind"], text: RegExp) => {
  const err = await p.then(() => null, (e: unknown) => e);
  expect(err).toBeInstanceOf(SamlError);
  expect((err as SamlError).kind).toBe(kind);
  expect((err as SamlError).message).toMatch(text);
};

describe("SP-initiated sign-in", () => {
  it("sends the browser to the IdP with an AuthnRequest for our ACS URL, and remembers its id", async () => {
    const { url, pending } = await start();
    expect(url.origin + url.pathname).toBe(SSO);
    const request = inflateRawSync(Buffer.from(url.searchParams.get("SAMLRequest")!, "base64")).toString();
    expect(request).toContain(`ID="${pending.requestId}"`);
    expect(request).toContain(`AssertionConsumerServiceURL="${sp.acsUrl}"`);
    expect(request).toContain(`<saml:Issuer xmlns:saml="urn:oasis:names:tc:SAML:2.0:assertion">${sp.entityId}</saml:Issuer>`);
    expect(request).not.toContain("RequestedAuthnContext");
    expect(pending).toMatchObject({ providerId: settings.providerId, returnTo: "/runs", test: false });
  });

  it("accepts a signed response to our request and reads who it is about", async () => {
    const { pending } = await start();
    const r = await finishSaml(settings, sp, { SAMLResponse: respond({ inResponseTo: pending.requestId }) }, pending);
    expect(r.idpInitiated).toBe(false);
    expect(r.claims).toMatchObject({ subject: "ana@acme.com", email: "ana@acme.com", emailVerified: true, name: "Ana Lima" });
    expect(r.claims.raw?.groups).toEqual(["eng-payments", "gustwork-admins"]);
    expect(r.assertionId).toMatch(/^_a/);
    expect(r.expiresAt.getTime()).toBeGreaterThan(Date.now());
  });

  it("refuses a response to a different request (another browser, or a stale tab)", async () => {
    const { pending } = await start();
    await rejects(finishSaml(settings, sp, { SAMLResponse: respond({ inResponseTo: "_someone-else" }) }, pending), "state", /didn't match/);
    await rejects(finishSaml(settings, sp, { SAMLResponse: respond({ inResponseTo: pending.requestId }) }, null), "state", /didn't match/);
  });

  it("refuses someone else's response with the outer InResponseTo taken out, which isn't signed (gustwork#413)", async () => {
    /** Changes the unsigned <samlp:Response> element only; the signed assertion inside still names the request it answers. */
    const strip = (b64: string) => {
      const xml = Buffer.from(b64, "base64").toString("utf8");
      const end = xml.indexOf(">");
      const outer = xml.slice(0, end).replace(/ InResponseTo="[^"]*"/, "");
      expect(outer).not.toBe(xml.slice(0, end));
      return Buffer.from(outer + xml.slice(end)).toString("base64");
    };
    const mallory = await start();
    const theirs = strip(respond({ nameId: "mallory@acme.com", inResponseTo: mallory.pending.requestId }));
    const ana = await start();
    for (const allowIdpInitiated of [false, true]) {
      const s = { ...settings, allowIdpInitiated };
      // In a browser that started a sign-in of its own, and in one that started none.
      await rejects(finishSaml(s, sp, { SAMLResponse: theirs }, ana.pending), "state", /didn't match/);
      await rejects(finishSaml(s, sp, { SAMLResponse: theirs }, null), "state", /didn't match/);
      // In the browser that asked for it, it still works.
      expect((await finishSaml(s, sp, { SAMLResponse: theirs }, mallory.pending)).claims.email).toBe("mallory@acme.com");
    }
  });

  it("requires the assertion itself to be signed, by the IdP's certificate", async () => {
    const { pending } = await start();
    await rejects(finishSaml(settings, sp, { SAMLResponse: respond({ inResponseTo: pending.requestId, signWith: null }) }, pending), "config", /signed/);
    await rejects(finishSaml(settings, sp, { SAMLResponse: respond({ inResponseTo: pending.requestId, signWith: other }) }, pending), "config", /signed/);
  });

  it("accepts the old and the new certificate while the IdP rotates", async () => {
    const { pending } = await start();
    const r = await finishSaml({ ...settings, certs: [other.certBody, idp.certBody] }, sp, { SAMLResponse: respond({ inResponseTo: pending.requestId }) }, pending);
    expect(r.claims.email).toBe("ana@acme.com");
  });

  it("refuses an assertion from another issuer, for another audience, or out of date", async () => {
    const { pending } = await start();
    await rejects(finishSaml(settings, sp, { SAMLResponse: respond({ inResponseTo: pending.requestId, idpEntityId: "https://evil.example" }) }, pending), "config", /issuer/);
    await rejects(finishSaml(settings, sp, { SAMLResponse: respond({ inResponseTo: pending.requestId, audience: "https://other-app.example" }) }, pending), "config", /different application/);
    await rejects(finishSaml(settings, sp, { SAMLResponse: respond({ inResponseTo: pending.requestId, offsetMs: -60 * 60_000 }) }, pending), "clock", /expired/);
  });

  it("says so when the IdP refused the person", async () => {
    const { pending } = await start();
    await rejects(finishSaml(settings, sp, { SAMLResponse: respond({ inResponseTo: pending.requestId, status: "urn:oasis:names:tc:SAML:2.0:status:Responder" }) }, pending), "provider", /didn't sign you in/);
  });
});

describe("IdP-initiated sign-in", () => {
  it("is refused unless the provider allows it", async () => {
    await rejects(finishSaml(settings, sp, { SAMLResponse: respond() }, null), "state", /turned off/);
    const r = await finishSaml({ ...settings, allowIdpInitiated: true }, sp, { SAMLResponse: respond() }, null);
    expect(r.idpInitiated).toBe(true);
  });

  it("signs in once per assertion: a replayed response is caught", async () => {
    const db = await testDb();
    await db.reset();
    const [org] = await db.insert(organizations).values({ name: "Acme" }).returning();
    const [p] = await db.insert(identityProviders).values({ organizationId: org!.id, kind: "saml", name: "Okta", issuer: IDP, clientId: "" }).returning();
    const r = await finishSaml({ ...settings, allowIdpInitiated: true }, sp, { SAMLResponse: respond({ assertionId: "_replayed" }) }, null);
    expect(await recordAssertion(db, p!.id, r.assertionId, r.expiresAt)).toBe(true);
    expect(await recordAssertion(db, p!.id, r.assertionId, r.expiresAt)).toBe(false);
  }, 60_000);
});

describe("attributes", () => {
  it("reads Entra ID's claim URIs, and its group overage marker", () => {
    const c = claimsFromProfile({}, {
      nameID: "x1",
      attributes: {
        "http://schemas.xmlsoap.org/ws/2005/05/identity/claims/emailaddress": "sam@acme.com",
        "http://schemas.microsoft.com/identity/claims/displayname": "Sam Lee",
        "http://schemas.microsoft.com/claims/groups.link": "https://graph.windows.net/...",
      },
    });
    expect(c).toMatchObject({ subject: "x1", email: "sam@acme.com", name: "Sam Lee" });
    expect(c.raw?.hasgroups).toBe(true);
  });

  it("uses the configured attribute names when set, and never a NameID that isn't an email as the email", () => {
    expect(claimsFromProfile({ emailAttribute: "workEmail", nameAttribute: "fullName" }, { nameID: "00u1", attributes: { workEmail: "ana@acme.com", fullName: "Ana L", email: "other@acme.com" } })).toMatchObject({ email: "ana@acme.com", name: "Ana L" });
    expect(claimsFromProfile({}, { nameID: "00u1", attributes: {} })).toMatchObject({ email: null, emailVerified: false });
  });

  it("a test sign-in fails on a transient NameID or a missing email", () => {
    const claims = claimsFromProfile({}, { nameID: "ana@acme.com" });
    expect(samlTestProblem("Okta", { claims, nameIdFormat: "urn:oasis:names:tc:SAML:2.0:nameid-format:transient" })).toMatch(/transient/);
    expect(samlTestProblem("Okta", { claims: claimsFromProfile({}, { nameID: "00u1" }), nameIdFormat: null })).toMatch(/no email/);
    expect(samlTestProblem("Okta", { claims, nameIdFormat: null })).toBeNull();
  });
});

describe("metadata", () => {
  it("reads the entity ID, the HTTP-Redirect sign-in URL and the signing certificate", () => {
    expect(parseIdpMetadata(idpMetadata(IDP, SSO, idp.certBody))).toEqual({ entityId: IDP, entryPoint: SSO, certs: [idp.certBody] });
  });

  it("refuses DOCTYPEs, SP metadata and metadata without a redirect binding", () => {
    expect(() => parseIdpMetadata(`<!DOCTYPE x [<!ENTITY a "b">]>${idpMetadata(IDP, SSO, idp.certBody)}`)).toThrow(/DOCTYPE/);
    expect(() => parseIdpMetadata(spMetadata(sp))).toThrow(/IDPSSODescriptor/);
    expect(() => parseIdpMetadata(idpMetadata(IDP, SSO, idp.certBody).replace(/HTTP-Redirect/, "HTTP-Artifact"))).toThrow(/HTTP-Redirect/);
  });

  it("publishes Gustwork's entity ID and ACS URL", () => {
    const xml = spMetadata(sp);
    expect(xml).toContain(`entityID="${sp.entityId}"`);
    expect(xml).toContain(`Location="${sp.acsUrl}"`);
  });

  it("takes certificates as PEM or bare base64", () => {
    expect(normalizeCert(idp.cert)).toBe(idp.certBody);
    expect(normalizeCert(idp.certBody)).toBe(idp.certBody);
    expect(normalizeCert("not a cert")).toBeNull();
  });
});
