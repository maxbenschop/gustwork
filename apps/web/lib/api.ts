import "server-only";
import { ConfigError, ForbiddenError } from "@gustwork/core";
import { resolveOrganization } from "@gustwork/auth";
import { isHosted, organizations, resolverDb, withOrganization } from "@gustwork/db";
import { eq } from "drizzle-orm";
import { currentOrganizationId, db, requestOrganizationId } from "./db";
import { UserError } from "./result";
import { authenticateRequest, bearerToken, hashToken } from "./tokens";
import type { CurrentUser } from "./auth";
import { authenticateServiceToken, markServiceTokenUsed, type ServiceCaller } from "./service-accounts";
import { isServiceToken, scopeLabel, SERVICE_SCOPES, type ServiceScope } from "./service-scopes";

/** An error with an HTTP status and a sentence the CLI prints as is. */
export class ApiError extends Error {
  constructor(
    readonly status: number,
    message: string,
    readonly code = "error",
  ) {
    super(message);
  }
}

export const json = (data: unknown, status = 200) => Response.json(data, { status, headers: { "cache-control": "no-store" } });

const toResponse = (err: unknown) => {
  if (err instanceof ApiError) return json({ error: err.code, message: err.message }, err.status);
  if (err instanceof ForbiddenError) return json({ error: "forbidden", message: err.message }, 403);
  // Written for the person who made the mistake ("This branch doesn't exist on GitHub."): the CLI prints it as is.
  if (err instanceof UserError) return json({ error: "invalid", message: err.message, ...(err.field ? { field: err.field } : {}) }, 400);
  if (err instanceof ConfigError) return json({ error: "invalid_config", message: err.message, problems: err.problems }, 422);
  const message = err instanceof Error ? err.message : String(err);
  if (/not found/i.test(message)) return json({ error: "not_found", message }, 404);
  if (/required|empty|must|already answered|No models|No enabled provider/i.test(message)) return json({ error: "invalid", message }, 400);
  console.error("[api]", err);
  return json({ error: "internal", message: "Something went wrong on the Gustwork server." }, 500);
};

/** A route's handler for service account tokens, and the scope a token's account needs for it. */
export interface ServiceRoute<C> {
  scope: ServiceScope;
  handler: (caller: ServiceCaller, req: Request, ctx: C) => Promise<Response>;
}

const scopeList = () => SERVICE_SCOPES.map((s) => `${s.id} (${s.route})`).join(", ");

/**
 * Wraps a CLI API handler: authenticates the bearer token (refusing a revoked or expired one, or
 * one without the scope the request needs: lib/token-scopes.ts) and turns errors into JSON. The
 * request runs for the token's organization (found from the token's own row); on hosted the
 * address it was sent to must be that organization's too.
 *
 * A service account token ("gustwork_svc_...", lib/service-accounts.ts) is accepted only where the
 * route passes `service`, and only when its account holds that scope. Scopes are checked first and
 * there is no role behind them: such a token never acts as a person.
 */
export function api<C>(handler: (actor: CurrentUser, req: Request, ctx: C) => Promise<Response>, service?: ServiceRoute<C>) {
  return async (req: Request, ctx: C) => {
    try {
      const unauthorized = new ApiError(401, "Not logged in. Run gustwork login.", "unauthorized");
      const token = bearerToken(req);
      if (token && isServiceToken(token)) return await serviceRequest(token, req, ctx, service);
      const org = token ? await resolveOrganization(resolverDb(), "api_token", hashToken(token)) : null;
      if (!org || (isHosted() && (await requestOrganizationId()) !== org)) throw unauthorized;
      return await withOrganization(org, async () => {
        const auth = await authenticateRequest(req);
        if ("actor" in auth) return await handler(auth.actor, req, ctx);
        if (auth.refused === "expired") throw new ApiError(401, "Your CLI sign-in expired. Run gustwork login.", "token_expired");
        if (auth.refused === "scope") throw new ApiError(403, `This CLI sign-in can't do that: it needs ${auth.needed} access. Run gustwork login and choose ${auth.needed === "admin" ? "Read, write and admin" : "Read and write"}.`, "insufficient_scope");
        throw unauthorized;
      });
    } catch (err) {
      return toResponse(err);
    }
  };
}

async function serviceRequest<C>(token: string, req: Request, ctx: C, service: ServiceRoute<C> | undefined): Promise<Response> {
  const unauthorized = new ApiError(401, "This service account token isn't valid: it may be revoked, mistyped, or from another Gustwork. Create or rotate one under Settings > People > Service accounts.", "unauthorized");
  const org = await resolveOrganization(resolverDb(), "service_token", hashToken(token));
  if (!org || (isHosted() && (await requestOrganizationId()) !== org)) throw unauthorized;
  return withOrganization(org, async () => {
    const auth = await authenticateServiceToken(token);
    if ("refused" in auth) {
      if (auth.refused === "expired") throw new ApiError(401, "This service account token expired. Rotate it or create a new one under People > Service accounts.", "token_expired");
      if (auth.refused === "disabled") throw new ApiError(401, "This service account is disabled.", "account_disabled");
      throw unauthorized;
    }
    if (!service) throw new ApiError(403, `Service accounts can't call this. Their tokens work only with ${scopeList()}.`, "insufficient_scope");
    if (!auth.caller.scopes.includes(service.scope)) {
      throw new ApiError(403, `The service account ${auth.caller.name} can't do that: it needs the ${service.scope} scope (${scopeLabel(service.scope)}).`, "insufficient_scope");
    }
    await markServiceTokenUsed(auth.caller.tokenId);
    return service.handler(auth.caller, req, ctx);
  });
}

/** Wraps an unauthenticated handler (device login) with the same error handling. */
export function publicApi<C>(handler: (req: Request, ctx: C) => Promise<Response>) {
  return async (req: Request, ctx: C) => {
    try {
      return await handler(req, ctx);
    } catch (err) {
      return toResponse(err);
    }
  };
}

export async function body<T extends Record<string, unknown>>(req: Request): Promise<Partial<T>> {
  try {
    const b = await req.json();
    return b && typeof b === "object" ? (b as Partial<T>) : {};
  } catch {
    throw new ApiError(400, "The request body must be JSON.", "invalid");
  }
}

/**
 * The public URL of this install, for links in Slack and the CLI: the one set in first-run setup
 * (or Settings > Security), else GUSTWORK_URL, else the address the request came to.
 */
export async function baseUrl(req?: Request): Promise<string> {
  const id = await currentOrganizationId();
  const [org] = id ? await db.select({ baseUrl: organizations.baseUrl }).from(organizations).where(eq(organizations.id, id)) : [];
  return (org?.baseUrl || process.env.GUSTWORK_URL || (req ? new URL(req.url).origin : "http://localhost:3000")).replace(/\/+$/, "");
}
