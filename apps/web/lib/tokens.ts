import "server-only";
import { createHash, randomBytes } from "node:crypto";
import { apiTokens, deviceCodes } from "@gustwork/db";
import { and, eq, isNull } from "drizzle-orm";
import { actorFor, organization, type CurrentUser } from "./auth";
import { db } from "./db";
import { DEFAULT_TOKEN_DAYS, requiredScope, tokenAllows, tokenExpired, type TokenScope } from "./token-scopes";

/**
 * "gustwork_" + 43 characters. The prefix lets secret scanners (ours included) recognise a leaked token.
 */
export const newToken = () => `gustwork_${randomBytes(32).toString("base64url")}`;
export const hashToken = (token: string) => createHash("sha256").update(token).digest("hex");

const DAY_MS = 24 * 60 * 60 * 1000;

/** A new CLI token. Every new token expires and carries scopes (docs/integrations.md, "Command line"). */
export async function createApiToken(userId: string, name: string, opts: { scopes: TokenScope[]; days?: number }): Promise<{ token: string; expiresAt: Date }> {
  const token = newToken();
  const expiresAt = new Date(Date.now() + (opts.days ?? DEFAULT_TOKEN_DAYS) * DAY_MS);
  await db.insert(apiTokens).values({ userId, name: name.slice(0, 100), tokenHash: hashToken(token), scopes: opts.scopes, expiresAt });
  return { token, expiresAt };
}

/**
 * The token in an `Authorization: Bearer gustwork_...` header, or null. A cut-off or mistyped
 * service account token is returned too, so api() refuses it as one instead of suggesting
 * `gustwork login` to a deploy system.
 */
export function bearerToken(req: Request): string | null {
  return /^Bearer\s+(gustwork_(?:svc_\S*|[A-Za-z0-9_-]{40,}))\s*$/.exec(req.headers.get("authorization") ?? "")?.[1] ?? null;
}

export type TokenAuth = { actor: CurrentUser } | { refused: "unauthorized" | "expired" | "scope"; needed?: TokenScope };

/**
 * The person an `Authorization: Bearer gustwork_...` header acts for, or why the token is refused:
 * unknown or revoked, expired (its own expiry, or the organization's cut-off for older tokens without
 * one), or lacking the scope this request needs. Only a token that is let through is marked used.
 */
export async function authenticateRequest(req: Request): Promise<TokenAuth> {
  const token = bearerToken(req);
  if (!token) return { refused: "unauthorized" };
  const [row] = await db
    .select({ id: apiTokens.id, userId: apiTokens.userId, expiresAt: apiTokens.expiresAt, scopes: apiTokens.scopes })
    .from(apiTokens)
    .where(and(eq(apiTokens.tokenHash, hashToken(token)), isNull(apiTokens.revokedAt)));
  if (!row) return { refused: "unauthorized" };
  const org = await organization();
  if (tokenExpired(row, org.legacyTokensUntil)) return { refused: "expired" };
  const needed = requiredScope(req.method, new URL(req.url).pathname);
  if (!tokenAllows(row.scopes, needed)) return { refused: "scope", needed };
  const actor = await actorFor(row.userId);
  if (!actor) return { refused: "unauthorized" };
  await db.update(apiTokens).set({ lastUsedAt: new Date() }).where(eq(apiTokens.id, row.id));
  return { actor };
}

type Tx = Parameters<Parameters<typeof db.transaction>[0]>[0];

/**
 * Signs out someone's CLI: revokes their live tokens and drops their logins approved but not yet
 * picked up. Returns how many.
 */
export async function revokeCliAccess(tx: Tx | typeof db, userId: string, now = new Date()): Promise<number> {
  const tokens = await tx.update(apiTokens).set({ revokedAt: now }).where(and(eq(apiTokens.userId, userId), isNull(apiTokens.revokedAt))).returning({ id: apiTokens.id });
  const devices = await tx.delete(deviceCodes).where(eq(deviceCodes.userId, userId)).returning({ id: deviceCodes.id });
  return tokens.length + devices.length;
}
