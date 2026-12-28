import { accessTeams, actingTeam, defaultEnvironment, parseTeamDefaults } from "@gustwork/core";
import { asc, eq } from "drizzle-orm";
import { guestsOf } from "./guests";
import type { Db } from "./index";
import { loadTeamAccess } from "./policy";
import { environments, teamMembers, teams, workspaces } from "./schema";

/**
 * The environment for a run nobody picked one for (gustwork#323): the default of the team the run is
 * billed to, else the organization's (`defaultEnvironment` in @gustwork/core). Null only when the
 * organization has none to give it.
 *
 * Call it when the run is created and store the result on it, so the run page shows what it used and
 * a later change of the default leaves it alone. The worker calls it too, for runs stored without one.
 * `teamId` is `runs.team_id` of a run that exists; leave it out before the insert, and the team is
 * worked out as the trigger on `runs` will.
 */
export async function defaultEnvironmentId(db: Pick<Db, "select">, run: { workspaceId: string; createdBy: string | null; teamId?: string | null }): Promise<string | null> {
  const rows = await db.select({ id: environments.id, name: environments.name, unitId: environments.unitId, isDefault: environments.isDefault }).from(environments).orderBy(asc(environments.name));
  if (!rows.length) return null;
  // Sequential: `db` may be a transaction, which holds one connection.
  const [ws] = await db.select({ teamId: workspaces.teamId }).from(workspaces).where(eq(workspaces.id, run.workspaceId));
  const memberships = run.createdBy ? await db.select({ teamId: teamMembers.teamId }).from(teamMembers).where(eq(teamMembers.userId, run.createdBy)) : [];
  const access = await loadTeamAccess(db as Db);
  const memberOf = memberships.map((m) => m.teamId);
  const owner = ws?.teamId ?? null;
  const teamId = run.teamId === undefined ? actingTeam(memberOf, { teamId: owner, guests: await guestsOf(db, run.workspaceId) }).teamId : (run.teamId ?? owner);
  const [team] = teamId ? await db.select({ defaults: teams.defaults }).from(teams).where(eq(teams.id, teamId)) : [];
  return defaultEnvironment(rows, access, accessTeams({ teamId }, memberOf), parseTeamDefaults(team?.defaults))?.id ?? null;
}
