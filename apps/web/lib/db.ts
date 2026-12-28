import "server-only";
import { organizationFor, SESSION_COOKIE } from "@gustwork/auth";
import { contextDb, explicitOrganization, resolverDb, type Db } from "@gustwork/db";
import { cookies, headers } from "next/headers";

/**
 * The web app's database handle, scoped to the organization of the request being served
 * (docs/hosted.md section 1). Every connection it takes from the pool is set to that
 * organization first, and row-level security does the rest: a query that forgets its
 * `where organization_id = …` still sees only this organization's rows. Code that has to
 * act for a known organization outside a request's own (a webhook, the CLI API with a token)
 * wraps itself in `withOrganization` from @gustwork/db, which takes precedence.
 */

const perRequest = new WeakMap<object, Promise<string | null>>();

/** The organization this request is for (`organizationFor`), looked up once per request. */
export async function requestOrganizationId(): Promise<string | null> {
  let h: Headers;
  try {
    h = await headers();
  } catch {
    // Not in a request (start-up): the install's only organization on a self-hosted install, nobody on hosted.
    return organizationFor(resolverDb(), { host: null });
  }
  let found = perRequest.get(h);
  if (!found) {
    found = (async () => organizationFor(resolverDb(), { host: h.get("host"), sessionToken: (await cookies()).get(SESSION_COOKIE)?.value }))();
    perRequest.set(h, found);
    found.catch(() => perRequest.delete(h));
  }
  return found;
}

/** The organization the code running now works for: one set by `withOrganization`, else the request's. */
export async function currentOrganizationId(): Promise<string | null> {
  const set = explicitOrganization();
  return set === undefined ? requestOrganizationId() : set;
}

const g = globalThis as unknown as { __gustworkRequestDb?: Db };
export const db: Db = g.__gustworkRequestDb ?? (g.__gustworkRequestDb = contextDb(requestOrganizationId));
