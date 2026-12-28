import { check, checkWorkspaceAccess, checkWorkspaceWork, permissionLabel, resolveRole, type Actor, type BuiltinRole, type Permission } from "@gustwork/core";
import { eq, inArray } from "drizzle-orm";
import { guestsOf } from "./guests";
import type { Db } from "./index";
import { businessUnitAdmins, roles, teamMembers, teams, users, workspaces, type QueuedRequest } from "./schema";

/**
 * Access checks for work that runs after the request that asked for it: a queued message going
 * out, a session's live updates. They read the person as they are now, from the database, with
 * the same rules the web app applies (docs/permissions.md). Queries run one after another: `db` may
 * be a transaction, which holds one connection.
 */

/** The actor for one active person, as the web app's `actorFor` builds it. Null when they are removed or gone. */
export async function actorOf(db: Pick<Db, "select">, userId: string): Promise<Actor | null> {
  const [u] = await db.select().from(users).where(eq(users.id, userId));
  if (!u || u.status !== "active") return null;
  const memberships = await db.select().from(teamMembers).where(eq(teamMembers.userId, userId));
  const custom = await db.select().from(roles).where(eq(roles.organizationId, u.organizationId));
  const units = await db.select({ unitId: businessUnitAdmins.unitId }).from(businessUnitAdmins).where(eq(businessUnitAdmins.userId, userId));
  const adminOf = units.map((r) => r.unitId);
  const adminTeams = adminOf.length ? (await db.select({ id: teams.id }).from(teams).where(inArray(teams.unitId, adminOf))).map((t) => t.id) : [];
  const customRoles = custom.map((r) => ({ id: r.id, name: r.name, description: r.description, basedOn: r.basedOn as BuiltinRole, permissions: r.permissions }));
  return {
    id: u.id,
    name: u.name,
    role: resolveRole(u.role, customRoles),
    teams: memberships.map((m) => m.teamId),
    leads: memberships.filter((m) => m.lead).map((m) => m.teamId),
    adminOf,
    adminTeams,
  };
}

/** Whether `actor` may still open the workspace (and so a session in it). */
export async function mayOpenWorkspace(db: Pick<Db, "select">, actor: Actor, workspaceId: string): Promise<boolean> {
  const [ws] = await db.select({ teamId: workspaces.teamId }).from(workspaces).where(eq(workspaces.id, workspaceId));
  return !!ws && checkWorkspaceAccess(actor, { teamId: ws.teamId, guests: await guestsOf(db, workspaceId) }).allowed;
}

/** What a queued message of each kind asks the agent to do, as the web app checks it when the message is sent. */
const PERMISSION_FOR_TURN: Record<QueuedRequest["mode"], Permission> = { research: "start_sessions", plan: "write_plans", address: "hand_off" };

/**
 * Why `userId`'s queued message of `mode` can no longer go out in `workspaceId`, in words for the
 * session ("they can no longer open this workspace"), or null when it can.
 */
export async function turnRefusal(db: Pick<Db, "select">, userId: string, workspaceId: string, mode: QueuedRequest["mode"]): Promise<string | null> {
  const actor = await actorOf(db, userId);
  if (!actor) return "they are no longer in the organization";
  if (!(await mayOpenWorkspace(db, actor, workspaceId))) return "they can no longer open this workspace";
  // A guest team moved down to View while the message waited (gustwork#221).
  const [ws] = await db.select({ teamId: workspaces.teamId }).from(workspaces).where(eq(workspaces.id, workspaceId));
  if (!checkWorkspaceWork(actor, { teamId: ws?.teamId ?? null, guests: await guestsOf(db, workspaceId) }).allowed) return "their team can only view this workspace now";
  const permission = PERMISSION_FOR_TURN[mode] ?? "start_sessions";
  // "Write and revise plans" needs "Start sessions", and normalizePermissions adds it, so one check covers both.
  if (!check(actor, permission).allowed) return `they can no longer ${permissionLabel(permission).toLowerCase()}`;
  return null;
}
