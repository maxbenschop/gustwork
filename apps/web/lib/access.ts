import "server-only";
import { assertAllowed, can, checkWorkspaceAccess, checkWorkspaceWork, resolveRole, type Actor, type AnyPermission, type Decision } from "@gustwork/core";
import { comments, guestsOf, guestWorkspaceIds, messages, planVersions, plans, runs, sessions, teamMembers, teams, users, workspaces } from "@gustwork/db";
import { and, asc, eq, exists, inArray, isNull, or, sql, type SQL } from "drizzle-orm";
import type { AnyPgColumn } from "drizzle-orm/pg-core";
import { cache } from "react";
import { adminNames, currentUser, customRoles, denial, explainDenial, organization, type CurrentUser } from "./auth";
import { db } from "./db";

/**
 * Which workspaces the current person may see (docs/permissions.md, "Workspaces belong to teams").
 * Every page and action that touches a workspace, or anything inside one, goes through here.
 */

/** null: every workspace. Otherwise the ids of the workspaces owned by `actor`'s teams, and those their teams are guests in. */
export async function visibleWorkspaceIdsFor(actor: Actor): Promise<string[] | null> {
  // A business unit's admins see the workspaces of the unit's teams, whatever their role (checkWorkspaceAccess).
  const own = [...new Set([...(can(actor, "view_workspaces") ? actor.teams : []), ...(actor.adminTeams ?? [])])];
  if (can(actor, "view_workspaces") && can(actor, "manage_workspaces")) return null;
  if (own.length === 0) return [];
  const [rows, guestIn] = await Promise.all([
    db.select({ id: workspaces.id }).from(workspaces).where(inArray(workspaces.teamId, own)),
    // Guest teams (gustwork#221): only the person's own teams, not a unit admin's, as checkWorkspaceAccess.
    can(actor, "view_workspaces") ? guestWorkspaceIds(db, actor.teams) : Promise.resolve([]),
  ]);
  return [...new Set([...rows.map((r) => r.id), ...guestIn])];
}

/** The same, for the person signed in to the web app. */
export const visibleWorkspaceIds = cache(async (): Promise<string[] | null> => visibleWorkspaceIdsFor(await currentUser()));

/** A `where` condition limiting `column` (a workspace id) to what `actor` (default: the signed-in person) may see. */
export async function inVisibleWorkspaces(column: AnyPgColumn, actor?: Actor): Promise<SQL | undefined> {
  const ids = actor ? await visibleWorkspaceIdsFor(actor) : await visibleWorkspaceIds();
  if (ids === null) return undefined;
  return ids.length ? inArray(column, ids) : sql`false`;
}

/**
 * A `where` condition for `messages`, on top of being allowed to see their session: a change across
 * repositories puts runs of other workspaces in it (gustwork#213), and what a run said is only for
 * people who may see the run's own workspace.
 */
export async function inVisibleRuns(): Promise<SQL | undefined> {
  const visible = await inVisibleWorkspaces(runs.workspaceId);
  return visible && or(isNull(messages.runId), exists(db.select({ id: runs.id }).from(runs).where(and(eq(runs.id, messages.runId), visible))));
}

/** Ids come from URLs and forms; anything that isn't a uuid simply matches nothing. */
export const isUuid = (s: string) => /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(s);

async function loadWorkspace(workspaceId: string) {
  if (!isUuid(workspaceId)) return null;
  const [[row], guests] = await Promise.all([
    db.select({ ws: workspaces, teamName: teams.name }).from(workspaces).leftJoin(teams, eq(workspaces.teamId, teams.id)).where(eq(workspaces.id, workspaceId)),
    guestsOf(db, workspaceId),
  ]);
  return row ? { ...row.ws, teamName: row.teamName, guests } : null;
}

export type WorkspaceRow = NonNullable<Awaited<ReturnType<typeof loadWorkspace>>>;

/**
 * For pages: the workspace, or the reason the current person can't see it. Null when it doesn't
 * exist. Once per request: the workspace's layout asks first, to answer 404 before streaming (HALL-143).
 */
export const workspaceForPage = cache(async (workspaceId: string): Promise<{ ws: WorkspaceRow; denied: string | null } | null> => {
  const ws = await loadWorkspace(workspaceId);
  if (!ws) return null;
  const d = checkWorkspaceAccess(await currentUser(), ws);
  return { ws, denied: d.allowed ? null : await reason(d) };
});

const reason = async (d: Decision) => (d.reason.startsWith("This workspace") ? d.reason : explainDenial(d, await adminNames()));

/**
 * For pages: why the current person can't do something that starts work in a workspace they see. Their
 * role lacks `permission`, or they see it only through a guest team with View access (gustwork#221).
 * Null when they can. Actions check the same with `authorize` and `checkWorkspaceWork`.
 */
export async function workDenial(permission: AnyPermission, ws: Pick<WorkspaceRow, "teamId" | "teamName" | "guests">): Promise<string | null> {
  const role = await denial(permission);
  if (role) return role;
  const work = checkWorkspaceWork(await currentUser(), ws);
  return work.allowed ? null : work.reason;
}

/** For actions: throws ForbiddenError unless `actor` may see the workspace; "not found" when it doesn't exist. */
export async function assertWorkspace(actor: CurrentUser, workspaceId: string | null | undefined): Promise<WorkspaceRow> {
  const ws = workspaceId ? await loadWorkspace(workspaceId) : null;
  if (!ws) throw new Error("workspace not found");
  assertAllowed(checkWorkspaceAccess(actor, ws));
  return ws;
}

/**
 * Active people who may open the workspace: the only ones a comment there can mention or
 * notify, so a notification never shows a plan to someone who can't see it.
 */
export async function workspacePeople(ws: Pick<WorkspaceRow, "teamId" | "teamName" | "guests">): Promise<{ id: string; name: string }[]> {
  const org = await organization();
  const [rows, memberships, custom] = await Promise.all([
    db
      .select({ id: users.id, name: users.name, role: users.role })
      .from(users)
      .where(and(eq(users.organizationId, org.id), eq(users.status, "active")))
      .orderBy(asc(users.name)),
    db.select({ userId: teamMembers.userId, teamId: teamMembers.teamId }).from(teamMembers),
    customRoles(),
  ]);
  return rows
    .filter((u) => {
      const actor = { id: u.id, name: u.name, role: resolveRole(u.role, custom), teams: memberships.filter((m) => m.userId === u.id).map((m) => m.teamId), leads: [] };
      return checkWorkspaceAccess(actor, ws).allowed;
    })
    .map((u) => ({ id: u.id, name: u.name }));
}

// The workspace that owns a session, plan, plan version, comment or run.

export async function workspaceOfSession(sessionId: string): Promise<string | null> {
  if (!isUuid(sessionId)) return null;
  const [r] = await db.select({ id: sessions.workspaceId }).from(sessions).where(eq(sessions.id, sessionId));
  return r?.id ?? null;
}

export async function workspaceOfPlan(planId: string): Promise<string | null> {
  if (!isUuid(planId)) return null;
  const [r] = await db.select({ id: sessions.workspaceId }).from(plans).innerJoin(sessions, eq(plans.sessionId, sessions.id)).where(eq(plans.id, planId));
  return r?.id ?? null;
}

export async function workspaceOfPlanVersion(planVersionId: string): Promise<string | null> {
  if (!isUuid(planVersionId)) return null;
  const [r] = await db
    .select({ id: sessions.workspaceId })
    .from(planVersions)
    .innerJoin(plans, eq(planVersions.planId, plans.id))
    .innerJoin(sessions, eq(plans.sessionId, sessions.id))
    .where(eq(planVersions.id, planVersionId))
    ;
  return r?.id ?? null;
}

export async function workspaceOfComment(commentId: string): Promise<string | null> {
  if (!isUuid(commentId)) return null;
  const [r] = await db.select({ v: comments.planVersionId }).from(comments).where(eq(comments.id, commentId));
  return r ? workspaceOfPlanVersion(r.v) : null;
}

export async function workspaceOfRun(runId: string): Promise<string | null> {
  if (!isUuid(runId)) return null;
  const [r] = await db.select({ id: runs.workspaceId }).from(runs).where(eq(runs.id, runId));
  return r?.id ?? null;
}
