import "server-only";
import {
  assertAllowed,
  check,
  checkAnywhere,
  checkIn,
  type AnyPermission,
  type AuditSource,
  type BuiltinRole,
  type CustomRole,
  type Decision,
  type Owner,
} from "@gustwork/core";
import { createSession, organizationRow, safeReturnTo, SESSION_COOKIE, ssoRequiredDomain, validateSession, type SessionMeta } from "@gustwork/auth";
import { roles, users } from "@gustwork/db";
import { and, asc, eq, inArray, sql } from "drizzle-orm";
import { cookies, headers } from "next/headers";
import { notFound, redirect } from "next/navigation";
import { cache } from "react";
import { loadActor, type CurrentUser } from "./actor";
import { audit, auditAs } from "./audit";
import { clientIpFrom, trustedProxies } from "./client-ip";
import { currentOrganizationId, db } from "./db";
import { isHosted } from "@gustwork/db";
import { cookieSecure } from "./sign-in";

/**
 * Who is using Gustwork right now: the person behind the session cookie (#3). proxy.ts already
 * turns away requests without a valid session; this checks again, so a page or action can never
 * run for nobody. In development (or with GUSTWORK_ALLOW_ACT_AS=1) a signed-in person can view
 * Gustwork as someone else to try roles out; that cookie is ignored in production.
 */
export const ACT_AS_COOKIE = "gustwork_act_as";
/** Never on hosted (a hosted process refuses to start with GUSTWORK_ALLOW_ACT_AS set at all). */
export const actAsAllowed = () => !isHosted() && (process.env.NODE_ENV !== "production" || process.env.GUSTWORK_ALLOW_ACT_AS === "1");

/** Set by proxy.ts: the path being requested, so sign-in can return there. */
export const PATH_HEADER = "x-gustwork-path";

export type { CurrentUser } from "./actor";

/**
 * The organization this request is for (lib/db.ts), once first-run setup has finished; otherwise
 * everything goes to /setup. On hosted there is no setup: an address with no organization is not found.
 */
export const organization = cache(async () => {
  const org = await organizationRow(db, await currentOrganizationId());
  if (!org?.setupCompletedAt) return isHosted() ? notFound() : redirect("/setup");
  return org;
});

/** The request's organization, whether or not setup has finished (sign-in and setup pages); null when none. */
export async function requestOrganization() {
  return organizationRow(db, await currentOrganizationId());
}

export const customRoles = cache(async (): Promise<CustomRole[]> => {
  const org = await organization();
  const rows = await db.select().from(roles).where(eq(roles.organizationId, org.id)).orderBy(asc(roles.name));
  return rows.map((r) => ({ id: r.id, name: r.name, description: r.description, basedOn: r.basedOn as BuiltinRole, permissions: r.permissions }));
});

async function toSignIn(): Promise<never> {
  const path = safeReturnTo((await headers()).get(PATH_HEADER));
  redirect(path === "/" ? "/sign-in" : `/sign-in?next=${encodeURIComponent(path)}`);
}

/**
 * The signed-in session, or a redirect to the sign-in page. Sessions of removed people don't
 * validate (validateSession checks users.status), so removal signs them out on their next request.
 */
export const currentSession = cache(async () => {
  const org = await organization();
  const session = await validateSession(db, (await cookies()).get(SESSION_COOKIE)?.value);
  if (!session || session.organizationId !== org.id) return toSignIn();
  return session;
});

async function resolveUserId(orgId: string): Promise<string> {
  const session = await currentSession();
  if (actAsAllowed()) {
    const chosen = (await cookies()).get(ACT_AS_COOKIE)?.value;
    if (chosen && chosen !== session.userId) {
      const [u] = await db.select({ id: users.id, org: users.organizationId, status: users.status }).from(users).where(eq(users.id, chosen)).catch(() => []);
      if (u && u.org === orgId && u.status === "active") return u.id;
    }
  }
  return session.userId;
}

/** Builds the actor for one active person from the database, or null if they aren't in the organization. */
export async function actorFor(userId: string): Promise<CurrentUser | null> {
  const org = await organization();
  return loadActor(org.id, userId, await customRoles());
}

/** The active person with this email address (case-insensitive), for matching Slack users. */
export async function actorByEmail(email: string): Promise<CurrentUser | null> {
  const org = await organization();
  const [u] = await db.select({ id: users.id }).from(users).where(sql`${users.organizationId} = ${org.id} and lower(${users.email}) = lower(${email})`).limit(1);
  return u ? actorFor(u.id) : null;
}

/** Builds the actor from the database on every request, so a role change applies from the next action. */
export const currentUser = cache(async (): Promise<CurrentUser> => {
  const org = await organization();
  const actor = await actorFor(await resolveUserId(org.id));
  if (!actor) return toSignIn();
  // "Last active" on the Members page: refreshed at most every five minutes, never blocking the request on failure.
  const [u] = await db.select({ lastActiveAt: users.lastActiveAt }).from(users).where(eq(users.id, actor.id));
  if (!u?.lastActiveAt || Date.now() - u.lastActiveAt.getTime() > 5 * 60_000) {
    await db.update(users).set({ lastActiveAt: new Date() }).where(eq(users.id, actor.id)).catch(() => {});
  }
  return actor;
});

/**
 * Refused attempts at these are written to the audit log (#9). Reading and commenting
 * are left out: refusing those is routine, not a signal.
 */
const SENSITIVE: ReadonlySet<AnyPermission> = new Set<AnyPermission>([
  "hand_off",
  "approve_plans",
  "cancel_runs",
  "cancel_any_run",
  "take_over_runs",
  "take_over_any_run",
  "manage_workspaces",
  "manage_models",
  "manage_environments",
  "manage_tools",
  "manage_blueprints",
  "manage_members",
  "manage_budgets",
  "view_audit_log",
  "manage_sign_in",
  "transfer_ownership",
  "manage_organization",
]);

/** Throws a ForbiddenError when `decision` refuses, after recording the attempt if `permission` is sensitive. */
export async function enforce(actor: CurrentUser, decision: Decision, permission: AnyPermission, source: AuditSource = "web"): Promise<void> {
  if (decision.allowed) return;
  if (SENSITIVE.has(permission)) {
    // Recording must never turn a refusal into a different error.
    await audit(actor, { action: "access.denied", data: { permission, reason: decision.reason } }, undefined, source).catch((e) => console.error("[audit] could not record a refusal", e));
  }
  assertAllowed(decision);
}

/** Server-side check for actions: returns the actor, or throws a ForbiddenError with a readable reason. */
export async function authorize(permission: AnyPermission): Promise<CurrentUser> {
  const actor = await currentUser();
  await enforce(actor, check(actor, permission), permission);
  return actor;
}

/**
 * For actions on something a business unit may own (docs/business-units.md): refuses at once
 * unless the role allows it or the person administers some unit. `enforceIn` must follow as
 * soon as the owner is known, before anything is written.
 */
export async function authorizeAnywhere(permission: AnyPermission): Promise<CurrentUser> {
  const actor = await currentUser();
  await enforce(actor, checkAnywhere(actor, permission), permission);
  return actor;
}

/** Refuses unless `actor` may use `permission` on what `owner` owns: by role, or as an admin of the unit that owns it. */
export async function enforceIn(actor: CurrentUser, permission: AnyPermission, owner: Owner): Promise<void> {
  await enforce(actor, checkIn(actor, permission, owner), permission);
}

/** `authorize`, for something whose owner is already known. */
export async function authorizeIn(permission: AnyPermission, owner: Owner): Promise<CurrentUser> {
  const actor = await currentUser();
  await enforceIn(actor, permission, owner);
  return actor;
}

/** People to ask for access: up to two admins or owners. */
export const adminNames = cache(async () => {
  const org = await organization();
  const rows = await db
    .select({ name: users.name })
    .from(users)
    .where(sql`${users.organizationId} = ${org.id} and ${users.status} = 'active' and ${inArray(users.role, ["owner", "admin"])}`)
    .orderBy(sql`case ${users.role} when 'admin' then 0 else 1 end`, asc(users.createdAt))
    .limit(2);
  return rows.map((r) => r.name);
});

/** The sentence a disabled control shows: "Viewers can't start sessions. Ask an admin: Sam Lee." */
export function explainDenial(decision: Decision, admins: string[]): string {
  return admins.length ? `${decision.reason} Ask an admin: ${admins.join(" or ")}.` : decision.reason;
}

/** For pages: null when allowed, otherwise the reason to show next to the disabled control. */
export async function denial(permission: AnyPermission): Promise<string | null> {
  const d = check(await currentUser(), permission);
  return d.allowed ? null : explainDenial(d, await adminNames());
}

/** `denial`, for pages a business unit's admin may open too (Usage): null when the role allows it or they administer a unit. */
export async function denialAnywhere(permission: AnyPermission): Promise<string | null> {
  const d = checkAnywhere(await currentUser(), permission);
  return d.allowed ? null : explainDenial(d, await adminNames());
}

/** `denial`, for something a business unit may own: null for the unit's admins too. */
export async function denialIn(permission: AnyPermission, owner: Owner): Promise<string | null> {
  const d = checkIn(await currentUser(), permission, owner);
  return d.allowed ? null : explainDenial(d, await adminNames());
}

/** The client address for the session list, only from trusted proxies (GUSTWORK_TRUSTED_PROXIES), as in the audit log. */
async function requestMeta(): Promise<SessionMeta> {
  const h = await headers();
  return { userAgent: h.get("user-agent"), ip: clientIpFrom((n) => h.get(n), trustedProxies(process.env.GUSTWORK_TRUSTED_PROXIES)) };
}

export type SignInMethod = "setup" | "email_link" | "email_code" | "cli_link" | "invite" | "oidc" | "saml" | "passkey" | "github";

/**
 * Sign-ins that don't come from the organization's identity provider: email, a passkey or GitHub.
 * A domain that requires SSO refuses them (docs/sign-in.md), so leaving the company still ends access.
 */
const NOT_SSO_METHODS: ReadonlySet<SignInMethod> = new Set(["email_link", "email_code", "cli_link", "invite", "passkey", "github"]);

/** Refused because the person's email domain requires single sign-on. The message is for them. */
export class SsoRequiredError extends Error {
  constructor(readonly domain: string) {
    super(`People at ${domain} sign in with single sign-on. Use the "Continue with" button on the sign-in page.`);
  }
}

/**
 * Whether a sign-in that isn't SSO (email, passkey, GitHub) may go ahead. A verified domain with
 * "Require SSO" refuses it, except for owners: theirs is the break-glass sign-in, for when the
 * identity provider is down or misconfigured, and it is audited. Returns the method to record on the session.
 */
async function ssoGate(user: { id: string; name: string; organizationId: string }, method: SignInMethod): Promise<string> {
  if (!NOT_SSO_METHODS.has(method)) return method;
  const [u] = await db.select({ email: users.email, role: users.role }).from(users).where(eq(users.id, user.id));
  const domain = u ? await ssoRequiredDomain(db, user.organizationId, u.email) : null;
  if (!domain) return method;
  if (u!.role === "owner") {
    await audit(user, { action: "sign_in.break_glass", target: { type: "person", id: user.id, name: user.name }, data: { method, domain } });
    return "break_glass";
  }
  await auditAs(user.organizationId, { id: user.id, name: user.name, kind: "person" }, { action: "sign_in.sso_required", target: { type: "person", id: user.id, name: user.name }, data: { method, domain } }).catch(() => {});
  throw new SsoRequiredError(domain);
}

/**
 * Signs a person in on this browser: a new session, its cookie, and a "Signed in" audit event.
 * Only from server actions and route handlers (it sets a cookie). Throws SsoRequiredError for a
 * sign-in other than SSO that the person's domain refuses.
 */
export async function signInBrowser(user: { id: string; name: string; organizationId: string }, org: { baseUrl: string | null } | null, method: SignInMethod, provider?: string) {
  const recorded = await ssoGate(user, method);
  const meta = await requestMeta();
  const { token, expiresAt } = await createSession(db, user.id, { ...meta, method: recorded });
  const jar = await cookies();
  jar.set(SESSION_COOKIE, token, { httpOnly: true, sameSite: "lax", secure: await cookieSecure(org), path: "/", expires: expiresAt });
  jar.delete(ACT_AS_COOKIE);
  await audit(user, { action: "sign_in.succeeded", data: { method, ...(provider ? { provider } : {}) } }, undefined, method === "oidc" || method === "saml" ? "sso" : "web").catch((e) => console.error("[audit] could not record a sign-in", e));
}

/** The person a session or link resolved to, for audit events. Null when they are no longer an active member. */
export async function activeMember(userId: string) {
  const [u] = await db.select({ id: users.id, name: users.name, email: users.email, organizationId: users.organizationId }).from(users).where(and(eq(users.id, userId), eq(users.status, "active")));
  return u ?? null;
}
