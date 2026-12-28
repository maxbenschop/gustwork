import { organizations, signupRequests, users } from "@gustwork/db";
import { and, count, desc, eq, gt, isNull, lte, sql } from "drizzle-orm";
import type { AuthDb } from "./db";
import { createFirstTeam } from "./first-team";
import { DEFAULT_SESSION_DAYS, MAX_CODE_ATTEMPTS, normalizeBaseUrl } from "./policy";
import { slugProblem, slugSkeleton } from "./slug";
import { hashToken, normalizeCode, normalizeEmail, randomToken, sameHash, sixDigitCode } from "./tokens";

export { RESERVED_SLUGS, slugProblem, slugSkeleton, suggestSlug } from "./slug";

/**
 * Hosted sign-up (HALL-49, docs/hosted.md section 2). On hosted Gustwork it replaces the setup
 * code: a person names the organization and its address, proves their email with a link or a
 * 6-digit code, and becomes the owner of a new, empty organization at `<slug>.<hosted domain>`.
 *
 * Every lookup across organizations goes through the database's SECURITY DEFINER functions
 * (`gustwork_slug_available`, `gustwork_sign_up`): the web app's connection sees only the
 * organization it is scoped to, and sign-up has none yet.
 */

export const SIGNUP_CODE_MINUTES = 30;
/** A deleted organization's slug can't be signed up again for this long (also in migration 0009). */
export const SLUG_HOLD_DAYS = 365;
/** Sign-ups asked for per hour, counted over every web process (signup_requests rows). */
export const SIGNUPS_PER_EMAIL_HOUR = 3;
export const SIGNUPS_PER_DOMAIN_HOUR = 10;
export const SIGNUPS_PER_IP_HOUR = 5;

/** Whether nobody has this slug, a look-alike of it, or had it within SLUG_HOLD_DAYS. */
export async function slugAvailable(db: AuthDb, slug: string): Promise<boolean> {
  const res = (await db.execute(sql`select gustwork_slug_available(${slugSkeleton(slug)}) and gustwork_slug_available(${slug}) as free`)) as unknown as { rows: { free: boolean }[] };
  return Boolean(res.rows[0]?.free);
}

export interface SignUpInput {
  ownerName: string;
  email: string;
  orgName: string;
  slug: string;
}

export type SignUpRequestResult =
  | { ok: true; token: string; code: string; email: string; expiresAt: Date }
  | { ok: false; field?: keyof SignUpInput; reason: "invalid" | "taken" | "throttled"; message: string };

const EMAIL = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const TAKEN = "That address is taken. Choose another.";
const THROTTLED = "Too many sign-ups from here in the last hour. Wait an hour and try again, or write to support.";

export function validateSignUp(input: SignUpInput): { field: keyof SignUpInput; message: string } | null {
  if (!input.ownerName.trim()) return { field: "ownerName", message: "Enter your name." };
  if (!EMAIL.test(input.email.trim())) return { field: "email", message: `"${input.email.trim()}" isn't an email address.` };
  if (!input.orgName.trim()) return { field: "orgName", message: "Enter your organization's name." };
  if (input.orgName.trim().length > 100) return { field: "orgName", message: "The organization's name can have at most 100 characters." };
  const slug = slugProblem(input.slug.trim().toLowerCase());
  return slug ? { field: "slug", message: slug } : null;
}

/**
 * Step 1: checks the form and the limits, and records a request with a link token and a code
 * for the caller to email. Nothing is created until the email is proved (`completeSignUp`).
 *
 * Limits, per hour, over every web process: SIGNUPS_PER_EMAIL_HOUR per address (at most one a
 * minute), SIGNUPS_PER_DOMAIN_HOUR per email domain, SIGNUPS_PER_IP_HOUR per client address. A
 * request without a trusted client address (no GUSTWORK_TRUSTED_PROXIES) counts against one shared
 * "unknown" address, so a missing proxy setting fails closed.
 *
 * `termsVersion` is the version of the terms the person accepted on the form (HALL-55), when the
 * service has terms configured; `completeSignUp` copies it to the organization.
 */
export async function requestSignUp(db: AuthDb, input: SignUpInput, meta: { ip?: string | null; termsVersion?: string | null } = {}, now = new Date()): Promise<SignUpRequestResult> {
  const invalid = validateSignUp(input);
  if (invalid) return { ok: false, reason: "invalid", ...invalid };
  const slug = input.slug.trim().toLowerCase();
  if (!(await slugAvailable(db, slug))) return { ok: false, reason: "taken", field: "slug", message: TAKEN };
  const email = normalizeEmail(input.email);
  const domain = email.slice(email.lastIndexOf("@") + 1);
  const ip = meta.ip?.slice(0, 64) || null;
  return db.transaction(async (tx) => {
    // One request at a time across every web process, so parallel requests can't all pass the limits.
    await tx.execute(sql`select pg_advisory_xact_lock(hashtext('gustwork-sign-up'))`);
    await tx.delete(signupRequests).where(lte(signupRequests.createdAt, new Date(now.getTime() - 86_400_000)));
    const hourAgo = new Date(now.getTime() - 3_600_000);
    const recent = gt(signupRequests.createdAt, hourAgo);
    const [mine] = await tx.select({ at: signupRequests.createdAt }).from(signupRequests).where(and(eq(signupRequests.email, email), recent)).orderBy(desc(signupRequests.createdAt)).limit(1);
    if (mine && now.getTime() - mine.at.getTime() < 60_000) return { ok: false as const, reason: "throttled" as const, message: "We just sent a code to this address. Check your inbox, or wait a minute before asking again." };
    // Sequential: a transaction holds one connection.
    const [byEmail] = await tx.select({ n: count() }).from(signupRequests).where(and(eq(signupRequests.email, email), recent));
    const [byDomain] = await tx.select({ n: count() }).from(signupRequests).where(and(eq(signupRequests.emailDomain, domain), recent));
    const [byIp] = await tx.select({ n: count() }).from(signupRequests).where(and(ip ? eq(signupRequests.ip, ip) : isNull(signupRequests.ip), recent));
    if ((byEmail?.n ?? 0) >= SIGNUPS_PER_EMAIL_HOUR || (byDomain?.n ?? 0) >= SIGNUPS_PER_DOMAIN_HOUR || (byIp?.n ?? 0) >= SIGNUPS_PER_IP_HOUR) {
      return { ok: false as const, reason: "throttled" as const, message: THROTTLED };
    }
    // Only the newest request for an address works; earlier ones expire now (keeping their attempts).
    await tx.update(signupRequests).set({ expiresAt: now }).where(and(eq(signupRequests.email, email), gt(signupRequests.expiresAt, now)));
    const token = randomToken();
    const code = sixDigitCode();
    const expiresAt = new Date(now.getTime() + SIGNUP_CODE_MINUTES * 60_000);
    await tx.insert(signupRequests).values({
      email,
      emailDomain: domain,
      ownerName: input.ownerName.trim().slice(0, 200),
      orgName: input.orgName.trim(),
      slug,
      ip,
      termsVersion: meta.termsVersion?.slice(0, 64) || null,
      tokenHash: hashToken(token),
      codeHash: hashToken(code),
      expiresAt,
      createdAt: now,
    });
    return { ok: true as const, token, code, email, expiresAt };
  });
}

// As for sign-in links (links.ts): wrong codes stop the code, never the link in the inbox.
const usable = (now: Date) => and(isNull(signupRequests.usedAt), gt(signupRequests.expiresAt, now));
const usableByCode = (now: Date) => and(usable(now), sql`${signupRequests.attempts} < ${MAX_CODE_ATTEMPTS}`);

/** What the page an emailed link opens shows before "Create organization" is pressed. */
export async function inspectSignUpLink(db: AuthDb, token: string, now = new Date()) {
  if (!token || token.length > 200) return null;
  const [row] = await db.select({ orgName: signupRequests.orgName, slug: signupRequests.slug, email: signupRequests.email }).from(signupRequests).where(and(eq(signupRequests.tokenHash, hashToken(token)), usable(now)));
  return row ?? null;
}

export type SignUpProof = { token: string } | { email: string; code: string };

export type SignUpResult =
  | { ok: true; organizationId: string; userId: string; slug: string; orgName: string; email: string; termsVersion: string | null }
  | { ok: false; reason: "expired" | "invalid" | "taken"; message: string };

const EXPIRED = "This code has expired. Start again to get a new one.";

/** Uses up the request a link or a code proves, in one statement each, so it can only be used once. */
async function redeem(db: AuthDb, proof: SignUpProof, now: Date) {
  if ("token" in proof) {
    if (!proof.token || proof.token.length > 200) return { ok: false as const, reason: "expired" as const };
    const [row] = await db.update(signupRequests).set({ usedAt: now }).where(and(eq(signupRequests.tokenHash, hashToken(proof.token)), usable(now))).returning();
    return row ? { ok: true as const, row } : { ok: false as const, reason: "expired" as const };
  }
  const email = normalizeEmail(proof.email);
  const [latest] = await db.select({ id: signupRequests.id }).from(signupRequests).where(and(eq(signupRequests.email, email), usableByCode(now))).orderBy(desc(signupRequests.createdAt)).limit(1);
  if (!latest) return { ok: false as const, reason: "expired" as const };
  // Count the attempt before comparing, as sign-in codes do (links.ts): parallel guesses each use one of the attempts.
  const [slot] = await db
    .update(signupRequests)
    .set({ attempts: sql`${signupRequests.attempts} + 1` })
    .where(and(eq(signupRequests.id, latest.id), usableByCode(now)))
    .returning({ codeHash: signupRequests.codeHash });
  if (!slot) return { ok: false as const, reason: "expired" as const };
  const digits = normalizeCode(proof.code);
  if (digits.length !== 6 || !sameHash(hashToken(digits), slot.codeHash)) return { ok: false as const, reason: "invalid" as const };
  const [row] = await db.update(signupRequests).set({ usedAt: now }).where(and(eq(signupRequests.id, latest.id), isNull(signupRequests.usedAt))).returning();
  return row ? { ok: true as const, row } : { ok: false as const, reason: "expired" as const };
}

/**
 * Step 2: with the emailed link or code, creates the organization (slug, region, address), its
 * owner with the proved email, and marks setup done, so the organization opens on the setup
 * checklist at "Connect GitHub" like a self-hosted install. `orgUrl` turns the slug into the
 * organization's address (`https://acme.<hosted domain>`).
 */
export async function completeSignUp(db: AuthDb, proof: SignUpProof, opts: { region: string; orgUrl: (slug: string) => string }, now = new Date()): Promise<SignUpResult> {
  const used = await redeem(db, proof, now);
  if (!used.ok) return { ok: false, reason: used.reason, message: used.reason === "invalid" ? "That code isn't right. Check the latest email from Gustwork." : EXPIRED };
  const req = used.row;
  const baseUrl = normalizeBaseUrl(opts.orgUrl(req.slug));
  if (!baseUrl) throw new Error(`Not an address: ${opts.orgUrl(req.slug)}`);
  try {
    return await db.transaction(async (tx) => {
      const made = (await tx.execute(sql`select gustwork_sign_up(${req.orgName}, ${req.slug}, ${slugSkeleton(req.slug)}, ${opts.region}) as id`)) as unknown as { rows: { id: string }[] };
      const organizationId = made.rows[0]!.id;
      // Scope the rest of this transaction to the new organization (the request had none to scope to).
      await tx.execute(sql`select set_config('gustwork.organization_id', ${organizationId}, true)`);
      // The acceptance is dated when the organization is created: that is when the agreement starts.
      const terms = req.termsVersion ? { termsVersion: req.termsVersion, termsAcceptedAt: now } : {};
      await tx.update(organizations).set({ baseUrl, sessionDays: DEFAULT_SESSION_DAYS, setupCompletedAt: now, ...terms }).where(eq(organizations.id, organizationId));
      const [owner] = await tx.insert(users).values({ organizationId, name: req.ownerName, email: req.email, role: "owner", status: "active" }).returning({ id: users.id });
      await createFirstTeam(tx as AuthDb, organizationId, req.orgName, owner!.id);
      return { ok: true as const, organizationId, userId: owner!.id, slug: req.slug, orgName: req.orgName, email: req.email, termsVersion: req.termsVersion };
    });
  } catch (e) {
    // Someone took the slug (or a look-alike) between the request and now.
    if ((e as { code?: string; cause?: { code?: string } }).code === "23505" || (e as { cause?: { code?: string } }).cause?.code === "23505") {
      return { ok: false, reason: "taken", message: `Someone signed up as ${req.slug} first. Start again with another address.` };
    }
    throw e;
  }
}

export function signUpEmail(p: { orgName: string; slug: string; link: string; code: string; minutes: number }) {
  return {
    subject: `Your Gustwork sign-up code: ${p.code}`,
    text: [
      `Enter this code to create ${p.orgName} on Gustwork (${p.slug}): ${p.code}`,
      "",
      "Or open this link:",
      "",
      p.link,
      "",
      `The code and the link work once and expire in ${p.minutes} minutes. If you didn't sign up, you can ignore this email: nothing is created without it.`,
    ].join("\n"),
  };
}
