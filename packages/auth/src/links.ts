import { signInLinks, users } from "@gustwork/db";
import { and, count, desc, eq, gt, isNull, lte, ne, sql } from "drizzle-orm";
import type { AuthDb } from "./db";
import { LINKS_PER_HOUR, MAX_CODE_ATTEMPTS, safeReturnTo, SIGN_IN_LINK_MINUTES } from "./policy";
import { hashToken, normalizeCode, normalizeEmail, randomToken, sameHash, sixDigitCode } from "./tokens";

/**
 * Email sign-in links. Each link comes with a 6-digit code for signing in on another device.
 * Both are single use and expire after 15 minutes. Opening the link shows a "Sign in" button
 * rather than signing in on GET, so mail scanners that follow links don't use them up.
 *
 * Guessing the code: each code takes at most MAX_CODE_ATTEMPTS tries, counted atomically, and a
 * person can be sent at most LINKS_PER_HOUR links (one a minute). Old links are expired, not
 * deleted, so asking for a new link doesn't reset anything: at most 50 guesses an hour out of a
 * million codes. Wrong codes count against the code only. Anyone can type them for any address,
 * so they never stop the link, which only the person's inbox has.
 *
 * Links from the server (`issueServerSignInLink`) have no code, and a link asked for by email
 * doesn't replace them: nothing a stranger can do on the sign-in page cancels them.
 */

export interface IssuedServerLink {
  token: string;
  user: { id: string; name: string; email: string };
  expiresAt: Date;
}

export interface IssuedLink extends IssuedServerLink {
  code: string;
}

export type IssueResult = ({ ok: true } & IssuedLink) | { ok: false; reason: "not_member" | "too_soon" | "too_many" };

/** What `code_hash` holds for a link without a code. No code hashes to it. */
const NO_CODE = "";

async function activeMemberByEmail(db: AuthDb, organizationId: string, email: string) {
  const [user] = await db
    .select({ id: users.id, name: users.name, email: users.email })
    .from(users)
    .where(and(eq(users.organizationId, organizationId), eq(users.status, "active"), sql`lower(${users.email}) = ${normalizeEmail(email)}`));
  return user ?? null;
}

type Tx = Parameters<Parameters<AuthDb["transaction"]>[0]>[0];

/** One issuer at a time per person, so two requests can't both pass the limits. Drops links older than a day. */
async function lockLinks(tx: Tx, userId: string, now: Date) {
  await tx.execute(sql`select pg_advisory_xact_lock(hashtext(${`gustwork-sign-in-link:${userId}`}))`);
  await tx.delete(signInLinks).where(lte(signInLinks.createdAt, new Date(now.getTime() - 86_400_000)));
}

async function addLink(tx: Tx, userId: string, code: string | null, returnTo: string | undefined, now: Date) {
  const token = randomToken();
  const expiresAt = new Date(now.getTime() + SIGN_IN_LINK_MINUTES * 60_000);
  await tx.insert(signInLinks).values({ userId, tokenHash: hashToken(token), codeHash: code === null ? NO_CODE : hashToken(code), returnTo: safeReturnTo(returnTo), expiresAt, createdAt: now });
  return { token, expiresAt };
}

/** Issues a link and a code to email to an active member. Callers must not reveal "not_member" to the person asking. */
export async function issueSignInLink(db: AuthDb, organizationId: string, email: string, opts: { returnTo?: string } = {}, now = new Date()): Promise<IssueResult> {
  const user = await activeMemberByEmail(db, organizationId, email);
  if (!user) return { ok: false, reason: "not_member" };
  return db.transaction(async (tx) => {
    await lockLinks(tx, user.id, now);
    const hourAgo = new Date(now.getTime() - 3_600_000);
    const recent = await tx.select({ createdAt: signInLinks.createdAt }).from(signInLinks).where(and(eq(signInLinks.userId, user.id), gt(signInLinks.createdAt, hourAgo))).orderBy(desc(signInLinks.createdAt));
    if (recent[0] && now.getTime() - recent[0].createdAt.getTime() < 60_000) return { ok: false as const, reason: "too_soon" as const };
    if (recent.length >= LINKS_PER_HOUR) return { ok: false as const, reason: "too_many" as const };
    // Only the newest emailed link works; earlier ones expire now (keeping their attempt counts).
    await tx.update(signInLinks).set({ expiresAt: now }).where(and(eq(signInLinks.userId, user.id), gt(signInLinks.expiresAt, now), ne(signInLinks.codeHash, NO_CODE)));
    const code = sixDigitCode();
    return { ok: true as const, ...(await addLink(tx, user.id, code, opts.returnTo, now)), code, user };
  });
}

/**
 * A link that Gustwork hands over itself instead of emailing: `gustwork auth link` on the server
 * (the break-glass path), the owner's first link in the server log, the redirect after a sign-up.
 * No code and no limit, and it replaces every earlier link.
 */
export async function issueServerSignInLink(db: AuthDb, organizationId: string, email: string, now = new Date()): Promise<({ ok: true } & IssuedServerLink) | { ok: false; reason: "not_member" }> {
  const user = await activeMemberByEmail(db, organizationId, email);
  if (!user) return { ok: false, reason: "not_member" };
  return db.transaction(async (tx) => {
    await lockLinks(tx, user.id, now);
    await tx.update(signInLinks).set({ expiresAt: now }).where(and(eq(signInLinks.userId, user.id), gt(signInLinks.expiresAt, now)));
    return { ok: true as const, ...(await addLink(tx, user.id, null, undefined, now)), user };
  });
}

/** Links sent to this person in the last hour; for tests and the throttle message. */
export async function recentLinkCount(db: AuthDb, userId: string, now = new Date()) {
  const [r] = await db.select({ n: count() }).from(signInLinks).where(and(eq(signInLinks.userId, userId), gt(signInLinks.createdAt, new Date(now.getTime() - 3_600_000))));
  return r?.n ?? 0;
}

export type Redeemed = { ok: true; userId: string; returnTo: string } | { ok: false; error: "expired" | "invalid" };

const usable = (now: Date) => and(isNull(signInLinks.usedAt), gt(signInLinks.expiresAt, now));
const usableByCode = (now: Date) => and(usable(now), ne(signInLinks.codeHash, NO_CODE), sql`${signInLinks.attempts} < ${MAX_CODE_ATTEMPTS}`);
const activeUser = sql`exists (select 1 from ${users} where ${users.id} = ${signInLinks.userId} and ${users.status} = 'active')`;

/** What the link landing page shows before the person presses "Sign in". */
export async function inspectSignInLink(db: AuthDb, token: string, now = new Date()): Promise<"valid" | "expired"> {
  if (!token) return "expired";
  const [row] = await db.select({ id: signInLinks.id }).from(signInLinks).where(and(eq(signInLinks.tokenHash, hashToken(token)), usable(now), activeUser));
  return row ? "valid" : "expired";
}

export async function redeemSignInLink(db: AuthDb, token: string, now = new Date()): Promise<Redeemed> {
  if (!token) return { ok: false, error: "invalid" };
  // One statement, so two clicks can't both sign in.
  const [row] = await db
    .update(signInLinks)
    .set({ usedAt: now })
    .where(and(eq(signInLinks.tokenHash, hashToken(token)), usable(now), activeUser))
    .returning({ userId: signInLinks.userId, returnTo: signInLinks.returnTo });
  return row ? { ok: true, userId: row.userId, returnTo: safeReturnTo(row.returnTo) } : { ok: false, error: "expired" };
}

/** The 6-digit code from the email, typed on the device that asked for it. */
export async function redeemSignInCode(db: AuthDb, organizationId: string, email: string, code: string, now = new Date()): Promise<Redeemed> {
  const digits = normalizeCode(code);
  const [link] = await db
    .select({ id: signInLinks.id })
    .from(signInLinks)
    .innerJoin(users, eq(users.id, signInLinks.userId))
    .where(and(eq(users.organizationId, organizationId), eq(users.status, "active"), sql`lower(${users.email}) = ${normalizeEmail(email)}`, usableByCode(now)))
    .orderBy(desc(signInLinks.createdAt))
    .limit(1);
  if (!link) return { ok: false, error: "expired" };
  // Count the attempt before comparing, in the same statement that checks the limit: parallel
  // guesses each take one of the MAX_CODE_ATTEMPTS slots, and none get in once they are used up.
  const [slot] = await db
    .update(signInLinks)
    .set({ attempts: sql`${signInLinks.attempts} + 1` })
    .where(and(eq(signInLinks.id, link.id), usableByCode(now)))
    .returning({ codeHash: signInLinks.codeHash });
  if (!slot) return { ok: false, error: "expired" };
  if (digits.length !== 6 || !sameHash(hashToken(digits), slot.codeHash)) return { ok: false, error: "invalid" };
  const [row] = await db
    .update(signInLinks)
    .set({ usedAt: now })
    .where(and(eq(signInLinks.id, link.id), isNull(signInLinks.usedAt)))
    .returning({ userId: signInLinks.userId, returnTo: signInLinks.returnTo });
  return row ? { ok: true, userId: row.userId, returnTo: safeReturnTo(row.returnTo) } : { ok: false, error: "expired" };
}
