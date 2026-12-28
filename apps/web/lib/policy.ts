import "server-only";
import { accessTeams, actingTeam, agentProblem, applyTeamDefaults, assertAllowed, budgetMessage, budgetWarnings, checkBudgets, checkModelAllowed, checkUse, checkWorkspaceWork, estimateRange, ForbiddenError, formatUsd, modelAllowed, noPriceReason, parseTeamDefaults, unitProviderProblem, unpricedProblem, usable, type Actor, type RunScope, type TeamDefaults, type WorkspaceGuest } from "@gustwork/core";
import { atConcurrencyLimit, budgetsWithSpend, CURRENT_ORGANIZATION, environments, guestsOf, isHosted, loadOrgPolicy, loadTeamAccess, modelCalls, organizations, providers, runProblem, runs, teams as teamsTable, workspaces } from "@gustwork/db";
import { priceFor } from "@gustwork/gateway/pricing";
import { and, asc, desc, eq, inArray, isNotNull, sum } from "drizzle-orm";
import { cache } from "react";
import { db } from "./db";
import { parseModel, type ModelOption } from "./models";
import { orgRunCaps } from "./run-cap";

/*
 * Per-team access and budgets for the web app (#16, docs/access-and-budgets.md).
 * The rules are pure functions in @gustwork/core (access.ts, budgets.ts); this
 * file loads what they need.
 *
 * One rule: what a workspace can use, and who pays for it, is decided by the
 * team that owns it, or for someone who works there through a guest team, by
 * that guest team (gustwork#221, `actingScope`). Pickers list only that, and
 * every action that starts a run calls `runTarget`, which refuses before
 * anything is written.
 */

/** The workspace a run belongs to, as far as access and billing care. */
export interface WorkspaceScope {
  /** The workspace itself, when there is one: hosted runs check it isn't paused for GitHub. */
  id?: string;
  teamId: string | null;
  teamName?: string | null;
  /** Its guest teams. Missing: loaded by `actingScope` when `id` is set. */
  guests?: readonly WorkspaceGuest[];
}

/**
 * The workspace as `actor` works in it: `teamId` is the team their runs are billed to and checked
 * against (`actingTeam` in @gustwork/core, the same rule as the `runs.team_id` trigger), and
 * `guest` the guest team that is, if it is one.
 */
export async function actingScope(actor: Actor, ws: WorkspaceScope): Promise<WorkspaceScope & { guest: WorkspaceGuest | null }> {
  const guests = ws.guests ?? (ws.id ? await guestsOf(db, ws.id) : []);
  const { teamId, guest } = actingTeam(actor.teams, { teamId: ws.teamId, guests });
  return { ...ws, guests, teamId, teamName: guest ? (guest.teamName ?? null) : ws.teamName, guest };
}

/** Hosted (HALL-50): the GitHub App installation on the workspace's repository owner was uninstalled or let go. */
export const GITHUB_PAUSED = "This workspace is paused: the Gustwork GitHub App installation on its repository's owner was removed. An admin can connect GitHub again under Admin → Setup.";

export const teamAccess = cache(() => loadTeamAccess(db));
export const budgetState = cache(() => budgetsWithSpend(db));
/** The organization's policy: rules no team or business unit can override (Admin → Policies). */
export const orgPolicy = cache(() => loadOrgPolicy(db));

/** What a model is for: an agent, or only a review, which also works on models agents can't run on (`agentProblem`, gustwork#403). */
export type ModelUse = "agent" | "review";

/**
 * Enabled providers for `use`, oldest first, each with only the models the organization's policy allows.
 * Business units' providers outside the policy (worker identity, endpoints) are left out, as the worker would refuse them.
 */
export async function enabledProviders(use: ModelUse = "agent") {
  const [rows, policy] = await Promise.all([db.select().from(providers).where(eq(providers.enabled, true)).orderBy(asc(providers.createdAt)), orgPolicy()]);
  return rows.filter((p) => !unitProviderProblem(policy, p) && !(use === "agent" && agentProblem(p))).map((p) => ({ ...p, models: p.models.filter((m) => modelAllowed(policy, m)) }));
}
/**
 * Hosted: why the organization can't start new work: suspended or being deleted (HALL-54), no trial
 * started with a GitHub account yet (HALL-56), or its plan's sandbox hours used up (HALL-52). Null when it can.
 */
export const trialBlock = cache(() => runProblem(db));
/** Hosted: whether queued runs wait for the organization's own, at its plan's concurrency limit ("Queued: plan limit reached"). */
export const planLimitHeld = cache(() => atConcurrencyLimit(db));

/** The team's defaults (gustwork#220) and its business unit. A workspace without a team has none: the organization's apply. */
export const teamDefaultsOf = cache(async (teamId: string | null | undefined): Promise<{ defaults: TeamDefaults; unitId: string | null; name: string | null }> => {
  const [row] = teamId ? await db.select({ defaults: teamsTable.defaults, unitId: teamsTable.unitId, name: teamsTable.name }).from(teamsTable).where(eq(teamsTable.id, teamId)) : [];
  return { defaults: parseTeamDefaults(row?.defaults), unitId: row?.unitId ?? null, name: row?.name ?? null };
});

/**
 * Models from enabled providers the workspace may use, the team's default first (every picker
 * preselects the first). `restricted` is true when models exist but none are allowed, so the
 * picker can say why it's empty.
 */
export async function modelOptions(actor: Actor, workspace: WorkspaceScope | null, use: ModelUse = "agent"): Promise<{ options: ModelOption[]; restricted: boolean }> {
  const ws = workspace && (await actingScope(actor, workspace));
  const [rows, teams, team] = await Promise.all([enabledProviders(use), teamAccess(), teamDefaultsOf(ws?.teamId)]);
  const all = usable(rows, teams, accessTeams(ws, actor.teams), "models").flatMap((p) => p.models.map((m) => ({ value: `${p.id}::${m}`, label: `${m} (${p.name})` })));
  const options = applyTeamDefaults(all, [], team.defaults).models;
  return { options, restricted: options.length === 0 && rows.some((p) => p.models.length > 0) };
}

export interface EnvironmentOption {
  id: string;
  name: string;
  isDefault: boolean;
}

/** Environments the workspace may use. `isDefault` marks the team's default, else the organization's. */
export async function environmentOptions(actor: Actor, workspace: WorkspaceScope | null): Promise<EnvironmentOption[]> {
  const ws = workspace && (await actingScope(actor, workspace));
  const [rows, teams, team] = await Promise.all([
    db.select({ id: environments.id, name: environments.name, isDefault: environments.isDefault, unitId: environments.unitId }).from(environments).orderBy(asc(environments.name)),
    teamAccess(),
    teamDefaultsOf(ws?.teamId),
  ]);
  const options = usable(rows, teams, accessTeams(ws, actor.teams), "environments").map(({ id, name, isDefault }) => ({ id, name, isDefault }));
  return applyTeamDefaults([], options, team.defaults).environments;
}

const ASK_FOR_BUDGET = "Ask a team lead or an admin to raise the budget.";

/**
 * What new work is billed to, for the budget checks: the team, its business unit (a unit budget,
 * gustwork#224), the provider and the person starting it (a person budget).
 */
async function billing(teamId: string | null, providerId: string | null, userId: string | null): Promise<RunScope> {
  const unitId = teamId ? ((await teamAccess()).find((t) => t.id === teamId)?.unitId ?? null) : null;
  return { teamId, providerId, userId, unitId };
}

/**
 * Why work on a model without a price can't start (gustwork#398): a budget that stops work, or the cap in
 * dollars on each run, applies and could never stop it. A provider's own budget sends the calls to the
 * provider's fallbacks instead, if it has any. Null when it has a price, or nothing in dollars stops it.
 */
async function unpricedBlock(provider: typeof providers.$inferSelect, model: string, scope: RunScope): Promise<string | null> {
  if (priceFor(model, provider.prices, provider)) return null;
  const problem = unpricedProblem(model, await budgetState(), { ...scope, providerId: provider.fallbacks.length ? null : provider.id });
  if (problem) return problem;
  const [org] = await db.select({ runBudgetUsd: organizations.runBudgetUsd }).from(organizations).where(eq(organizations.id, CURRENT_ORGANIZATION));
  const { usd } = orgRunCaps({ runBudgetUsd: org?.runBudgetUsd ?? null });
  return usd === undefined ? null : noPriceReason(model, `the ${formatUsd(usd)} cap on each run`);
}

/**
 * Checks a run before it is queued: the person may start work in the workspace (not only
 * through a guest team at the View level), the model and environment exist, are turned on, are
 * allowed for the team the run is billed to, the model works for `use`, and no blocking budget of
 * that team is used up, or can't count the model. Throws a readable error otherwise, before anything
 * is written.
 */
export async function runTarget(actor: Actor, workspace: WorkspaceScope, model: string | { providerId: string | null; model: string }, environmentId: string | null = null, use: ModelUse = "agent") {
  const trial = await trialBlock();
  if (trial) throw new ForbiddenError(trial);
  const ws = await actingScope(actor, workspace);
  if (ws.id) assertAllowed(checkWorkspaceWork(actor, { teamId: workspace.teamId, teamName: workspace.teamName, guests: ws.guests }));
  if (ws.id && isHosted()) {
    const [w] = await db.select({ pausedAt: workspaces.githubPausedAt }).from(workspaces).where(eq(workspaces.id, ws.id));
    if (w?.pausedAt) throw new ForbiddenError(GITHUB_PAUSED);
  }
  const target = typeof model === "string" ? parseModel(model) : model;
  if (!target.providerId) throw new Error("The model this run used was removed. Pick another one.");
  const providerId = target.providerId;
  const [[provider], [environment], teams, policy] = await Promise.all([
    db.select().from(providers).where(eq(providers.id, providerId)),
    environmentId ? db.select().from(environments).where(eq(environments.id, environmentId)) : Promise.resolve([]),
    teamAccess(),
    orgPolicy(),
  ]);
  if (!provider || !provider.models.includes(target.model)) throw new Error("That model is no longer available. Pick another one.");
  if (!provider.enabled) throw new ForbiddenError(`${provider.name} is turned off for the whole organization.`);
  const byPolicy = checkModelAllowed(policy, target.model);
  if (!byPolicy.allowed) throw new ForbiddenError(`${byPolicy.reason} Pick another one.`);
  const outside = unitProviderProblem(policy, provider);
  if (outside) throw new ForbiddenError(`${outside.message} Pick another model.`);
  const unfit = use === "agent" ? agentProblem(provider) : null;
  if (unfit) throw new ForbiddenError(`${unfit.message} Pick another model.`);
  if (environmentId && !environment) throw new Error("That environment no longer exists. Pick another one.");
  const subject = accessTeams(ws, actor.teams);
  for (const d of [checkUse(teams, subject, "models", provider), environment ? checkUse(teams, subject, "environments", environment) : null]) {
    if (d && !d.allowed) throw new ForbiddenError(`${d.reason} Pick another one, or ask an admin to change the team's access.`);
  }
  const billed = await billing(ws.teamId, providerId, actor.id);
  const budget = checkBudgets(await budgetState(), billed, new Date());
  if (!budget.allowed) throw new ForbiddenError(`${budget.reason} ${ASK_FOR_BUDGET}`);
  const unpriced = await unpricedBlock(provider, target.model, billed);
  if (unpriced) throw new ForbiddenError(unpriced);
  return { providerId, model: target.model, environmentId: environment?.id ?? null };
}

/** For pages: why new work in this workspace is paused for `userId`, or null. */
export async function budgetBlock(ws: WorkspaceScope | null, userId: string | null): Promise<string | null> {
  const d = checkBudgets(await budgetState(), await billing(ws?.teamId ?? null, null, userId), new Date());
  return d.allowed ? null : `${d.reason} ${ASK_FOR_BUDGET}`;
}

/**
 * The banner at an alert level, for budgets covering the person, their teams, their teams'
 * business units or the whole org: "Payments has used 84% of its $2,000 December budget."
 */
export async function budgetBanner(actor: Actor): Promise<{ text: string; blocked: boolean } | null> {
  const budgets = await budgetState();
  const now = new Date();
  const scopes = await Promise.all(actor.teams.length ? actor.teams.map((teamId) => billing(teamId, null, actor.id)) : [billing(null, null, actor.id)]);
  const warnings = scopes.flatMap((s) => budgetWarnings(budgets, s));
  const top = [...new Map(warnings.map((w) => [w.id, w])).values()].sort((a, b) => b.spentUsd / b.amountUsd - a.spentUsd / a.amountUsd)[0];
  if (!top) return null;
  const blocked = scopes.map((s) => checkBudgets(budgets, s, now)).find((d) => !d.allowed);
  return blocked ? { text: blocked.reason, blocked: true } : { text: budgetMessage(top, now), blocked: false };
}

/** "Estimated cost: $4 to $9, from the last 20 runs." From what recent finished runs of these blueprints cost at the gateway. */
export async function costEstimate(blueprints: string[]) {
  const rows = await db
    .select({ cost: sum(modelCalls.costUsd).mapWith(Number) })
    .from(runs)
    .innerJoin(modelCalls, eq(modelCalls.runId, runs.id))
    .where(and(inArray(runs.blueprint, blueprints), inArray(runs.status, ["succeeded", "needs_human"]), isNotNull(modelCalls.costUsd)))
    .groupBy(runs.id, runs.createdAt)
    .orderBy(desc(runs.createdAt))
    .limit(20);
  return estimateRange(rows.map((r) => r.cost ?? 0));
}

/**
 * A model for starts that have no model picker (Slack, the CLI): "<providerId>::<model>", a bare
 * model name, or nothing for the first one. Only models the workspace's team may use count;
 * `runTarget` checks the result again, with budgets, before anything is written.
 */
export async function resolveModelChoice(actor: Actor, ws: WorkspaceScope, choice?: string | null): Promise<string> {
  const value = choice?.trim();
  const { options, restricted } = await modelOptions(actor, ws);
  const match = value ? options.find((o) => o.value === value || o.value.split("::")[1] === value) : options[0];
  if (match) return match.value;
  if (value) throw new Error(`The model "${value}" isn't available in this workspace.`);
  throw new Error(restricted ? "This workspace's team may not use any model. Ask an admin to change the team's access." : "No models are set up that agents can run on. Add one under Admin → Models.");
}
