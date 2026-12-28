import { identities, identityProviders, isHosted, users } from "@gustwork/db";
import { blockedAddress, tenantFetch } from "@gustwork/egress/guard";
import { and, eq, sql } from "drizzle-orm";
import * as oidc from "openid-client";
import type { AuthDb } from "./db";
import { normalizeEmail } from "./tokens";

/**
 * OpenID Connect sign-in (Google Workspace, Okta, Entra ID, Keycloak...). Authorization code
 * flow with PKCE, state and nonce; ID tokens are verified by openid-client against the
 * issuer's published keys.
 */

export interface OidcSettings {
  issuer: string;
  clientId: string;
  clientSecret?: string | null;
}

/** What the browser carries between leaving for the identity provider and coming back (in an encrypted cookie). */
export interface OidcPending {
  providerId: string;
  state: string;
  nonce: string;
  verifier: string;
  returnTo: string;
  /** A test sign-in from the settings page: checks the setup, doesn't sign anyone in. */
  test: boolean;
}

export interface OidcClaims {
  subject: string;
  email: string | null;
  emailVerified: boolean;
  name: string | null;
  /** Every verified ID token claim, for reading groups (docs/sign-in.md). Optional so hand-built claims stay valid. */
  raw?: Record<string, unknown>;
}

export type OidcErrorKind = "provider" | "clock" | "config" | "state";

/** A sign-in that failed, with a sentence for the person. */
export class OidcError extends Error {
  constructor(
    readonly kind: OidcErrorKind,
    message: string,
  ) {
    super(message);
  }
}

/**
 * Plain http is only allowed for an issuer on this machine (a local Keycloak) or outside
 * production: the client secret and ID tokens travel over this connection. Never on hosted
 * Gustwork, where "this machine" is ours and not the tenant's.
 */
export function issuerAllowsHttp(issuer: string, production = process.env.NODE_ENV === "production"): boolean {
  if (isHosted()) return false;
  const host = new URL(issuer).hostname;
  return !production || host === "localhost" || host === "127.0.0.1" || host === "[::1]";
}

const configs = new Map<string, { at: number; config: Promise<oidc.Configuration> }>();
const CONFIG_TTL_MS = 60 * 60_000;

async function configuration(s: OidcSettings): Promise<oidc.Configuration> {
  let url: URL;
  try {
    url = new URL(s.issuer);
  } catch {
    throw new OidcError("config", "The issuer URL isn't a valid URL.");
  }
  const insecure = url.protocol === "http:";
  if (insecure && !issuerAllowsHttp(s.issuer)) throw new OidcError("config", "The issuer URL must use https://.");
  const key = JSON.stringify([s.issuer, s.clientId, s.clientSecret ?? ""]);
  const hit = configs.get(key);
  if (hit && Date.now() - hit.at < CONFIG_TTL_MS) return hit.config;
  const config = oidc
    .discovery(url, s.clientId, { client_secret: s.clientSecret ?? undefined, [oidc.clockTolerance]: 60 }, s.clientSecret ? oidc.ClientSecretPost(s.clientSecret) : oidc.None(), {
      // The issuer is a tenant's choice, and so is every endpoint its discovery document names (the keys, the token
      // endpoint). The configuration keeps this fetch for all of them; on hosted it refuses private addresses
      // (docs/hosted.md section 3), elsewhere it is the plain fetch.
      [oidc.customFetch]: tenantFetch as oidc.CustomFetch,
      ...(insecure ? { execute: [oidc.allowInsecureRequests] } : {}),
    })
    .catch((e: unknown) => {
      configs.delete(key);
      throw new OidcError("config", `Couldn't read the identity provider's settings from ${s.issuer}/.well-known/openid-configuration (${blockedAddress(e)?.message ?? (e instanceof Error ? e.message : String(e))}).`);
    });
  configs.set(key, { at: Date.now(), config });
  return config;
}

/** Forget cached discovery documents, e.g. after the provider's settings change. */
export const clearOidcCache = () => configs.clear();

/** The URL to send the browser to, and what to remember until it comes back. */
export async function beginOidc(s: OidcSettings, redirectUri: string, pending: Pick<OidcPending, "providerId" | "returnTo" | "test">) {
  const config = await configuration(s);
  const verifier = oidc.randomPKCECodeVerifier();
  const state = oidc.randomState();
  const nonce = oidc.randomNonce();
  const url = oidc.buildAuthorizationUrl(config, {
    redirect_uri: redirectUri,
    scope: "openid email profile",
    response_type: "code",
    code_challenge: await oidc.calculatePKCECodeChallenge(verifier),
    code_challenge_method: "S256",
    state,
    nonce,
  });
  return { url: url.href, pending: { ...pending, state, nonce, verifier } satisfies OidcPending };
}

/** Exchanges the code in the callback URL for verified claims about the person. */
export async function finishOidc(s: OidcSettings & { name: string }, callbackUrl: URL, pending: OidcPending): Promise<OidcClaims> {
  const config = await configuration(s);
  let tokens: Awaited<ReturnType<typeof oidc.authorizationCodeGrant>>;
  try {
    tokens = await oidc.authorizationCodeGrant(config, callbackUrl, { pkceCodeVerifier: pending.verifier, expectedState: pending.state, expectedNonce: pending.nonce, idTokenExpected: true });
  } catch (e) {
    throw describeFailure(s.name, e);
  }
  const claims = tokens.claims();
  if (!claims?.sub) throw new OidcError("provider", `${s.name} didn't say who you are (the ID token has no subject).`);
  const email = typeof claims.email === "string" ? claims.email : null;
  return {
    subject: claims.sub,
    email,
    emailVerified: emailVerified(claims),
    name: typeof claims.name === "string" ? claims.name : null,
    raw: { ...claims },
  };
}

const yes = (v: unknown) => v === true || v === "true" || v === 1;

/**
 * Whether the provider vouches for the email address. Google, Okta and Keycloak send
 * `email_verified` (some as the string "true"). Microsoft Entra ID never sends it; it sends
 * `xms_edov` ("email domain owner verified") when that optional claim is turned on. Trusting
 * xms_edov from any issuer is no weaker than trusting email_verified: both come from the same
 * provider the owner chose to trust.
 */
export const emailVerified = (claims: Record<string, unknown>) => yes(claims.email_verified) || yes(claims.xms_edov);

export const isEntraIssuer = (issuer: string) => {
  try {
    return new URL(issuer).hostname === "login.microsoftonline.com";
  } catch {
    return false;
  }
};

/**
 * Why a test sign-in can't be trusted to work for members, or null when it can. Gustwork links a
 * person's first SSO sign-in to their account by verified email, so a provider that sends no
 * email, or doesn't say it is verified, would put a button on the sign-in page that never works.
 */
export function testSignInProblem(provider: { name: string; issuer: string }, claims: OidcClaims): string | null {
  const entra = isEntraIssuer(provider.issuer)
    ? " In Entra ID, open the app registration, Token configuration, and add the optional ID token claims email and xms_edov."
    : "";
  if (!claims.email) return `${provider.name} signed you in but sent no email address, so Gustwork can't match members to their accounts. Include the email scope or claim for this app.${entra}`;
  if (!claims.emailVerified) return `${provider.name} sent ${claims.email} without saying it is verified (no email_verified or xms_edov claim), so Gustwork won't link it to an account.${entra}`;
  return null;
}

function describeFailure(name: string, e: unknown): OidcError {
  if (e instanceof oidc.AuthorizationResponseError) {
    const detail = (e.error_description || e.error).replace(/\.\s*$/, "");
    if (e.error === "access_denied") return new OidcError("provider", `${name} didn't sign you in: ${detail}. If Gustwork isn't assigned to you in ${name}, ask your IT admin.`);
    return new OidcError("provider", `${name} didn't sign you in: ${detail}.`);
  }
  const code = (e as { code?: string })?.code;
  if (code === "OAUTH_JWT_TIMESTAMP_CHECK_FAILED") return new OidcError("clock", `The sign-in from ${name} looks expired or not yet valid. Check that this server's clock is right.`);
  const cause = (e as { cause?: unknown })?.cause;
  const message = `${e instanceof Error ? e.message : ""} ${cause instanceof Error ? cause.message : ""}`;
  const replayed = code === "OAUTH_INVALID_RESPONSE" && /"(state|iss)"/.test(message);
  if (replayed || code === "OAUTH_JSON_ATTRIBUTE_COMPARISON_FAILED" || code === "OAUTH_JWT_CLAIM_COMPARISON_FAILED") {
    return new OidcError("state", `The sign-in from ${name} didn't match the one Gustwork started. Try again from the sign-in page.`);
  }
  if (e instanceof oidc.ResponseBodyError) return new OidcError("config", `${name} refused Gustwork's request: ${(e.error_description || e.error).replace(/\.\s*$/, "")}. Check the client ID and secret.`);
  return new OidcError("provider", `${name} didn't sign you in: ${e instanceof Error ? e.message : String(e)}.`);
}

export type IdentityMatch = { ok: true; userId: string; linked: boolean } | { ok: false; error: "not_member" | "email_unverified" };

/**
 * Finds the Gustwork account for an identity: by the provider's subject ID first, never by an
 * email the provider hasn't verified. An existing account with the same verified email is
 * linked on first SSO sign-in, so email-link users move to SSO without losing anything.
 */
export async function matchIdentity(db: AuthDb, providerId: string, claims: OidcClaims): Promise<IdentityMatch> {
  const [known] = await db
    .select({ userId: identities.userId, status: users.status })
    .from(identities)
    .innerJoin(users, eq(users.id, identities.userId))
    .where(and(eq(identities.providerId, providerId), eq(identities.subject, claims.subject)));
  // A removed person stays out even though their identity row is still there.
  if (known) return known.status === "active" ? { ok: true, userId: known.userId, linked: false } : { ok: false, error: "not_member" };
  if (!claims.email) return { ok: false, error: "not_member" };
  if (!claims.emailVerified) return { ok: false, error: "email_unverified" };
  const [provider] = await db.select({ organizationId: identityProviders.organizationId }).from(identityProviders).where(eq(identityProviders.id, providerId));
  if (!provider) return { ok: false, error: "not_member" };
  const [user] = await db
    .select({ id: users.id })
    .from(users)
    .where(and(eq(users.organizationId, provider.organizationId), eq(users.status, "active"), sql`lower(${users.email}) = ${normalizeEmail(claims.email)}`));
  if (!user) return { ok: false, error: "not_member" };
  await db.insert(identities).values({ userId: user.id, providerId, subject: claims.subject, email: claims.email }).onConflictDoNothing();
  return { ok: true, userId: user.id, linked: true };
}
