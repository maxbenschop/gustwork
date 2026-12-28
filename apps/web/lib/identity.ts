import "server-only";
import { readFileSync } from "node:fs";
import {
  IDP_LABELS,
  defaultRoleFor,
  groupsFromClaims,
  scimGroupNames,
  planChanges,
  planGroupSync,
  previewRules,
  resolveRole,
  type CustomRole,
  type GroupRule,
  type GroupsResult,
  type IdpKind,
  type MemberState,
  type AuditInput,
  type BuiltinRole,
  type PlanChange,
} from "@gustwork/core";
import { auditEvents, businessUnitAdmins, businessUnits, groupMappings, identityProviders, isHosted, roles, scimGroupMembers, scimGroups, teamMembers, teams, users } from "@gustwork/db";
import { googleDirectoryFromEnv, type GoogleDirectory } from "@gustwork/directory-google";
import { and, asc, desc, eq, inArray, isNotNull, ne, sql } from "drizzle-orm";
import { audit, auditAs, scimActor } from "./audit";
import { organization } from "./auth";
import { db } from "./db";

/*
 * Identity provider groups → teams, roles and business unit admins (docs/sign-in.md). The decisions live in
 * @gustwork/core (planGroupSync); this file reads and writes the database around them.
 */

export type Provider = typeof identityProviders.$inferSelect;
type Tx = Parameters<Parameters<typeof db.transaction>[0]>[0];

export const providerLabel = (p: Pick<Provider, "groupsFrom">) => IDP_LABELS[p.groupsFrom as IdpKind];

/** Who an event is by: the admin who changed a rule, or the person whose sign-in applied it. */
export interface Who {
  id: string;
  name: string;
  organizationId: string;
}

export async function listProviders() {
  const org = await organization();
  const [rows, rules] = await Promise.all([
    db.select().from(identityProviders).where(eq(identityProviders.organizationId, org.id)).orderBy(asc(identityProviders.createdAt)),
    db.select({ providerId: groupMappings.providerId }).from(groupMappings).where(eq(groupMappings.organizationId, org.id)),
  ]);
  return rows.map((p) => ({ ...p, rules: rules.filter((r) => r.providerId === p.id).length }));
}

export async function providerOf(orgId: string, providerId: string) {
  const [p] = await db.select().from(identityProviders).where(and(eq(identityProviders.id, providerId), eq(identityProviders.organizationId, orgId))).catch(() => []);
  return p ?? null;
}

/** Rules in order. Pass the transaction when reading rules it just wrote. */
export async function rulesOf(providerId: string, from: Tx | typeof db = db): Promise<GroupRule[]> {
  const rows = await from.select().from(groupMappings).where(eq(groupMappings.providerId, providerId)).orderBy(asc(groupMappings.position), asc(groupMappings.createdAt));
  return rows.map((r) => ({ id: r.id, group: r.group, teamId: r.teamId, role: r.role, unitId: r.unitId, lead: r.lead, position: r.position }));
}

export interface ManagedTeam {
  /** The provider's name, for "Managed by Okta". */
  name: string;
  providerId: string;
}

/** Teams whose membership follows an identity provider. A team is mapped by one provider at most. */
export async function managedTeams(orgId: string): Promise<Map<string, ManagedTeam>> {
  const rows = await db
    .select({ teamId: groupMappings.teamId, name: identityProviders.name, providerId: identityProviders.id })
    .from(groupMappings)
    .innerJoin(identityProviders, eq(groupMappings.providerId, identityProviders.id))
    .where(and(eq(identityProviders.organizationId, orgId), isNotNull(groupMappings.teamId)));
  return new Map(rows.flatMap((r) => (r.teamId ? [[r.teamId, { name: r.name, providerId: r.providerId }] as const] : [])));
}

/** Business units whose admins follow an identity provider (gustwork#219). A unit is mapped by one provider at most. */
export async function managedUnits(orgId: string, from: Tx | typeof db = db): Promise<Map<string, ManagedTeam>> {
  const rows = await from
    .select({ unitId: groupMappings.unitId, name: identityProviders.name, providerId: identityProviders.id })
    .from(groupMappings)
    .innerJoin(identityProviders, eq(groupMappings.providerId, identityProviders.id))
    .where(and(eq(identityProviders.organizationId, orgId), isNotNull(groupMappings.unitId)));
  return new Map(rows.flatMap((r) => (r.unitId ? [[r.unitId, { name: r.name, providerId: r.providerId }] as const] : [])));
}

/**
 * Teams with group mappings, for paths that would otherwise add people to one (invitations, the
 * invite link, join requests). Pass the transaction when inside one.
 */
export async function mappedTeamIds(from: Tx | typeof db, orgId: string): Promise<Set<string>> {
  const rows = await from.select({ teamId: groupMappings.teamId }).from(groupMappings).where(and(eq(groupMappings.organizationId, orgId), isNotNull(groupMappings.teamId)));
  return new Set(rows.flatMap((r) => (r.teamId ? [r.teamId] : [])));
}

/**
 * One directory per admin email for the life of the process, so its access token is reused across
 * sign-ins instead of a token exchange before each one. Keyed on the credentials too, so a changed
 * key takes effect.
 */
const directories = new Map<string, GoogleDirectory>();
function googleDirectory(adminEmail: string) {
  const env = process.env;
  const key = `${adminEmail}\n${env.GOOGLE_DIRECTORY_CREDENTIALS ?? ""}\n${env.GOOGLE_DIRECTORY_CREDENTIALS_PATH ?? ""}`;
  const cached = directories.get(key);
  if (cached) return cached;
  const directory = googleDirectoryFromEnv(env, (p) => readFileSync(p, "utf8"), adminEmail);
  if (directory) directories.set(key, directory);
  return directory;
}

/** The groups SCIM provisioning put this person in, for this provider: names and external ids. */
export async function scimGroupsOf(providerId: string, userId: string, from: Tx | typeof db = db): Promise<string[]> {
  const rows = await from
    .select({ displayName: scimGroups.displayName, externalId: scimGroups.externalId })
    .from(scimGroupMembers)
    .innerJoin(scimGroups, eq(scimGroups.id, scimGroupMembers.groupId))
    .where(and(eq(scimGroups.providerId, providerId), eq(scimGroupMembers.userId, userId)));
  return scimGroupNames(rows);
}

/**
 * Groups for a sign-in: from the token's claims or assertion's attributes, from the Directory API
 * for Google Workspace, or from what SCIM provisioning pushed.
 */
export async function groupsAtSignIn(provider: Provider, user: { id: string; email: string }, claims: Record<string, unknown>): Promise<GroupsResult> {
  if (provider.groupsFrom === "scim") return { ok: true, groups: await scimGroupsOf(provider.id, user.id) };
  const email = user.email.trim().toLowerCase();
  if (provider.groupsFrom !== "google") return groupsFromClaims(provider.groupsFrom as IdpKind, claims, provider.groupsClaim);
  // One service account for the whole install: hosted, it could read another customer's directory.
  if (isHosted()) return { ok: false, groups: [], reason: "Google Workspace groups aren't available on hosted Gustwork." };
  if (!provider.directoryAdminEmail) return { ok: false, groups: [], reason: "Set the Workspace admin email for the Directory API." };
  try {
    const directory = googleDirectory(provider.directoryAdminEmail);
    if (!directory) return { ok: false, groups: [], reason: "GOOGLE_DIRECTORY_CREDENTIALS is not set." };
    return { ok: true, groups: await directory.groupsFor(email) };
  } catch (e) {
    return { ok: false, groups: [], reason: `Couldn't read groups from Google: ${(e as Error).message}` };
  }
}

interface Names {
  team: (id: string) => string;
  unit: (id: string) => string;
  role: (key: string) => string;
}

async function names(orgId: string, from: Tx | typeof db = db): Promise<Names> {
  // Read here rather than through customRoles(), which needs a finished setup and a page request.
  // Sequential: `from` may be a transaction, which holds one connection.
  const teamRows = await from.select({ id: teams.id, name: teams.name }).from(teams).where(eq(teams.organizationId, orgId));
  const unitRows = await from.select({ id: businessUnits.id, name: businessUnits.name }).from(businessUnits).where(eq(businessUnits.organizationId, orgId));
  const roleRows = await from.select().from(roles).where(eq(roles.organizationId, orgId));
  const custom: CustomRole[] = roleRows.map((r) => ({ id: r.id, name: r.name, description: r.description, basedOn: r.basedOn as BuiltinRole, permissions: r.permissions }));
  const byId = new Map(teamRows.map((t) => [t.id, t.name]));
  const unitById = new Map(unitRows.map((u) => [u.id, u.name]));
  return { team: (id) => byId.get(id) ?? "a deleted team", unit: (id) => unitById.get(id) ?? "a deleted business unit", role: (key) => resolveRole(key, custom).name };
}

/** One audit log event per change, about the person it happened to. */
function eventFor(c: PlanChange, n: Names, provider: Provider, person: { id: string; name: string }, cause: string): AuditInput {
  const target = { type: "person", id: person.id, name: person.name };
  const data = { provider: provider.name, providerId: provider.id, cause };
  switch (c.action) {
    case "team.join":
      return { action: "sso.team_joined", target, data: { ...data, team: n.team(c.teamId!), teamId: c.teamId, lead: Boolean(c.lead) } };
    case "team.update":
      return { action: "sso.team_managed", target, data: { ...data, team: n.team(c.teamId!), teamId: c.teamId, lead: Boolean(c.lead) } };
    case "team.leave":
      return { action: "sso.team_left", target, data: { ...data, team: n.team(c.teamId!), teamId: c.teamId } };
    // `unitIds` lets the unit's own admins read these in the audit log (docs/audit-log.md).
    case "unit.admin_added":
      return { action: "sso.unit_admin_added", target, data: { ...data, unit: n.unit(c.unitId!), unitId: c.unitId, unitIds: [c.unitId] } };
    case "unit.admin_managed":
      return { action: "sso.unit_admin_managed", target, data: { ...data, unit: n.unit(c.unitId!), unitId: c.unitId, unitIds: [c.unitId] } };
    case "unit.admin_removed":
      return { action: "sso.unit_admin_removed", target, data: { ...data, unit: n.unit(c.unitId!), unitId: c.unitId, unitIds: [c.unitId] } };
    case "role.change":
      return { action: "sso.role_changed", target, changes: [{ field: "Role", before: n.role(c.from!), after: n.role(c.to!) }], data: { ...data, from: n.role(c.from!), to: n.role(c.to!) } };
  }
}

async function memberState(tx: Tx, user: { id: string; role: string; roleManagedBy: string | null }): Promise<MemberState> {
  // Sequential: a transaction holds one connection.
  const rows = await tx.select().from(teamMembers).where(eq(teamMembers.userId, user.id));
  const adminRows = await tx.select().from(businessUnitAdmins).where(eq(businessUnitAdmins.userId, user.id));
  return {
    role: user.role,
    roleManagedBy: user.roleManagedBy,
    teams: rows.map((m) => ({ teamId: m.teamId, lead: m.lead, managedBy: m.managedBy })),
    units: adminRows.map((a) => ({ unitId: a.unitId, managedBy: a.managedBy })),
  };
}

/** Applies the provider's rules to one person, given their groups, and audits every change. */
async function applyToUser(
  tx: Tx,
  ctx: { provider: Provider; rules: GroupRule[]; names: Names; actor: Who | null; cause: string; scim?: boolean },
  user: { id: string; name: string; email: string; organizationId: string; role: string; roleManagedBy: string | null },
  groups: readonly string[],
) {
  const { provider } = ctx;
  const member = await memberState(tx, user);
  const plan = planGroupSync({ providerId: provider.id, groups, rules: ctx.rules, member, defaultRole: defaultRoleFor(user.email, provider.domainRoles) });
  if (!plan.changed) return 0;
  let becameOwner = false;
  if (plan.role !== user.role || plan.roleManagedBy !== user.roleManagedBy) {
    // Never an owner, also when they were made one since `user` was read (gustwork#414).
    const [written] = await tx.update(users).set({ role: plan.role, roleManagedBy: plan.roleManagedBy }).where(and(eq(users.id, user.id), ne(users.role, "owner"))).returning({ id: users.id });
    becameOwner = !written;
  }
  // Two sign-ins at once may both add the same membership; the second one then has nothing to add.
  if (plan.join.length) await tx.insert(teamMembers).values(plan.join.map((j) => ({ teamId: j.teamId, userId: user.id, lead: j.lead, managedBy: provider.id }))).onConflictDoNothing();
  for (const u of plan.update) {
    await tx.update(teamMembers).set({ lead: u.lead, managedBy: provider.id }).where(and(eq(teamMembers.teamId, u.teamId), eq(teamMembers.userId, user.id)));
  }
  if (plan.leave.length) await tx.delete(teamMembers).where(and(eq(teamMembers.userId, user.id), inArray(teamMembers.teamId, plan.leave)));
  if (plan.adminOf.length) {
    await tx.insert(businessUnitAdmins).values(plan.adminOf.map((unitId) => ({ organizationId: user.organizationId, unitId, userId: user.id, managedBy: provider.id }))).onConflictDoNothing();
  }
  if (plan.adminManaged.length) {
    await tx.update(businessUnitAdmins).set({ managedBy: provider.id }).where(and(eq(businessUnitAdmins.userId, user.id), inArray(businessUnitAdmins.unitId, plan.adminManaged)));
  }
  if (plan.adminRemoved.length) await tx.delete(businessUnitAdmins).where(and(eq(businessUnitAdmins.userId, user.id), inArray(businessUnitAdmins.unitId, plan.adminRemoved)));
  const changes = planChanges(plan, member).filter((c) => !(becameOwner && c.action === "role.change"));
  // An admin's rule change is theirs; a sign-in's changes are the person's own, through SSO.
  for (const c of changes) {
    const event = eventFor(c, ctx.names, provider, user, ctx.cause);
    if (ctx.scim) await auditAs(provider.organizationId, scimActor(provider), event, "scim", tx);
    else await audit(ctx.actor ?? user, event, tx, ctx.actor ? "web" : "sso");
  }
  return changes.length;
}

/**
 * Called by the OIDC callback once the provider has verified the person and they matched an active
 * member. Records their groups and applies the provider's group mappings. Gustwork never creates
 * accounts at sign-in (people are invited), so this only changes existing members.
 */
export async function syncSignIn(provider: Provider, person: { id: string }, claims: Record<string, unknown>): Promise<GroupsResult> {
  const [user] = await db.select().from(users).where(and(eq(users.id, person.id), eq(users.organizationId, provider.organizationId)));
  if (!user) throw new Error("Unknown member");
  const groups = await groupsAtSignIn(provider, user, claims);
  const [rules, n] = await Promise.all([rulesOf(provider.id), names(provider.organizationId)]);
  await db.transaction(async (tx) => {
    await tx.update(users).set({ identityProviderId: provider.id, idpGroups: groups.groups, lastSignInAt: new Date() }).where(eq(users.id, user.id));
    if (!groups.ok && rules.length) {
      await audit(user, { action: "sso.groups_unreadable", target: { type: "person", id: user.id, name: user.name }, data: { provider: provider.name, providerId: provider.id, reason: groups.reason } }, tx, "sso");
    }
    await applyToUser(tx, { provider, rules, names: n, actor: null, cause: "sign-in" }, user, groups.groups);
  });
  return groups;
}

/**
 * After SCIM changed someone's groups (or created them), record their groups and apply the
 * provider's group mappings now: access follows the IdP without waiting for a sign-in. Only for a
 * provider whose groups come from SCIM; others keep reading groups at sign-in.
 */
export async function applyScimGroups(tx: Tx, provider: Provider, userIds: readonly string[]) {
  if (provider.groupsFrom !== "scim" || !userIds.length) return 0;
  const rules = await rulesOf(provider.id, tx);
  const n = await names(provider.organizationId, tx);
  const people = await tx.select().from(users).where(and(eq(users.organizationId, provider.organizationId), eq(users.status, "active"), inArray(users.id, [...new Set(userIds)])));
  let changes = 0;
  for (const u of people) {
    const groups = await scimGroupsOf(provider.id, u.id, tx);
    await tx.update(users).set({ identityProviderId: provider.id, idpGroups: groups }).where(eq(users.id, u.id));
    changes += await applyToUser(tx, { provider, rules, names: n, actor: null, cause: "SCIM", scim: true }, u, groups);
  }
  return changes;
}

/** People who signed in with this provider, with the groups it reported then. */
async function knownPeople(orgId: string, providerId: string, from: Tx | typeof db = db) {
  return from
    .select()
    .from(users)
    .where(and(eq(users.organizationId, orgId), eq(users.status, "active"), eq(users.identityProviderId, providerId), isNotNull(users.idpGroups)));
}

/**
 * After a rule changes, apply it right away to everyone whose groups we know from their last
 * sign-in, so removing a rule removes access now rather than at each person's next sign-in.
 */
export async function resyncProvider(tx: Tx, provider: Provider, actor: Who, cause: string) {
  // Sequential, on the transaction: it holds one connection.
  const rules = await rulesOf(provider.id, tx);
  const n = await names(provider.organizationId, tx);
  const people = await knownPeople(provider.organizationId, provider.id, tx);
  let changes = 0;
  for (const u of people) changes += await applyToUser(tx, { provider, rules, names: n, actor, cause }, u, u.idpGroups ?? []);
  return changes;
}

/** "These 14 people would join Payments": what a proposed set of rules would change now. */
export async function previewProvider(provider: Provider, nextRules: GroupRule[]) {
  const people = await knownPeople(provider.organizationId, provider.id);
  const ids = people.map((p) => p.id);
  const [memberships, adminRows] = ids.length
    ? await Promise.all([db.select().from(teamMembers).where(inArray(teamMembers.userId, ids)), db.select().from(businessUnitAdmins).where(inArray(businessUnitAdmins.userId, ids))])
    : [[], []];
  const preview = previewRules({
    providerId: provider.id,
    rules: nextRules,
    defaults: provider.domainRoles,
    people: people.map((p) => ({
      name: p.name,
      email: p.email,
      groups: p.idpGroups ?? [],
      member: {
        role: p.role,
        roleManagedBy: p.roleManagedBy,
        teams: memberships.filter((m) => m.userId === p.id).map((m) => ({ teamId: m.teamId, lead: m.lead, managedBy: m.managedBy })),
        units: adminRows.filter((a) => a.userId === p.id).map((a) => ({ unitId: a.unitId, managedBy: a.managedBy })),
      },
    })),
  });
  const known = new Set(ids);
  return { ...preview, known: people.length, unknown: await unknownMembers(provider, nextRules, known), unknownAdmins: await unknownAdmins(provider, nextRules, known) };
}

/**
 * People in a team these rules map whose groups we don't know yet (they haven't signed in with this
 * provider). Saving can't apply to them: they leave at their first sign-in with the provider, unless
 * an admin removes them by hand first. Memberships another provider manages are that provider's.
 */
async function unknownMembers(provider: Provider, rules: readonly GroupRule[], known: ReadonlySet<string>) {
  const mapped = [...new Set(rules.flatMap((r) => (r.teamId ? [r.teamId] : [])))];
  if (!mapped.length) return [];
  const rows = await db
    .select({ teamId: teamMembers.teamId, userId: users.id, name: users.name, managedBy: teamMembers.managedBy })
    .from(teamMembers)
    .innerJoin(users, eq(teamMembers.userId, users.id))
    .where(and(eq(users.organizationId, provider.organizationId), eq(users.status, "active"), inArray(teamMembers.teamId, mapped)));
  const byTeam = new Map<string, string[]>();
  for (const r of rows) {
    if (known.has(r.userId) || (r.managedBy && r.managedBy !== provider.id)) continue;
    byTeam.set(r.teamId, [...(byTeam.get(r.teamId) ?? []), r.name]);
  }
  return [...byTeam].map(([teamId, names]) => ({ teamId, names: names.sort((a, b) => a.localeCompare(b)) }));
}

/**
 * Admins of a unit these rules map whose groups we don't know yet. Like `unknownMembers`: they lose
 * the flag at their first sign-in with the provider unless they're in a mapped group.
 */
async function unknownAdmins(provider: Provider, rules: readonly GroupRule[], known: ReadonlySet<string>) {
  const mapped = [...new Set(rules.flatMap((r) => (r.unitId ? [r.unitId] : [])))];
  if (!mapped.length) return [];
  const rows = await db
    .select({ unitId: businessUnitAdmins.unitId, userId: users.id, name: users.name, managedBy: businessUnitAdmins.managedBy })
    .from(businessUnitAdmins)
    .innerJoin(users, eq(businessUnitAdmins.userId, users.id))
    .where(and(eq(users.organizationId, provider.organizationId), eq(users.status, "active"), inArray(businessUnitAdmins.unitId, mapped)));
  const byUnit = new Map<string, string[]>();
  for (const r of rows) {
    if (known.has(r.userId) || (r.managedBy && r.managedBy !== provider.id)) continue;
    byUnit.set(r.unitId, [...(byUnit.get(r.unitId) ?? []), r.name]);
  }
  return [...byUnit].map(([unitId, names]) => ({ unitId, names: names.sort((a, b) => a.localeCompare(b)) }));
}

/** Recent audit log events about this provider's group mappings, newest first. */
export async function auditFor(provider: Provider, limit = 30) {
  return db
    .select({ id: auditEvents.id, summary: auditEvents.summary, action: auditEvents.action, createdAt: auditEvents.createdAt, actorName: auditEvents.actorName })
    .from(auditEvents)
    .where(and(eq(auditEvents.organizationId, provider.organizationId), sql`${auditEvents.data}->>'providerId' = ${provider.id}`))
    .orderBy(desc(auditEvents.createdAt), desc(auditEvents.id))
    .limit(limit);
}
