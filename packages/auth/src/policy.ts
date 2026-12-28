/** Sign-in rules in one place. Pure functions, so they are easy to test and to read. */

export const DEFAULT_SESSION_DAYS = 14;
/** No session outlives this, however active it is. */
export const MAX_SESSION_DAYS = 30;
export const SIGN_IN_LINK_MINUTES = 15;
export const SETUP_CODE_HOURS = 24;
/** Codes tried (right or wrong) before the code that came with a link stops working. The link itself keeps working. */
export const MAX_CODE_ATTEMPTS = 5;
/** Sign-in links one person can be sent per hour, at most one a minute. */
export const LINKS_PER_HOUR = 10;
/** Of those, how many one client address can ask for: a stranger can't use up all of someone's links. */
export const LINKS_PER_HOUR_PER_ADDRESS = 5;
/** Wrong codes a minute from one client address, and from all of them together (`wrongCodeLimit`). */
export const WRONG_CODES_PER_MINUTE = 10;
export const WRONG_CODES_PER_MINUTE_TOTAL = 100;
/** lastActiveAt is written at most this often, so browsing doesn't write on every request. */
export const TOUCH_AFTER_MS = 5 * 60_000;

const DAY = 86_400_000;

export function clampSessionDays(days: number): number {
  if (!Number.isFinite(days)) return DEFAULT_SESSION_DAYS;
  return Math.min(MAX_SESSION_DAYS, Math.max(1, Math.round(days)));
}

/**
 * A session ends after `idleDays` without activity, at its absolute expiry, or `maxDays` after it
 * started (the organization's "sign in again every" setting, never more than MAX_SESSION_DAYS).
 */
export function sessionAlive(s: { lastActiveAt: Date; expiresAt: Date; createdAt?: Date }, idleDays: number, now = new Date(), maxDays = MAX_SESSION_DAYS): boolean {
  if (s.createdAt && now.getTime() - s.createdAt.getTime() >= clampSessionDays(maxDays) * DAY) return false;
  return now < s.expiresAt && now.getTime() - s.lastActiveAt.getTime() < clampSessionDays(idleDays) * DAY;
}

export const sessionExpiry = (now = new Date()) => new Date(now.getTime() + MAX_SESSION_DAYS * DAY);

const PROBE_ORIGIN = "https://return-to.gustwork.invalid";

/**
 * Where to go after signing in: only a path on this site, or "/".
 *
 * Two layers, because URL parsers are forgiving: they drop tabs and newlines and treat "\" as
 * "/", so "/\t/evil.com" and "/\\evil.com" both become "//evil.com", another host.
 * 1. Refuse anything with a control character, whitespace or a backslash outright.
 * 2. Resolve what's left against a fixed origin; if the origin changes, it pointed elsewhere.
 * 3. Rebuild it from the parsed URL and check that resolving the result again lands on the same
 *    URL, so normalising ("/..//evil.com") can't create a new "//host".
 */
export function safeReturnTo(value: unknown): string {
  if (typeof value !== "string" || !value.startsWith("/") || value.length > 2000) return "/";
  if (/[\u0000-\u001F\u007F\s\\]/.test(value)) return "/";
  let url: URL;
  try {
    url = new URL(value, PROBE_ORIGIN);
  } catch {
    return "/";
  }
  if (url.origin !== PROBE_ORIGIN) return "/";
  const path = `${url.pathname}${url.search}${url.hash}`;
  // Normalising can itself produce "//host" ("/..//evil.com" → "//evil.com"). Only a path that
  // resolves to itself on this origin is safe to hand to redirect().
  if (path.startsWith("//") || new URL(path, PROBE_ORIGIN).href !== url.href) return "/";
  return path;
}

/** "https://gustwork.acme.internal/" → "https://gustwork.acme.internal". Null when it isn't an http(s) URL. */
export function normalizeBaseUrl(value: string): string | null {
  try {
    const u = new URL(value.trim());
    if (u.protocol !== "http:" && u.protocol !== "https:") return null;
    return `${u.protocol}//${u.host}${u.pathname.replace(/\/+$/, "")}`;
  } catch {
    return null;
  }
}
