import { deviceCodes, users } from "@gustwork/db";
import { and, eq } from "drizzle-orm";
import { body, json, publicApi } from "@/lib/api";
import { db } from "@/lib/db";
import { DEFAULT_ACCESS, DEFAULT_TOKEN_DAYS, scopesFor, TOKEN_SCOPES, type TokenScope } from "@/lib/token-scopes";
import { createApiToken, hashToken } from "@/lib/tokens";

/**
 * Step 2 of `gustwork login`: the CLI polls with its device code until the person approves
 * or cancels. Errors follow RFC 8628 (authorization_pending, access_denied, expired_token).
 */
export const POST = publicApi(async (req) => {
  const b = await body<{ device_code: string }>(req);
  if (typeof b.device_code !== "string" || !b.device_code) return json({ error: "invalid_request", message: "device_code is required." }, 400);
  const [row] = await db.select().from(deviceCodes).where(eq(deviceCodes.deviceCodeHash, hashToken(b.device_code)));
  if (!row || row.status === "consumed") return json({ error: "invalid_grant", message: "This login code isn't valid. Run gustwork login again." }, 400);
  if (row.expiresAt.getTime() < Date.now()) return json({ error: "expired_token", message: "The login code expired. Run gustwork login again." }, 400);
  if (row.status === "denied") return json({ error: "access_denied", message: "Login was cancelled in the browser." }, 400);
  if (row.status === "pending" || !row.userId) return json({ error: "authorization_pending", message: "Waiting for you to authorize the CLI in the browser." }, 400);
  // Hand out the token once: only the request that flips approved → consumed gets it.
  const claimed = await db
    .update(deviceCodes)
    .set({ status: "consumed" })
    .where(and(eq(deviceCodes.id, row.id), eq(deviceCodes.status, "approved")))
    .returning({ id: deviceCodes.id });
  if (!claimed.length) return json({ error: "invalid_grant", message: "This login code was already used. Run gustwork login again." }, 400);
  const [u] = await db.select().from(users).where(eq(users.id, row.userId));
  // A login approved by the previous release has no choices saved: it gets the defaults.
  const scopes = row.scopes?.filter((x): x is TokenScope => (TOKEN_SCOPES as readonly string[]).includes(x)) ?? scopesFor(DEFAULT_ACCESS);
  const { token, expiresAt } = await createApiToken(row.userId, row.clientName, { scopes, days: row.tokenDays ?? DEFAULT_TOKEN_DAYS });
  return json({ token, expires_at: expiresAt.toISOString(), scopes, user: { id: u?.id, name: u?.name, email: u?.email } });
});
