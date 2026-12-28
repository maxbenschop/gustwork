import { SAML, ValidateInResponseTo, type CacheItem, type CacheProvider, type Profile } from "@node-saml/node-saml";
import { DOMParser } from "@xmldom/xmldom";
import { samlAssertions } from "@gustwork/db";
import { lt } from "drizzle-orm";
import type { AuthDb } from "./db";
import type { OidcClaims } from "./oidc";

/**
 * SAML 2.0 sign-in (Okta, Entra ID, Google Workspace, OneLogin, JumpCloud...), SP-initiated and
 * IdP-initiated. Assertions must be signed by one of the IdP's certificates, name the IdP's entity ID
 * as issuer and Gustwork's as audience, and be in date. An SP-initiated response must answer the
 * request this browser started (its id travels in an encrypted cookie); an IdP-initiated one is only
 * accepted when the provider allows it, and each assertion signs in once (`recordAssertion`).
 */

export interface SamlSettings {
  providerId: string;
  name: string;
  /** The IdP's entity ID: the issuer its assertions must carry. */
  idpEntityId: string;
  /** The IdP's single sign-on URL. */
  entryPoint: string;
  certs: string[];
  allowIdpInitiated: boolean;
  emailAttribute?: string | null;
  nameAttribute?: string | null;
}

/** Gustwork's side of the connection, as the IdP knows it. */
export interface SamlSp {
  entityId: string;
  acsUrl: string;
}

export const samlSp = (base: string, providerId: string): SamlSp => ({
  entityId: `${base}/auth/saml/${providerId}/metadata`,
  acsUrl: `${base}/auth/saml/${providerId}/acs`,
});

/** What the browser carries while it is at the IdP (in an encrypted cookie). */
export interface SamlPending {
  providerId: string;
  requestId: string;
  returnTo: string;
  test: boolean;
  /**
   * For a test: the owner who started it. The IdP returns with a cross-site POST, which doesn't
   * carry the (SameSite=Lax) session cookie, so the ACS checks this person instead.
   */
  testerId?: string;
}

export interface SamlResult {
  claims: OidcClaims;
  assertionId: string;
  /** When the assertion stops being valid; it is remembered until then so it can't be used twice. */
  expiresAt: Date;
  /** No request of ours started this sign-in. */
  idpInitiated: boolean;
  nameIdFormat: string | null;
}

export class SamlError extends Error {
  constructor(
    readonly kind: "provider" | "config" | "state" | "clock",
    message: string,
  ) {
    super(message);
  }
}

const SKEW_MS = 60_000;
/** An assertion older than this is refused, whatever its NotOnOrAfter says. */
const MAX_ASSERTION_AGE_MS = 10 * 60_000;

/** One request id: the only one a response may answer. node-saml asks its cache; this cache knows one id. */
class OneRequest implements CacheProvider {
  saved: string | null = null;
  constructor(private readonly expected: string | null) {}
  async saveAsync(key: string, value: string): Promise<CacheItem | null> {
    this.saved = key;
    return { value, createdAt: Date.now() };
  }
  /** node-saml reads the value as the request's time; the cookie that carries the id lives ten minutes. */
  async getAsync(key: string): Promise<string | null> {
    return this.expected !== null && key === this.expected ? new Date().toISOString() : null;
  }
  async removeAsync(key: string | null): Promise<string | null> {
    return key;
  }
}

function client(s: SamlSettings, sp: SamlSp, cache: CacheProvider) {
  if (!s.certs.length) throw new SamlError("config", `${s.name} has no signing certificate. Add the IdP's certificate or its metadata.`);
  return new SAML({
    entryPoint: s.entryPoint,
    issuer: sp.entityId,
    callbackUrl: sp.acsUrl,
    audience: sp.entityId,
    idpIssuer: s.idpEntityId,
    idpCert: s.certs,
    wantAssertionsSigned: true,
    wantAuthnResponseSigned: false,
    acceptedClockSkewMs: SKEW_MS,
    maxAssertionAgeMs: MAX_ASSERTION_AGE_MS,
    // Let the IdP choose the NameID format and how the person authenticates: Entra ID refuses a
    // request that asks for password authentication from someone who signs in passwordless.
    identifierFormat: null,
    disableRequestedAuthnContext: true,
    validateInResponseTo: ValidateInResponseTo.ifPresent,
    cacheProvider: cache,
    signatureAlgorithm: "sha256",
  });
}

/** The URL to send the browser to (HTTP-Redirect binding), and what to remember until it comes back. */
export async function beginSaml(s: SamlSettings, sp: SamlSp, pending: Pick<SamlPending, "returnTo" | "test" | "testerId">): Promise<{ url: string; pending: SamlPending }> {
  const cache = new OneRequest(null);
  let url: string;
  try {
    url = await client(s, sp, cache).getAuthorizeUrlAsync("", undefined, {});
  } catch (e) {
    if (e instanceof SamlError) throw e;
    throw new SamlError("config", `Couldn't start signing in with ${s.name}: ${e instanceof Error ? e.message : String(e)}.`);
  }
  if (!cache.saved) throw new SamlError("config", "Couldn't start signing in: no request id.");
  return { url, pending: { providerId: s.providerId, requestId: cache.saved, ...pending } };
}

const first = (v: unknown): string | null => {
  if (typeof v === "string") return v.trim() || null;
  if (Array.isArray(v)) return first(v[0]);
  if (v && typeof v === "object" && "_" in v) return first((v as { _: unknown })._);
  return null;
};

const EMAIL_ATTRIBUTES = [
  "email",
  "mail",
  "Email",
  "emailAddress",
  "user.email",
  "http://schemas.xmlsoap.org/ws/2005/05/identity/claims/emailaddress",
  "urn:oid:0.9.2342.19200300.100.1.3",
];
const NAME_ATTRIBUTES = ["name", "displayName", "http://schemas.microsoft.com/identity/claims/displayname", "urn:oid:2.16.840.1.113730.3.1.241"];
const GIVEN = ["firstName", "givenName", "first_name", "http://schemas.xmlsoap.org/ws/2005/05/identity/claims/givenname", "urn:oid:2.5.4.42"];
const FAMILY = ["lastName", "surname", "sn", "last_name", "http://schemas.xmlsoap.org/ws/2005/05/identity/claims/surname", "urn:oid:2.5.4.4"];
/** Entra ID sends this instead of the groups when someone is in too many ("overage"). */
const ENTRA_GROUPS_LINK = "http://schemas.microsoft.com/claims/groups.link";

const looksLikeEmail = (v: string | null) => (v && /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(v) ? v : null);

/** Who the assertion is about, read from its attributes (pure; exported for tests). */
export function claimsFromProfile(s: Pick<SamlSettings, "emailAttribute" | "nameAttribute">, profile: { nameID?: string; nameIDFormat?: string; attributes?: Record<string, unknown> }): OidcClaims {
  const attrs: Record<string, unknown> = { ...(profile.attributes ?? {}) };
  const pick = (names: readonly string[]) => {
    for (const n of names) {
      const v = first(attrs[n]);
      if (v) return v;
    }
    return null;
  };
  const email = looksLikeEmail(s.emailAttribute ? first(attrs[s.emailAttribute]) : pick(EMAIL_ATTRIBUTES)) ?? looksLikeEmail(profile.nameID ?? null);
  const given = pick(GIVEN);
  const family = pick(FAMILY);
  const name = (s.nameAttribute ? first(attrs[s.nameAttribute]) : pick(NAME_ATTRIBUTES)) ?? ([given, family].filter(Boolean).join(" ") || null);
  // Group mappings read groups from `raw` like an ID token's claims (groupsFromClaims in @gustwork/core).
  if (attrs[ENTRA_GROUPS_LINK] !== undefined) attrs.hasgroups = true;
  return {
    subject: profile.nameID ?? "",
    email,
    // The IdP signed this assertion and the owner chose to trust it; enterprise IdPs only assert
    // addresses their admins manage (docs/sign-in.md, "SAML").
    emailVerified: Boolean(email),
    name,
    raw: attrs,
  };
}

const TRANSIENT = "urn:oasis:names:tc:SAML:2.0:nameid-format:transient";

/** Why a test sign-in can't be trusted to work for members, or null when it can. */
export function samlTestProblem(name: string, r: Pick<SamlResult, "claims" | "nameIdFormat">): string | null {
  if (r.nameIdFormat === TRANSIENT) return `${name} sent a transient NameID, which changes at every sign-in. Set the NameID format to persistent or email address.`;
  if (!r.claims.email) return `${name} signed you in but sent no email address. Send the email as the NameID or as an "email" attribute.`;
  return null;
}

/**
 * Checks the IdP's response (the form it posted to the ACS URL). `pending` is the request this
 * browser started, or null when there is none (an IdP-initiated sign-in, or the cookie is gone).
 */
export async function finishSaml(s: SamlSettings, sp: SamlSp, form: { SAMLResponse?: string | null }, pending: SamlPending | null, now = new Date()): Promise<SamlResult> {
  if (!form.SAMLResponse) throw new SamlError("provider", `${s.name} sent no SAML response.`);
  const ours = pending && pending.providerId === s.providerId ? pending : null;
  let profile: Profile | null;
  try {
    ({ profile } = await client(s, sp, new OneRequest(ours?.requestId ?? null)).validatePostResponseAsync({ SAMLResponse: form.SAMLResponse }));
  } catch (e) {
    throw describe(s.name, e);
  }
  if (!profile) throw new SamlError("provider", `${s.name} sent a sign-out, not a sign-in.`);
  // node-saml checks `idpIssuer` only on logout messages: the signed assertion's issuer is checked here.
  if (profile.issuer !== s.idpEntityId) throw new SamlError("config", `${s.name}'s response names a different issuer (${String(profile.issuer).slice(0, 200)}) than the IdP entity ID Gustwork has (${s.idpEntityId}).`);
  const idpInitiated = !profile.inResponseTo;
  // `profile.inResponseTo` is what the IdP signed. node-saml compares it with our request only when the
  // response's own InResponseTo is there too, and that one isn't signed: whoever passes the response on
  // can leave it out. Without this, someone could have another person's browser accept a sign-in they
  // started themselves, and that person would work in their account (gustwork#413).
  if (profile.inResponseTo && profile.inResponseTo !== ours?.requestId) throw notOurs(s.name);
  // An SP-initiated response was checked against our request above. Without one, it must be allowed,
  // and it must not be a test (a test always starts here).
  if (idpInitiated && !s.allowIdpInitiated) {
    throw new SamlError("state", ours ? `The sign-in from ${s.name} didn't answer the one Gustwork started. Try again from the sign-in page.` : `Sign-in started from ${s.name} is turned off. Start from the Gustwork sign-in page.`);
  }
  if (!profile.nameID) throw new SamlError("provider", `${s.name} didn't say who you are (the assertion has no NameID).`);
  const assertion = (profile.getAssertion?.() ?? {}) as { Assertion?: { $?: { ID?: string }; Conditions?: { $?: { NotOnOrAfter?: string } }[] } };
  const assertionId = assertion.Assertion?.$?.ID;
  if (!assertionId) throw new SamlError("provider", `${s.name} sent an assertion without an ID.`);
  const notAfter = Date.parse(assertion.Assertion?.Conditions?.[0]?.$?.NotOnOrAfter ?? "");
  const expiresAt = new Date(Math.min(Number.isFinite(notAfter) ? notAfter + SKEW_MS : Infinity, now.getTime() + MAX_ASSERTION_AGE_MS + SKEW_MS));
  return {
    claims: claimsFromProfile(s, profile as { nameID: string; nameIDFormat?: string; attributes?: Record<string, unknown> }),
    assertionId,
    expiresAt,
    idpInitiated,
    nameIdFormat: profile.nameIDFormat ?? null,
  };
}

/** The response answers another request than the one this browser started, or the browser no longer has one. */
const notOurs = (name: string) => new SamlError("state", `The sign-in from ${name} didn't match the one Gustwork started, or took too long. Try again from the sign-in page.`);

function describe(name: string, e: unknown): SamlError {
  const m = e instanceof Error ? e.message : String(e);
  if (/InResponseTo/i.test(m)) return notOurs(name);
  if (/NotBefore|NotOnOrAfter|expired|not yet valid|too old|maxAssertionAge|valid subject confirmation/i.test(m)) return new SamlError("clock", `The sign-in from ${name} looks expired or not yet valid. Check that this server's clock is right, then try again.`);
  if (/signature/i.test(m)) return new SamlError("config", `${name}'s response isn't signed with the certificate Gustwork has. Assertions must be signed; check the certificate (or refresh the metadata) under Admin, Security.`);
  if (/issuer/i.test(m)) return new SamlError("config", `${name}'s response names a different issuer than the entity ID Gustwork has. Check the IdP entity ID.`);
  if (/audience/i.test(m)) return new SamlError("config", `${name}'s response is for a different application. Set the audience (SP entity ID) in ${name} to the one shown in Gustwork.`);
  if (/status/i.test(m)) return new SamlError("provider", `${name} didn't sign you in: ${m}. If Gustwork isn't assigned to you in ${name}, ask your IT admin.`);
  return new SamlError("provider", `${name} didn't sign you in: ${m}.`);
}

/**
 * Records that an assertion was used. False when it was used before: a replayed response. Old
 * records are deleted on the way, so the table only holds assertions that are still in date.
 */
export async function recordAssertion(db: AuthDb, providerId: string, assertionId: string, expiresAt: Date, now = new Date()): Promise<boolean> {
  await db.delete(samlAssertions).where(lt(samlAssertions.expiresAt, now));
  const rows = await db.insert(samlAssertions).values({ providerId, assertionId: assertionId.slice(0, 200), expiresAt }).onConflictDoNothing().returning({ id: samlAssertions.id });
  return rows.length === 1;
}

/** Gustwork's SP metadata, for IdPs that import it. */
export function spMetadata(sp: SamlSp): string {
  return new SAML({ issuer: sp.entityId, callbackUrl: sp.acsUrl, idpCert: "unused", identifierFormat: null, wantAssertionsSigned: true }).generateServiceProviderMetadata(null, null);
}

export interface IdpMetadata {
  entityId: string;
  entryPoint: string;
  certs: string[];
}

const MD = "urn:oasis:names:tc:SAML:2.0:metadata";
const DS = "http://www.w3.org/2000/09/xmldsig#";
const REDIRECT = "urn:oasis:names:tc:SAML:2.0:bindings:HTTP-Redirect";

/** Reads an IdP's metadata XML: its entity ID, sign-in URL (HTTP-Redirect) and signing certificates. */
export function parseIdpMetadata(xml: string): IdpMetadata {
  if (xml.length > 1_000_000) throw new SamlError("config", "The metadata is larger than 1 MB.");
  // Metadata has no business declaring entities; refusing them closes the door on entity expansion.
  if (/<!DOCTYPE|<!ENTITY/i.test(xml)) throw new SamlError("config", "The metadata declares a DOCTYPE, which Gustwork doesn't accept.");
  let doc: ReturnType<DOMParser["parseFromString"]>;
  try {
    doc = new DOMParser({ onError: () => {} }).parseFromString(xml, "text/xml");
  } catch {
    throw new SamlError("config", "The metadata isn't valid XML.");
  }
  const entity = doc.getElementsByTagNameNS(MD, "EntityDescriptor")[0];
  const idp = entity?.getElementsByTagNameNS(MD, "IDPSSODescriptor")[0];
  const entityId = entity?.getAttribute("entityID")?.trim();
  if (!entity || !idp || !entityId) throw new SamlError("config", "That isn't IdP metadata: there is no EntityDescriptor with an IDPSSODescriptor.");
  const services = Array.from(idp.getElementsByTagNameNS(MD, "SingleSignOnService"));
  const entryPoint = services.find((e) => e.getAttribute("Binding") === REDIRECT)?.getAttribute("Location")?.trim();
  if (!entryPoint) throw new SamlError("config", "The metadata has no single sign-on URL with the HTTP-Redirect binding.");
  const certs = new Set<string>();
  for (const key of Array.from(idp.getElementsByTagNameNS(MD, "KeyDescriptor"))) {
    const use = key.getAttribute("use");
    if (use && use !== "signing") continue;
    for (const c of Array.from(key.getElementsByTagNameNS(DS, "X509Certificate"))) {
      const body = (c.textContent ?? "").replace(/\s+/g, "");
      if (body) certs.add(body);
    }
  }
  if (!certs.size) throw new SamlError("config", "The metadata has no signing certificate.");
  return { entityId, entryPoint, certs: [...certs] };
}

/** A certificate pasted as PEM or bare base64, as one base64 body. Null when it isn't one. */
export function normalizeCert(text: string): string | null {
  const body = text.replace(/-----(BEGIN|END) CERTIFICATE-----/g, "").replace(/\s+/g, "");
  return /^[A-Za-z0-9+/]+={0,2}$/.test(body) && body.length > 100 ? body : null;
}
