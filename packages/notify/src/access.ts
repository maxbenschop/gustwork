import { checkWorkspaceAccess, resolveRole, type BuiltinRole, type CustomRole } from "@gustwork/core";
import { guestsOf, roles, teamMembers, teams, users, workspaces, type Db } from "@gustwork/db";
import { and, eq, inArray } from "drizzle-orm";

/**
 * Which of `userIds` may open the workspace: active people whose role and teams
 * pass checkWorkspaceAccess. An item quotes plans, questions and errors, so it
 * never reaches anyone else, in the inbox or by email or Slack (docs/permissions.md).
 */
export async function whoCanOpen(db: Db, workspaceId: string, userIds: readonly string[]): Promise<Set<string>> {
  if (!userIds.length) return new Set();
  const [ws] = await db
    .select({ teamId: workspaces.teamId, teamName: teams.name })
    .from(workspaces)
    .leftJoin(teams, eq(workspaces.teamId, teams.id))
    .where(eq(workspaces.id, workspaceId));
  if (!ws) return new Set();
  const guests = await guestsOf(db, workspaceId);
  const people = await db
    .select({ id: users.id, name: users.name, role: users.role, organizationId: users.organizationId })
    .from(users)
    .where(and(inArray(users.id, [...userIds]), eq(users.status, "active")));
  if (!people.length) return new Set();
  const [memberships, custom] = await Promise.all([
    db.select({ userId: teamMembers.userId, teamId: teamMembers.teamId }).from(teamMembers).where(inArray(teamMembers.userId, people.map((p) => p.id))),
    db.select().from(roles).where(inArray(roles.organizationId, [...new Set(people.map((p) => p.organizationId))])),
  ]);
  const customRoles: CustomRole[] = custom.map((r) => ({ id: r.id, name: r.name, description: r.description, basedOn: r.basedOn as BuiltinRole, permissions: r.permissions }));
  const allowed = new Set<string>();
  for (const p of people) {
    const actor = { id: p.id, name: p.name, role: resolveRole(p.role, customRoles), teams: memberships.filter((m) => m.userId === p.id).map((m) => m.teamId), leads: [] };
    if (checkWorkspaceAccess(actor, { ...ws, guests }).allowed) allowed.add(p.id);
  }
  return allowed;
}
