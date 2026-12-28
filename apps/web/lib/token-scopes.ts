/**
 * What a CLI token may do (docs/integrations.md, "Command line"). Scopes only narrow a token: what
 * it can then do is still checked against its person's role on every request.
 *
 * - read: GET requests outside /api/v1/admin.
 * - write: everything else outside /api/v1/admin (start sessions, hand off, answer, cancel...).
 * - admin: /api/v1/admin (configuration as code), reading and writing.
 */
export const TOKEN_SCOPES = ["read", "write", "admin"] as const;
export type TokenScope = (typeof TOKEN_SCOPES)[number];

/** The choices on the Authorize CLI page, each a set of scopes. */
export const ACCESS_LEVELS = [
  { id: "read", label: "Read only", scopes: ["read"] },
  { id: "write", label: "Read and write", scopes: ["read", "write"] },
  { id: "admin", label: "Read, write and admin", scopes: ["read", "write", "admin"] },
] as const satisfies readonly { id: string; label: string; scopes: readonly TokenScope[] }[];
export type AccessLevel = (typeof ACCESS_LEVELS)[number]["id"];
export const DEFAULT_ACCESS: AccessLevel = "write";

export const TOKEN_DAY_OPTIONS = [7, 30, 90, 365] as const;
export const DEFAULT_TOKEN_DAYS = 90;

export function scopesFor(level: string): TokenScope[] {
  const l = ACCESS_LEVELS.find((a) => a.id === level);
  if (!l) throw new Error("Choose what the CLI may do.");
  return [...l.scopes];
}

export function tokenDays(value: string | number | null | undefined): number {
  const n = Number(value);
  if (!(TOKEN_DAY_OPTIONS as readonly number[]).includes(n)) throw new Error("Choose when the sign-in expires.");
  return n;
}

/** The scope a request to `/api/v1/...` needs. */
export function requiredScope(method: string, pathname: string): TokenScope {
  if (/^\/api\/v1\/admin(\/|$)/.test(pathname)) return "admin";
  return method === "GET" || method === "HEAD" ? "read" : "write";
}

/** Null scopes: a token made before scopes existed, which may do what its person's role allows. */
export const tokenAllows = (scopes: readonly string[] | null, needed: TokenScope) => scopes === null || scopes.includes(needed);

/** "Read and write", for a token's scopes; "Full access" for an older token without any. */
export function accessLabel(scopes: readonly string[] | null): string {
  if (scopes === null) return "Full access";
  const level = [...ACCESS_LEVELS].reverse().find((a) => a.scopes.every((s) => scopes.includes(s)));
  return level?.label ?? (scopes.join(", ") || "None");
}

/**
 * Whether a token has expired. `legacyUntil` is the organization's cut-off for tokens made before
 * tokens expired (`expiresAt` null); without one those keep working.
 */
export function tokenExpired(token: { expiresAt: Date | null }, legacyUntil: Date | null, now = new Date()): boolean {
  if (token.expiresAt) return token.expiresAt.getTime() <= now.getTime();
  return !!legacyUntil && legacyUntil.getTime() <= now.getTime();
}
