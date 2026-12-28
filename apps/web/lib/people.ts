import "server-only";
import { BUILTIN_ROLES, builtinRole, checkAssignRole, checkChangeMember, checkInvite, resolveRole, type Actor, type CustomRole, type Decision } from "@gustwork/core";
import { identityProviders, invitations, joinRequests, runs, teamMembers, teams, users, workspaces } from "@gustwork/db";
import { and, asc, count, desc, eq, inArray } from "drizzle-orm";
import { customRoles, organization } from "./auth";
import { db } from "./db";
import { inviteState } from "./invites";
import { unitInviteRules } from "./units";

export interface RoleOption {
  key: string;
  name: string;
  description: string;
  builtin: boolean;
  /** Why the current person can't hand this role out; null when they can. */
  denied: string | null;
}

/**
 * Roles for the invite dialog: what `actor` may invite people as (leads: Member or Viewer, into
 * their teams; a business unit's admins: what the organization lets units give, gustwork#222).
 */
export async function inviteRoleOptions(actor: Actor): Promise<RoleOption[]> {
  const [custom, rules] = await Promise.all([customRoles(), unitInviteRules()]);
  const teamsForCheck = actor.role.permissions.has("manage_members") ? [] : (actor.adminTeams ?? []).length ? actor.adminTeams! : actor.leads;
  const opt = (key: string, name: string, description: string, builtin: boolean): RoleOption => {
    const d = checkInvite(actor, resolveRole(key, custom), teamsForCheck, rules);
    return { key, name, description, builtin, denied: d.allowed ? null : d.reason };
  };
  return [
    ...BUILTIN_ROLES.map((r) => opt(r, builtinRole(r).label, builtinRole(r).description, true)),
    ...custom.map((r) => opt(r.id, r.name, r.description || `Custom role based on ${builtinRole(r.basedOn).label}`, false)),
  ];
}

/** Every role, built-in first, with whether `actor` may assign it. */
export async function roleOptions(actor: Actor): Promise<RoleOption[]> {
  const custom = await customRoles();
  const opt = (key: string, name: string, description: string, builtin: boolean): RoleOption => {
    const d = checkAssignRole(actor, resolveRole(key, custom));
    return { key, name, description, builtin, denied: d.allowed ? null : d.reason };
  };
  return [
    ...BUILTIN_ROLES.map((r) => opt(r, builtinRole(r).label, builtinRole(r).description, true)),
    ...custom.map((r) => opt(r.id, r.name, r.description || `Custom role based on ${builtinRole(r.basedOn).label}`, false)),
  ];
}

/** Identity provider names by id, for "Managed by Okta". */
async function providerNames(orgId: string) {
  const rows = await db.select({ id: identityProviders.id, name: identityProviders.name }).from(identityProviders).where(eq(identityProviders.organizationId, orgId));
  return new Map(rows.map((r) => [r.id, r.name]));
}

/** Everyone in the organization, removed people included (check `status`), with their teams. */
export async function people() {
  const org = await organization();
  const [rows, memberships, teamRows, custom, idps] = await Promise.all([
    db.select().from(users).where(eq(users.organizationId, org.id)).orderBy(asc(users.name)),
    db.select().from(teamMembers),
    db.select().from(teams).where(eq(teams.organizationId, org.id)).orderBy(asc(teams.name)),
    customRoles(),
    providerNames(org.id),
  ]);
  const teamName = new Map(teamRows.map((t) => [t.id, t.name]));
  const by = (id: string | null) => (id ? (idps.get(id) ?? null) : null);
  return rows.map((u) => ({
    ...u,
    roleName: resolveRole(u.role, custom).name,
    /** "Okta" when a group mapping set this person's role. */
    roleManagedByName: by(u.roleManagedBy),
    teams: memberships
      .filter((m) => m.userId === u.id && teamName.has(m.teamId))
      .map((m) => ({ id: m.teamId, name: teamName.get(m.teamId)!, lead: m.lead, managedBy: by(m.managedBy) })),
  }));
}

export type Person = Awaited<ReturnType<typeof people>>[number];

/** Email invitations, newest first, with their state ("pending", "expired"...) and team names. */
export async function invitationList() {
  const org = await organization();
  const [rows, teamRows, inviters, custom] = await Promise.all([
    db.select().from(invitations).where(eq(invitations.organizationId, org.id)).orderBy(desc(invitations.createdAt)).limit(500),
    db.select({ id: teams.id, name: teams.name }).from(teams).where(eq(teams.organizationId, org.id)),
    db.select({ id: users.id, name: users.name }).from(users).where(eq(users.organizationId, org.id)),
    customRoles(),
  ]);
  const teamName = new Map(teamRows.map((t) => [t.id, t.name]));
  const inviterName = new Map(inviters.map((u) => [u.id, u.name]));
  return rows.map((i) => ({
    id: i.id,
    email: i.email,
    role: i.role,
    roleName: resolveRole(i.role, custom).name,
    teamIds: i.teamIds,
    teams: i.teamIds.flatMap((t) => (teamName.has(t) ? [teamName.get(t)!] : [])),
    invitedBy: i.invitedBy ? (inviterName.get(i.invitedBy) ?? null) : null,
    expiresAt: i.expiresAt,
    createdAt: i.createdAt,
    state: inviteState(i),
  }));
}

/** Pending join requests from the shared invite link. */
export async function pendingJoinRequests() {
  const org = await organization();
  return db
    .select({ id: joinRequests.id, name: joinRequests.name, email: joinRequests.email, teamId: joinRequests.teamId, teamName: teams.name, createdAt: joinRequests.createdAt })
    .from(joinRequests)
    .leftJoin(teams, eq(joinRequests.teamId, teams.id))
    .where(and(eq(joinRequests.organizationId, org.id), eq(joinRequests.status, "pending")))
    .orderBy(asc(joinRequests.createdAt));
}

/** Runs someone started that are still queued or running: "Ana has 2 runs in progress." */
export async function runsInProgress(userIds: string[]) {
  if (!userIds.length) return new Map<string, number>();
  const rows = await db
    .select({ userId: runs.createdBy, n: count() })
    .from(runs)
    .where(and(inArray(runs.createdBy, userIds), inArray(runs.status, ["queued", "running", "taken_over"])))
    .groupBy(runs.createdBy);
  return new Map(rows.map((r) => [r.userId!, r.n]));
}

/** Teams with their active members and the workspaces they own. */
export async function teamsWithMembers() {
  const org = await organization();
  const [teamRows, memberships, rows, wsRows, idps] = await Promise.all([
    db.select().from(teams).where(eq(teams.organizationId, org.id)).orderBy(asc(teams.name)),
    db.select().from(teamMembers),
    db.select({ id: users.id, name: users.name, email: users.email }).from(users).where(and(eq(users.organizationId, org.id), eq(users.status, "active"))),
    db.select({ id: workspaces.id, name: workspaces.name, repo: workspaces.repo, teamId: workspaces.teamId }).from(workspaces).orderBy(asc(workspaces.name)),
    providerNames(org.id),
  ]);
  const byId = new Map(rows.map((u) => [u.id, u]));
  return teamRows.map((t) => ({
    ...t,
    workspaces: wsRows.filter((w) => w.teamId === t.id),
    members: memberships
      .filter((m) => m.teamId === t.id && byId.has(m.userId))
      .map((m) => ({ ...byId.get(m.userId)!, lead: m.lead, managedById: m.managedBy, managedBy: m.managedBy ? (idps.get(m.managedBy) ?? null) : null }))
      .sort((a, b) => a.name.localeCompare(b.name)),
  }));
}

export const roleLabel = (key: string, custom: CustomRole[]) => resolveRole(key, custom).name;

export async function activeOwnerCount() {
  const org = await organization();
  const [{ n } = { n: 0 }] = await db
    .select({ n: count() })
    .from(users)
    .where(and(eq(users.organizationId, org.id), eq(users.role, "owner"), eq(users.status, "active")));
  return n;
}

/**
 * Whether `me` may change or remove `person`, with the reason when not. The same rules the
 * server actions enforce: owners are protected, the last owner must transfer ownership first,
 * and you can't change someone who holds more than you.
 */
export function memberControls(me: Actor, person: { id: string; role: string }, owners: number, custom: CustomRole[]) {
  const role = resolveRole(person.role, custom);
  const guard = (d: Decision) => (d.allowed && person.role !== "owner" ? checkAssignRole(me, role) : d);
  const change = guard(checkChangeMember(me, person, person.role === "owner" ? "owner" : null, owners));
  const remove: Decision =
    person.role === "owner" && owners <= 1
      ? { allowed: false, reason: "Transfer ownership first" }
      : person.id === me.id
        ? { allowed: false, reason: "You can't remove yourself. Ask another admin." }
        : guard(checkChangeMember(me, person, null, owners));
  return { change, remove };
}
