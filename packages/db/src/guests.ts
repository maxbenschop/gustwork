import { type WorkspaceGuest } from "@gustwork/core";
import { asc, eq, inArray } from "drizzle-orm";
import type { Db } from "./index";
import { teams, workspaceGuests } from "./schema";

/**
 * Guest teams of workspaces (gustwork#221, guests.ts in @gustwork/core), with their team names,
 * in the order `actingTeam` decides by.
 */

type Reader = Pick<Db, "select">;

const columns = { workspaceId: workspaceGuests.workspaceId, teamId: workspaceGuests.teamId, teamName: teams.name, level: workspaceGuests.level, paths: workspaceGuests.paths };

/** The guest teams of one workspace. */
export async function guestsOf(db: Reader, workspaceId: string): Promise<WorkspaceGuest[]> {
  const rows = await db.select(columns).from(workspaceGuests).innerJoin(teams, eq(teams.id, workspaceGuests.teamId)).where(eq(workspaceGuests.workspaceId, workspaceId)).orderBy(asc(teams.name));
  return rows.map(({ workspaceId: _w, ...g }) => g);
}

/** The guest teams of several workspaces, by workspace id. Workspaces without guests are missing. */
export async function guestsByWorkspace(db: Reader, workspaceIds: readonly string[]): Promise<Map<string, WorkspaceGuest[]>> {
  const out = new Map<string, WorkspaceGuest[]>();
  if (!workspaceIds.length) return out;
  const rows = await db.select(columns).from(workspaceGuests).innerJoin(teams, eq(teams.id, workspaceGuests.teamId)).where(inArray(workspaceGuests.workspaceId, [...workspaceIds])).orderBy(asc(teams.name));
  for (const { workspaceId, ...g } of rows) out.set(workspaceId, [...(out.get(workspaceId) ?? []), g]);
  return out;
}

/** Ids of the workspaces where any of `teamIds` is a guest team. */
export async function guestWorkspaceIds(db: Reader, teamIds: readonly string[]): Promise<string[]> {
  if (!teamIds.length) return [];
  const rows = await db.select({ id: workspaceGuests.workspaceId }).from(workspaceGuests).where(inArray(workspaceGuests.teamId, [...teamIds]));
  return [...new Set(rows.map((r) => r.id))];
}
