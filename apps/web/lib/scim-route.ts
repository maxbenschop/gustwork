import "server-only";
import { createHash, randomBytes } from "node:crypto";
import { resolveOrganization } from "@gustwork/auth";
import { SCIM_CONTENT_TYPE, ScimError, scimErrorBody } from "@gustwork/core";
import { identityProviders, isHosted, organizations, resolverDb, scimTokens, withOrganization } from "@gustwork/db";
import { and, eq, isNull } from "drizzle-orm";
import { db, requestOrganizationId } from "./db";
import { touchToken, type ScimContext } from "./scim";
import { baseUrl } from "./sign-in";

/**
 * SCIM tokens: "gustwork_scim_" + 43 characters, shown once. The prefix lets secret scanners
 * recognise a leaked one. Only the SHA-256 is stored.
 */
export const newScimToken = () => `gustwork_scim_${randomBytes(32).toString("base64url")}`;
export const hashScimToken = (token: string) => createHash("sha256").update(token).digest("hex");

const bearer = (req: Request) => /^Bearer\s+(gustwork_scim_[A-Za-z0-9_-]{40,})\s*$/.exec(req.headers.get("authorization") ?? "")?.[1] ?? null;

export const scimJson = (data: unknown, status = 200) => new Response(data === null ? null : JSON.stringify(data), { status, headers: { "content-type": `${SCIM_CONTENT_TYPE}; charset=utf-8`, "cache-control": "no-store" } });

const fail = (e: ScimError) => scimJson(scimErrorBody(e), e.status);

/** The JSON body; SCIM clients send application/scim+json, which `req.json()` reads all the same. */
export async function scimBody(req: Request): Promise<unknown> {
  const text = await req.text();
  if (text.length > 1_000_000) throw new ScimError(413, "The request body is too large.", "tooMany");
  try {
    return JSON.parse(text);
  } catch {
    throw new ScimError(400, "The request body must be JSON.", "invalidSyntax");
  }
}

/**
 * Wraps a /scim/v2 handler: authenticates the identity provider's bearer token, scopes the request
 * to the token's organization (on hosted, the address must be that organization's too), and turns
 * errors into SCIM error responses. The token belongs to one identity provider: its users and
 * groups are that provider's.
 */
export function scimRoute<C>(handler: (ctx: ScimContext, req: Request, params: C) => Promise<Response>) {
  return async (req: Request, route: { params: Promise<C> }) => {
    const unauthorized = new ScimError(401, "Missing or revoked SCIM token. Create one under Admin, Security in Gustwork.");
    try {
      const token = bearer(req);
      const hash = token ? hashScimToken(token) : null;
      const org = hash ? await resolveOrganization(resolverDb(), "scim_token", hash) : null;
      if (!org || (isHosted() && (await requestOrganizationId()) !== org)) return fail(unauthorized);
      return await withOrganization(org, async () => {
        const [row] = await db
          .select({ tokenId: scimTokens.id, provider: identityProviders, baseUrl: organizations.baseUrl })
          .from(scimTokens)
          .innerJoin(identityProviders, eq(identityProviders.id, scimTokens.providerId))
          .innerJoin(organizations, eq(organizations.id, scimTokens.organizationId))
          .where(and(eq(scimTokens.tokenHash, hash!), isNull(scimTokens.revokedAt)));
        if (!row) return fail(unauthorized);
        await touchToken(row.tokenId);
        const ctx: ScimContext = { provider: row.provider, tokenId: row.tokenId, base: await baseUrl({ baseUrl: row.baseUrl }) };
        return await handler(ctx, req, await route.params);
      });
    } catch (e) {
      if (e instanceof ScimError) return fail(e);
      console.error("[scim]", e);
      return fail(new ScimError(500, "Something went wrong on the Gustwork server."));
    }
  };
}
