import { authSessions, organizations, users } from "@gustwork/db";
import { and, desc, eq, ne } from "drizzle-orm";
import type { AuthDb } from "./db";
import { sessionAlive, sessionExpiry, TOUCH_AFTER_MS } from "./policy";
import { hashToken, randomToken } from "./tokens";

export const SESSION_COOKIE = "gustwork_session";

export interface SessionMeta {
  userAgent?: string | null;
  ip?: string | null;
  /** How the person signed in: "oidc", "saml", "email_link", "break_glass"... */
  method?: string | null;
}

/** Signs a person in on one browser. Returns the cookie value; only its hash is stored. */
export async function createSession(db: AuthDb, userId: string, meta: SessionMeta = {}, now = new Date()) {
  const token = randomToken();
  const [row] = await db
    .insert(authSessions)
    .values({ userId, tokenHash: hashToken(token), userAgent: meta.userAgent?.slice(0, 400) ?? null, ip: meta.ip?.slice(0, 64) ?? null, method: meta.method ?? null, createdAt: now, lastActiveAt: now, expiresAt: sessionExpiry(now) })
    .returning({ id: authSessions.id, expiresAt: authSessions.expiresAt });
  return { token, sessionId: row!.id, expiresAt: row!.expiresAt };
}

export interface ValidSession {
  sessionId: string;
  userId: string;
  organizationId: string;
}

/** The session behind a cookie, or null. Ends sessions past their idle or absolute limit. */
export async function validateSession(db: AuthDb, token: string | undefined | null, now = new Date()): Promise<ValidSession | null> {
  if (!token || token.length > 200) return null;
  const [row] = await db
    .select({
      id: authSessions.id,
      userId: authSessions.userId,
      createdAt: authSessions.createdAt,
      lastActiveAt: authSessions.lastActiveAt,
      expiresAt: authSessions.expiresAt,
      organizationId: users.organizationId,
      status: users.status,
      sessionDays: organizations.sessionDays,
      sessionMaxDays: organizations.sessionMaxDays,
    })
    .from(authSessions)
    .innerJoin(users, eq(users.id, authSessions.userId))
    .innerJoin(organizations, eq(organizations.id, users.organizationId))
    .where(eq(authSessions.tokenHash, hashToken(token)));
  if (!row) return null;
  // Removed people are signed out: their sessions go on their next request.
  if (row.status !== "active") {
    await db.delete(authSessions).where(eq(authSessions.userId, row.userId));
    return null;
  }
  if (!sessionAlive(row, row.sessionDays, now, row.sessionMaxDays)) {
    await db.delete(authSessions).where(eq(authSessions.id, row.id));
    return null;
  }
  if (now.getTime() - row.lastActiveAt.getTime() > TOUCH_AFTER_MS) {
    await db.update(authSessions).set({ lastActiveAt: now }).where(eq(authSessions.id, row.id));
  }
  return { sessionId: row.id, userId: row.userId, organizationId: row.organizationId };
}

export async function listSessions(db: AuthDb, userId: string) {
  return db
    .select({ id: authSessions.id, userAgent: authSessions.userAgent, ip: authSessions.ip, createdAt: authSessions.createdAt, lastActiveAt: authSessions.lastActiveAt })
    .from(authSessions)
    .where(eq(authSessions.userId, userId))
    .orderBy(desc(authSessions.lastActiveAt));
}

/** Signs out one session, only if it belongs to this person. */
export async function revokeSession(db: AuthDb, userId: string, sessionId: string) {
  await db.delete(authSessions).where(and(eq(authSessions.id, sessionId), eq(authSessions.userId, userId)));
}

export async function revokeOtherSessions(db: AuthDb, userId: string, keepSessionId: string): Promise<number> {
  return (await db.delete(authSessions).where(and(eq(authSessions.userId, userId), ne(authSessions.id, keepSessionId))).returning({ id: authSessions.id })).length;
}

/** "Sign out everywhere": for a stolen laptop, or someone leaving. Returns how many sessions ended. */
export async function revokeAllSessions(db: AuthDb, userId: string): Promise<number> {
  return (await db.delete(authSessions).where(eq(authSessions.userId, userId)).returning({ id: authSessions.id })).length;
}

/** "Chrome on macOS" from a user agent. Good enough to recognise your own devices. */
export function describeDevice(userAgent: string | null | undefined): string {
  if (!userAgent) return "Unknown device";
  const ua = userAgent;
  const browser = /Edg\//.test(ua) ? "Edge" : /Firefox\//.test(ua) ? "Firefox" : /Chrome\//.test(ua) ? "Chrome" : /Safari\//.test(ua) ? "Safari" : /curl\//.test(ua) ? "curl" : "Browser";
  const os = /iPhone|iPad/.test(ua) ? "iOS" : /Android/.test(ua) ? "Android" : /Mac OS X/.test(ua) ? "macOS" : /Windows/.test(ua) ? "Windows" : /Linux/.test(ua) ? "Linux" : null;
  return os ? `${browser} on ${os}` : browser;
}
