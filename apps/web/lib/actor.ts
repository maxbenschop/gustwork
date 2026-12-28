import "server-only";
import { resolveRole, type Actor, type BuiltinRole, type CustomRole } from "@gustwork/core";
import { businessUnitAdmins, roles, teamMembers, teams, users } from "@gustwork/db";
import { asc, eq, inArray } from "drizzle-orm";
import { db } from "./db";

/*
 * Building the actor for a person from the database, without a request: pages and actions go
 * through lib/auth.ts, which knows who is signed in; a webhook that matched a person another way
 * (a linked GitHub account, lib/issue-starters.ts) comes here with the organization it is for.
 */

export interface CurrentUser extends Actor {
  email: string;
  organizationId: string;
}

export async function customRolesOf(organizationId: string): Promise<CustomRole[]> {
  const rows = await db.select().from(roles).where(eq(roles.organizationId, organizationId)).orderBy(asc(roles.name));
  return rows.map((r) => ({ id: r.id, name: r.name, description: r.description, basedOn: r.basedOn as BuiltinRole, permissions: r.permissions }));
}

/** The actor for one active person of this organization, or null: removed people and other organizations' people act as nobody. */
export async function loadActor(organizationId: string, userId: string, custom?: CustomRole[]): Promise<CurrentUser | null> {
  const [[u], memberships, customRoles, units] = await Promise.all([
    db.select().from(users).where(eq(users.id, userId)),
    db.select().from(teamMembers).where(eq(teamMembers.userId, userId)),
    custom ?? customRolesOf(organizationId),
    db.select({ unitId: businessUnitAdmins.unitId }).from(businessUnitAdmins).where(eq(businessUnitAdmins.userId, userId)),
  ]);
  if (!u || u.organizationId !== organizationId || u.status !== "active") return null;
  const adminOf = units.map((r) => r.unitId);
  // The teams of the business units this person administers: their workspaces are theirs to see and manage.
  const adminTeams = adminOf.length ? (await db.select({ id: teams.id }).from(teams).where(inArray(teams.unitId, adminOf))).map((t) => t.id) : [];
  return {
    id: u.id,
    name: u.name,
    email: u.email,
    organizationId,
    role: resolveRole(u.role, customRoles),
    teams: memberships.map((m) => m.teamId),
    leads: memberships.filter((m) => m.lead).map((m) => m.teamId),
    adminOf,
    adminTeams,
  };
}
