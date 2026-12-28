/**
 * Which teams and workspaces one person's Insights may cover (docs/insights.md). Pure: tested in
 * insights-scope.test.ts. View usage opens Insights; Manage budgets, the admin side of usage, sees
 * every team. Everyone else sees only their own teams' workspaces, whatever the filters ask for.
 */
import { check, type Actor } from "@gustwork/core";

export const NO_TEAM = "none";

export const seesEveryTeam = (me: Actor) => check(me, "manage_budgets").allowed;

export interface ScopeInput {
  teams: readonly { id: string; name: string }[];
  workspaces: readonly { id: string; name: string; teamId: string | null }[];
  team?: string | null;
  workspace?: string | null;
}

export function insightsScope(me: Actor, o: ScopeInput) {
  const everyone = seesEveryTeam(me);
  // Their own teams, and the teams of the business units they administer.
  const mine = new Set([...me.teams, ...(me.adminTeams ?? [])]);
  const teams = everyone ? [...o.teams] : o.teams.filter((t) => mine.has(t.id));
  const workspaces = everyone ? [...o.workspaces] : o.workspaces.filter((w) => w.teamId !== null && mine.has(w.teamId));
  const team = o.team === NO_TEAM && everyone ? NO_TEAM : (teams.find((t) => t.id === o.team)?.id ?? null);
  const inTeam = (w: { teamId: string | null }) => team === null || (team === NO_TEAM ? w.teamId === null : w.teamId === team);
  const workspace = workspaces.find((w) => w.id === o.workspace && inTeam(w))?.id ?? null;
  const ids = workspaces.filter((w) => inTeam(w) && (workspace === null || w.id === workspace)).map((w) => w.id);
  return {
    everyone,
    teams,
    workspaces,
    team,
    workspace,
    /** What to load: null for every workspace (only when someone who sees every team asked for no filter). */
    workspaceIds: everyone && team === null && workspace === null ? null : ids,
  };
}
