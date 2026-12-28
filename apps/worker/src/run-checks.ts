import { accessTeams, agentProblem, checkBudgets, checkModelAllowed, checkUse, pushForkOf, unitProviderProblem, unpricedProblem, type OrgPolicy, type RunScope } from "@gustwork/core";
import { budgetsWithSpend, environments, guestsOf, loadTeamAccess, providers, runs, teamMembers, teams as teamsTable, workspaces, type Db } from "@gustwork/db";
import { priceFor } from "@gustwork/gateway";
import { eq } from "drizzle-orm";
import { forkRefusal, repoRefusal } from "./repo-access";

type Run = typeof runs.$inferSelect;
type Workspace = typeof workspaces.$inferSelect;

/** What a run is billed to for budgets, less the provider, which is per call. */
export type Billing = Omit<RunScope, "providerId">;

/**
 * The team a run is billed to and whose Access it follows: the guest team it was started through
 * (`runs.team_id`, gustwork#221), else the workspace's team.
 */
export const billedTeamOf = (run: Pick<Run, "teamId">, ws: { teamId: string | null }) => run.teamId ?? ws.teamId;

export type RunChecks = ReturnType<typeof runChecks>;

/** Who a run is billed to, whose Access it follows, and whether it may still start (access and spend change while it waits). */
export function runChecks(db: Db) {
  /**
   * What a run is billed to for budgets: its team, that team's business unit (a unit budget) and who
   * started it (a person budget), gustwork#224. The provider is per call, so it is added by the caller.
   */
  async function billingOf(run: Run, ws: { teamId: string | null }): Promise<Billing> {
    const teamId = billedTeamOf(run, ws);
    const [team] = teamId ? await db.select({ unitId: teamsTable.unitId }).from(teamsTable).where(eq(teamsTable.id, teamId)) : [];
    return { teamId, unitId: team?.unitId ?? null, userId: run.createdBy };
  }

  /** Whose team Access a run follows: its billed team, else the teams of whoever started it. */
  async function runAccess(run: Run, ws: Workspace) {
    const [teams, memberships] = await Promise.all([
      loadTeamAccess(db),
      run.createdBy ? db.select({ teamId: teamMembers.teamId }).from(teamMembers).where(eq(teamMembers.userId, run.createdBy)) : Promise.resolve([]),
    ]);
    return { teams, subject: accessTeams({ teamId: billedTeamOf(run, ws) }, memberships.map((m) => m.teamId)) };
  }

  /**
   * A run started through a guest team (gustwork#221): that team's guest entry as it is now. Null for
   * a run of the workspace's own team. `gone` when the team is no longer a guest that may hand off here.
   */
  async function runGuest(run: Run, ws: Workspace): Promise<{ gone: boolean; name: string; paths: string[] } | null> {
    if (!run.teamId || run.teamId === ws.teamId) return null;
    const guest = (await guestsOf(db, ws.id)).find((g) => g.teamId === run.teamId);
    if (guest) return { gone: guest.level !== "hand_off", name: guest.teamName ?? "The guest team", paths: [...guest.paths] };
    const [team] = await db.select({ name: teamsTable.name }).from(teamsTable).where(eq(teamsTable.id, run.teamId));
    return { gone: true, name: team?.name ?? "The guest team", paths: [] };
  }

  /**
   * Before a run starts: the web app already checked, but access or spend can change while a run
   * waits in the queue. A model removed from the team's access stops the next run with a reason.
   * `agent` is false for a run that only reviews, which can use models agents can't run on.
   */
  async function refusal(run: Run, ws: Workspace, policy: OrgPolicy, agent = true): Promise<string | null> {
    const model = checkModelAllowed(policy, run.model);
    if (!model.allowed) return `${model.reason} Pick another one, or ask an admin to change the policy.`;
    const [{ teams, subject }, [provider], [environment]] = await Promise.all([
      runAccess(run, ws),
      run.providerId ? db.select().from(providers).where(eq(providers.id, run.providerId)) : Promise.resolve([]),
      run.environmentId ? db.select().from(environments).where(eq(environments.id, run.environmentId)) : Promise.resolve([]),
    ]);
    for (const d of [provider ? checkUse(teams, subject, "models", provider) : null, environment ? checkUse(teams, subject, "environments", environment) : null]) {
      if (d && !d.allowed) return `${d.reason} Pick another one, or ask an admin to change the team's access.`;
    }
    // The workspace's repository, when a business unit owns it or a unit's Sharing limits repositories (gustwork#186):
    // a team moved to another unit, or a repository assigned to one, stops its runs here.
    const repo = await repoRefusal(db, teams, subject, ws.repo);
    if (repo) return repo;
    // The fork it pushes to (gustwork#213): the grant makes it fetchable and writable, so the same rule applies.
    const fork = await forkRefusal(db, teams, subject, pushForkOf(ws));
    if (fork) return fork;
    // A business unit's provider saved before the policy tightened (gustwork#185).
    const outside = provider ? unitProviderProblem(policy, provider) : null;
    if (outside) return outside.message;
    // A provider saved, or set in a configuration file, that has no API an agent can use (gustwork#403).
    const unfit = agent && provider ? agentProblem(provider) : null;
    if (unfit) return `${unfit.message} Pick another model.`;
    // A guest team removed, or moved down to View, while the run waited (gustwork#221).
    const guest = await runGuest(run, ws);
    if (guest?.gone) return `${guest.name} can no longer start work in this workspace. Ask an admin to add it as a guest team with Plan and hand off.`;
    const [budgets, billed] = await Promise.all([budgetsWithSpend(db), billingOf(run, ws)]);
    const budget = checkBudgets(budgets, { ...billed, providerId: run.providerId }, new Date());
    if (!budget.allowed) return budget.reason;
    // A price removed, or a budget added, while the run waited (gustwork#398). A provider's own budget sends calls to its fallbacks, if it has any.
    if (!provider || priceFor(run.model, provider.prices, provider)) return null;
    return unpricedProblem(run.model, budgets, { ...billed, providerId: provider.fallbacks.length ? null : provider.id }) ?? null;
  }

  return { billingOf, runAccess, runGuest, refusal };
}
