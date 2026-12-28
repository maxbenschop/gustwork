import { isHosted } from "@gustwork/db";
import type { AuthDb } from "./db";
import { installOrganization, resolveOrganization } from "./install";
import { hashToken } from "./tokens";

/** What a request says about whose it is. */
export interface OrganizationRequest {
  /** The Host header. */
  host: string | null | undefined;
  /** The session cookie, when there is one. */
  sessionToken?: string | null;
}

/** `acme` for `acme.<domain>` (any port, any case); null for the bare domain, deeper names or anything else. */
export function hostSlug(host: string | null | undefined, domain: string | undefined): string | null {
  if (!host || !domain) return null;
  const name = host.trim().toLowerCase().replace(/:\d+$/, "").replace(/\.$/, "");
  const suffix = `.${domain.trim().toLowerCase().replace(/^\.+|\.+$/g, "")}`;
  if (!name.endsWith(suffix)) return null;
  const slug = name.slice(0, -suffix.length);
  return /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(slug) ? slug : null;
}

/**
 * Which organization a request is for (docs/hosted.md section 1); null when none.
 *
 * - Self-hosted: the install's only organization.
 * - Hosted (GUSTWORK_HOSTED=1): the one whose slug is the host name's first label under
 *   GUSTWORK_HOSTED_DOMAIN. With a session cookie, the session must belong to that organization
 *   too; when they disagree the request belongs to nobody, and every tenant query returns nothing.
 *
 * Looks only through the resolver, so `db` need not be scoped yet.
 */
const installOrgs = new WeakMap<AuthDb, string>();

export async function organizationFor(db: AuthDb, req: OrganizationRequest): Promise<string | null> {
  if (!isHosted()) {
    // A self-hosted install never gains a second organization: once there is one, it is the answer.
    const known = installOrgs.get(db);
    if (known) return known;
    const found = await installOrganization(db);
    if (found) installOrgs.set(db, found);
    return found;
  }
  const slug = hostSlug(req.host, process.env.GUSTWORK_HOSTED_DOMAIN);
  if (!slug) return null;
  const org = await resolveOrganization(db, "slug", slug);
  if (!org) return null;
  const token = req.sessionToken;
  if (token && token.length <= 200) {
    const sessionOrg = await resolveOrganization(db, "auth_session", hashToken(token));
    if (sessionOrg && sessionOrg !== org) return null;
  }
  return org;
}
