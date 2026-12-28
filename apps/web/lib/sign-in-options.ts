import "server-only";
import { organizationHasGitHubLinks, organizationHasPasskeys, relyingParty, ssoEnforced, type RelyingParty } from "@gustwork/auth";
import { githubApps, isHosted, openSecret } from "@gustwork/db";
import { githubUrls, type GitHubOAuthApp } from "@gustwork/forge-github";
import { eq } from "drizzle-orm";
import { cookies } from "next/headers";
import { db } from "./db";
import { baseUrl, cookieSecure } from "./sign-in";
import { hostedGitHubOAuth } from "./trial";

/**
 * Passkeys and "Sign in with GitHub" (HALL-108, docs/sign-in.md): the sign-ins for installs without
 * an identity provider or SMTP. While the organization requires single sign-on for any domain, both
 * are hidden everywhere, for everyone (sign-in page, Your account, /add-passkey), so nobody is asked
 * to set up a way in that the sign-in page won't offer. The sign-in itself also refuses them for
 * people at such a domain (lib/auth.ts, ssoGate).
 */

type Org = { id: string; name: string; baseUrl: string | null };

/** The relying party passkeys are made for: the host of the Gustwork URL. Null where browsers refuse WebAuthn (plain http other than localhost). */
export async function passkeyRelyingParty(org: Org): Promise<RelyingParty | null> {
  return relyingParty(await baseUrl(org), org.name);
}

/**
 * The install's GitHub App, for its user authorization: the App in .env (with GITHUB_APP_CLIENT_ID
 * and GITHUB_APP_CLIENT_SECRET), else the App created from the setup checklist. Null on hosted
 * (its one public App's redirects go through the relay) and when there is no App or no client secret.
 */
export async function githubSignInApp(org: { id: string }): Promise<GitHubOAuthApp | null> {
  if (isHosted()) return null;
  if (process.env.GITHUB_APP_ID) {
    const oauth = hostedGitHubOAuth();
    if (!oauth) return null;
    const urls = githubUrls(process.env.GITHUB_URL);
    return { ...oauth, web: urls.web, api: process.env.GITHUB_API_URL || urls.api };
  }
  const [row] = await db
    .select({ clientId: githubApps.clientId, secret: githubApps.clientSecretEnc, web: githubApps.webUrl, api: githubApps.apiUrl })
    .from(githubApps)
    .where(eq(githubApps.organizationId, org.id));
  if (!row?.clientId || !row.secret) return null;
  return { clientId: row.clientId, clientSecret: await openSecret(db, org.id, row.secret), web: row.web, api: row.api };
}

/** Where GitHub sends the browser back. It must be one of the App's callback URLs (docs/sign-in.md). */
export const githubCallbackUrl = async (org: Org) => `${await baseUrl(org)}/auth/github/callback`;

export interface SignInChoices {
  /** Show "Sign in with a passkey": WebAuthn works on this URL, someone has a passkey, and SSO isn't required. */
  passkey: boolean;
  /** Show "Sign in with GitHub": the App can authorize users, someone linked GitHub, and SSO isn't required. */
  github: boolean;
}

/** What the sign-in page offers besides SSO and email. */
export async function signInChoices(org: Org): Promise<SignInChoices> {
  if (await ssoEnforced(db, org.id)) return { passkey: false, github: false };
  const [rp, app, keys, links] = await Promise.all([passkeyRelyingParty(org), githubSignInApp(org).catch(() => null), organizationHasPasskeys(db, org.id), organizationHasGitHubLinks(db, org.id)]);
  return { passkey: Boolean(rp && keys), github: Boolean(app && links) };
}

/**
 * What Your account and /add-passkey offer: nothing while any domain requires SSO, the same rule as
 * signInChoices, so nobody (not even someone outside that domain) adds a passkey or links GitHub
 * that the sign-in page would never let them use.
 */
export async function accountChoices(org: Org): Promise<SignInChoices> {
  if (await ssoEnforced(db, org.id)) return { passkey: false, github: false };
  const [rp, app] = await Promise.all([passkeyRelyingParty(org), githubSignInApp(org).catch(() => null)]);
  return { passkey: Boolean(rp), github: Boolean(app) };
}

/**
 * Whether Your account offers "Link GitHub" at all: the install's GitHub App can authorize users.
 * Unlike `accountChoices().github` this holds while single sign-on is required, because a link is
 * also how Gustwork knows whose label or comment on GitHub started work (gustwork#225,
 * lib/issue-starters.ts). Signing in with it stays refused there.
 */
export async function githubLinkAvailable(org: { id: string }): Promise<boolean> {
  return Boolean(await githubSignInApp(org).catch(() => null));
}

/**
 * Where a new account goes after setup or accepting an invitation: "Add a passkey" (with "Skip for
 * now"), where passkeys work; otherwise Home.
 */
export async function passkeyPrompt(org: Org, next = "/"): Promise<string> {
  return (await passkeyRelyingParty(org)) ? `/add-passkey?next=${encodeURIComponent(next)}` : next;
}

// ── Passkey challenges ─────────────────────────────────────────────────────

/**
 * The challenge the browser was given, kept in an httpOnly cookie for one attempt. `purpose` binds
 * it: a sign-in challenge can't finish a registration, and a registration challenge belongs to the
 * person (and session) who asked for it.
 */
const CHALLENGE_COOKIE = "gustwork_passkey_challenge";

export async function rememberChallenge(org: Org, purpose: string, challenge: string) {
  (await cookies()).set(CHALLENGE_COOKIE, `${purpose}|${challenge}`, { httpOnly: true, sameSite: "strict", secure: await cookieSecure(org), path: "/", maxAge: 5 * 60 });
}

/** The challenge for `purpose`, used up whatever happens next. Null when there is none, or it was made for something else. */
export async function takeChallenge(purpose: string): Promise<string | null> {
  const jar = await cookies();
  const raw = jar.get(CHALLENGE_COOKIE)?.value;
  jar.delete(CHALLENGE_COOKIE);
  if (!raw) return null;
  const at = raw.lastIndexOf("|");
  return at > 0 && raw.slice(0, at) === purpose ? raw.slice(at + 1) || null : null;
}

// ── GitHub round trip ──────────────────────────────────────────────────────

/** Holds the round trip (encrypted) while the browser is at GitHub: its state, what it is for, and for whom. */
export const GITHUB_STATE_COOKIE = "gustwork_github_sign_in";
export const GITHUB_STATE_PATH = "/auth/github";

export type GitHubRoundTrip = { state: string; mode: "sign_in"; next: string } | { state: string; mode: "link"; userId: string; sessionId: string };
