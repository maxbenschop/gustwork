"use server";

import {
  ssoRequiredDomain,
  checkSetupCode,
  completeSetup,
  issueSignInLink,
  LINKS_PER_HOUR,
  LINKS_PER_HOUR_PER_ADDRESS,
  normalizeBaseUrl,
  passkeySignInOptions,
  redeemSignInCode,
  redeemSignInLink,
  revokeSession,
  SESSION_COOKIE,
  signInEmail,
  SIGN_IN_LINK_MINUTES,
  safeReturnTo,
  validateSession,
  verifyPasskeySignIn,
  wrongCodeLimit,
} from "@gustwork/auth";
import type { AuthenticationResponseJSON, PublicKeyCredentialRequestOptionsJSON } from "@gustwork/auth/webauthn-types";
import { users } from "@gustwork/db";
import { and, eq, sql } from "drizzle-orm";
import { cookies, headers } from "next/headers";
import { redirect } from "next/navigation";
import { after } from "next/server";
import { audit, auditAs } from "@/lib/audit";
import { withOrganization } from "@gustwork/db";
import { activeMember, signInBrowser, requestOrganization, SsoRequiredError } from "@/lib/auth";
import { clientIpFrom, networkOf, trustedProxies } from "@/lib/client-ip";
import { db } from "@/lib/db";
import { baseUrl, emailSignInAvailable, mailer, wouldLockOut } from "@/lib/sign-in";
import { passkeyPrompt, passkeyRelyingParty, signInChoices, takeChallenge, rememberChallenge } from "@/lib/sign-in-options";

/**
 * Sign-in and first-run setup. These run for people who aren't signed in yet, so none of them
 * checks a permission: each proves who you are with something only you have (the setup code from
 * the server log, a link or code from your inbox).
 */

const text = (fd: FormData, key: string) => String(fd.get(key) ?? "").trim();

export type FormState = { error?: string; sent?: string } | null;

/** Who these limits count the request as, or null when the client's address isn't known (GUSTWORK_TRUSTED_PROXIES, docs/security.md). */
async function clientNetwork(): Promise<string | null> {
  const h = await headers();
  const ip = clientIpFrom((n) => h.get(n), trustedProxies(process.env.GUSTWORK_TRUSTED_PROXIES));
  return ip && networkOf(ip);
}

// ── First-run setup ────────────────────────────────────────────────────────

/** Step 1 of setup: checks the code before asking for anything else. Setup re-checks it at the end. */
export async function verifySetupCode(code: string): Promise<{ ok: boolean; error?: string }> {
  const r = await checkSetupCode(db, code, await clientNetwork());
  if (r === "ok") return { ok: true };
  if (r === "already_set_up") redirect("/sign-in");
  return { ok: false, error: r === "throttled" ? "Too many wrong codes. Wait a minute and try again." : "That setup code isn't right. Check the server log for the latest one." };
}

export async function finishSetup(_prev: FormState, fd: FormData): Promise<FormState> {
  const address = normalizeBaseUrl(text(fd, "baseUrl"));
  if (address && (await wouldLockOut(address))) {
    return { error: `Open ${address}/setup in your browser and finish setup there. Once the Gustwork URL is https, nobody can sign in over http. If https doesn't work yet, enter the http address you have open now, and change it later under Admin → Security.` };
  }
  const r = await completeSetup(db, text(fd, "code"), { ownerName: text(fd, "ownerName"), ownerEmail: text(fd, "ownerEmail"), orgName: text(fd, "orgName"), baseUrl: text(fd, "baseUrl") }, await clientNetwork());
  if (!r.ok) {
    if (r.error === "already_set_up") redirect("/sign-in");
    return { error: r.message };
  }
  // The organization didn't exist when this request started, so the request isn't scoped to it yet.
  const next = await withOrganization(r.organizationId, async () => {
    const org = await requestOrganization();
    const owner = await activeMember(r.userId);
    await audit(owner!, { action: "setup.completed", target: { type: "organization", id: org!.id, name: org!.name }, data: { via: "setup_code" } });
    await signInBrowser(owner!, org, "setup");
    // Decision 2: the owner registers a passkey during setup, so they can sign in again without SMTP or SSO.
    return passkeyPrompt(org!);
  });
  redirect(next);
}

// ── Email links ────────────────────────────────────────────────────────────

/**
 * Limits for everyone who asks, members or not, so the answer never shows whether an address
 * belongs to someone: one link a minute and LINKS_PER_HOUR an hour per email address, and fewer
 * than that from one client, so a stranger asking for someone's links leaves them some. The
 * database limits links per member too, across every web process; this one is per process.
 */
const asked = new Map<string, { from: string | null; at: number }[]>();
function askedTooOften(email: string, from: string | null, now = Date.now()) {
  const key = email.toLowerCase();
  const times = (asked.get(key) ?? []).filter((t) => t.at > now - 3_600_000);
  const tooSoon = times.length > 0 && now - times.at(-1)!.at < 60_000;
  const tooMany = times.length >= LINKS_PER_HOUR || times.filter((t) => t.from === from).length >= LINKS_PER_HOUR_PER_ADDRESS;
  if (!tooSoon && !tooMany) times.push({ from, at: now });
  asked.set(key, times);
  if (asked.size > 10_000) asked.delete(asked.keys().next().value!);
  return tooSoon || tooMany;
}
const THROTTLED = "We just sent a link to this address. Check your inbox, or wait a minute before asking again. After five links in an hour, wait an hour.";

/**
 * Sends a link and a 6-digit code. Says the same whether or not the address belongs to someone, so it
 * can't be used to find members. The email goes out after the answer: waiting for it, or saying that
 * the mail server is down, would show who is one (gustwork#445).
 */
export async function sendSignInLink(_prev: FormState, fd: FormData): Promise<FormState> {
  const email = text(fd, "email");
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) return { error: `"${email}" isn't an email address.` };
  if (!(await emailSignInAvailable())) return { error: "Email sign-in isn't set up on this Gustwork. Ask the owner for a sign-in link." };
  const org = await requestOrganization();
  if (!org?.setupCompletedAt) redirect("/setup");
  if (askedTooOften(email, await clientNetwork())) return { sent: email, error: THROTTLED };
  // A domain that requires SSO gets no email links, except an owner's break-glass link. The answer is
  // the same for everyone at the domain, so it doesn't show who is an owner (or a member at all).
  const ssoDomain = await ssoRequiredDomain(db, org.id, email);
  if (!ssoDomain || (await isOwnerEmail(org.id, email))) {
    const [address, returnTo] = [await baseUrl(org), text(fd, "next")];
    after(() =>
      withOrganization(org.id, async () => {
        const link = await issueSignInLink(db, org.id, email, { returnTo });
        // Not a member, or a member whose links another web process counted.
        if (!link.ok) return;
        await mailer().send({ to: link.user.email, ...signInEmail({ orgName: org.name, link: `${address}/auth/email?token=${link.token}`, code: link.code, minutes: SIGN_IN_LINK_MINUTES }) });
      }).catch((e) => console.error(`[gustwork] Couldn't send the sign-in email: ${e instanceof Error ? e.message : e}`)),
    );
  }
  return ssoDomain ? { error: ssoRequiredMessage(ssoDomain) } : { sent: email };
}

const ssoRequiredMessage = (domain: string) =>
  `People at ${domain} sign in with single sign-on: use the "Continue with" button above. If you are an owner, we emailed you a break-glass link; using it is recorded in the audit log.`;

async function isOwnerEmail(organizationId: string, email: string) {
  const [u] = await db
    .select({ id: users.id })
    .from(users)
    .where(and(eq(users.organizationId, organizationId), eq(users.status, "active"), eq(users.role, "owner"), sql`lower(${users.email}) = ${email.trim().toLowerCase()}`));
  return Boolean(u);
}

/** Signs in, or returns the reason an SSO-only domain refused an email sign-in. */
async function signInOrRefuse(...args: Parameters<typeof signInBrowser>): Promise<string | null> {
  try {
    await signInBrowser(...args);
    return null;
  } catch (e) {
    if (e instanceof SsoRequiredError) return e.message;
    throw e;
  }
}

const wrongCodes = wrongCodeLimit();
/** One answer for every code that doesn't work: telling them apart would show who has a link waiting, so who is a member. */
const WRONG_CODE = "That code isn't right or has expired. Open the link in the latest email from Gustwork, or email yourself a new one.";
const TOO_MANY_CODES = "Too many wrong codes. Open the link in the latest email from Gustwork, or wait a minute.";

export async function signInWithCode(_prev: FormState, fd: FormData): Promise<FormState> {
  const email = text(fd, "email");
  const org = await requestOrganization();
  if (!org?.setupCompletedAt) redirect("/setup");
  const from = await clientNetwork();
  if (!wrongCodes.take(from)) return { sent: email, error: TOO_MANY_CODES };
  const r = await redeemSignInCode(db, org.id, email, text(fd, "code"));
  if (!r.ok) {
    await auditAs(org.id, { id: null, name: email.slice(0, 200), kind: "person" }, { action: "sign_in.failed", target: { type: "person", name: email.slice(0, 200) }, data: { method: "email_code", reason: r.error } }).catch(() => {});
    return { sent: email, error: WRONG_CODE };
  }
  wrongCodes.giveBack(from);
  const user = await activeMember(r.userId);
  if (!user) return { sent: email, error: WRONG_CODE };
  const refused = await signInOrRefuse(user, org, "email_code");
  if (refused) return { sent: email, error: refused };
  redirect(r.returnTo);
}

/** The "Sign in" button on the page a link opens. Signing in needs this click, so mail scanners that open links don't use them up. */
export async function signInWithLink(token: string): Promise<FormState> {
  const r = await redeemSignInLink(db, token);
  const user = r.ok ? await activeMember(r.userId) : null;
  if (!r.ok || !user) return { error: "This link has expired." };
  const refused = await signInOrRefuse(user, await requestOrganization(), "email_link");
  if (refused) return { error: refused };
  redirect(r.returnTo);
}

// ── Passkeys ───────────────────────────────────────────────────────────────

const PASSKEY_SIGN_IN = "sign_in";

/** Step 1 of "Sign in with a passkey": a fresh challenge, kept in a cookie for step 2. */
export async function startPasskeySignIn(): Promise<{ options?: PublicKeyCredentialRequestOptionsJSON; error?: string }> {
  const org = await requestOrganization();
  if (!org?.setupCompletedAt) redirect("/setup");
  const rp = await passkeyRelyingParty(org);
  if (!rp || !(await signInChoices(org)).passkey) return { error: "Passkeys aren't available on this Gustwork. Sign in another way." };
  const options = await passkeySignInOptions(rp);
  await rememberChallenge(org, PASSKEY_SIGN_IN, options.challenge);
  return { options };
}

/** Step 2: checks what the device signed, then signs in the person whose passkey it is. */
export async function finishPasskeySignIn(response: AuthenticationResponseJSON, next: string): Promise<FormState> {
  const org = await requestOrganization();
  if (!org?.setupCompletedAt) redirect("/setup");
  const rp = await passkeyRelyingParty(org);
  const challenge = await takeChallenge(PASSKEY_SIGN_IN);
  if (!rp) return { error: "Passkeys aren't available on this Gustwork. Sign in another way." };
  const r = await verifyPasskeySignIn(db, org.id, rp, { response, expectedChallenge: challenge });
  const user = r.ok ? await activeMember(r.userId) : null;
  if (!r.ok || !user) {
    const reason = r.ok ? "unknown" : r.reason;
    const who = !r.ok && r.userId ? await activeMember(r.userId) : null;
    await auditAs(org.id, who ? { id: who.id, name: who.name, kind: "person" } : { id: null, name: "Unknown passkey", kind: "person" }, {
      action: "sign_in.failed",
      target: { type: "person", id: who?.id ?? null, name: who?.name ?? "an unknown passkey" },
      data: { method: "passkey", reason },
    }).catch(() => {});
    if (!challenge) return { error: "The passkey prompt expired. Try again." };
    if (reason === "unknown") return { error: "Gustwork doesn't know this passkey. It may have been removed, or made for another Gustwork. Sign in another way, then add a passkey from Your account." };
    if (reason === "cloned") return { error: "This passkey looks copied, so Gustwork didn't accept it. Sign in another way and remove it from Your account." };
    return { error: "Your device didn't sign you in. Try again." };
  }
  const refused = await signInOrRefuse(user, org, "passkey");
  if (refused) return { error: refused };
  redirect(safeReturnTo(next));
}

// ── Signing out ────────────────────────────────────────────────────────────

export async function signOut() {
  const jar = await cookies();
  const session = await validateSession(db, jar.get(SESSION_COOKIE)?.value);
  if (session) await revokeSession(db, session.userId, session.sessionId);
  jar.delete(SESSION_COOKIE);
  redirect("/sign-in");
}
