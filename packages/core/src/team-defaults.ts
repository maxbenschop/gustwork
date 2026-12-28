/**
 * Per-team defaults (gustwork#220, docs/access-and-budgets.md "Defaults"): the model, environment,
 * hand-off blueprint and reviewers a team's workspaces start from. Pure functions: the web app
 * loads teams and resources and asks these what to preselect and whether a save may go through.
 *
 * The model:
 * - A default is a starting point, never a limit: pickers preselect it and people may still pick
 *   anything the team's Access allows.
 * - Each default must be within the team's Access when it is saved (`checkTeamDefaults`). Access
 *   can narrow later; a default the team may no longer use is skipped (`applyTeamDefaults`), and
 *   pickers fall back to the organization's default.
 * - A workspace without a team has no team default: the organization's applies.
 * - Reviewers can be owned by a business unit (`custom_reviewers.unit_id`). Those are offered only
 *   in that unit's workspaces (`reviewerOffered`); the organization's required reviewers always run.
 */

import { teamAllows, usable, type TeamAccess } from "./access";
import type { Decision } from "./permissions";

/** How a hand-off runs: the implement-stack blueprint (one pull request per step) or implement-plan (one pull request). */
export const HANDOFF_EXECUTIONS = ["stack", "single"] as const;
export type HandoffExecution = (typeof HANDOFF_EXECUTIONS)[number];
export const isHandoffExecution = (v: unknown): v is HandoffExecution => (HANDOFF_EXECUTIONS as readonly unknown[]).includes(v);

/** Stored on each team (`teams.defaults`). A missing or null field means "the organization's default". */
export interface TeamDefaults {
  /** "<providerId>::<model>". */
  model?: string | null;
  environmentId?: string | null;
  /** The hand-off blueprint, as the hand-off dialog's "How to execute". */
  execution?: HandoffExecution | null;
  /** Reviewers for workspaces that haven't chosen their own. Empty or null: the blueprint's. */
  reviewers?: string[] | null;
}

/** A reviewer a workspace may pick: a preset file (`unitId` null) or one saved in Gustwork, owned by the organization or a unit. */
export interface ReviewerChoice {
  name: string;
  /** The business unit that owns it; null for the organization's. */
  unitId: string | null;
}

/** Whether a workspace in `unitId` (its team's unit; null for the organization's teams or no team) may run a reviewer. */
export function reviewerOffered(reviewer: ReviewerChoice, unitId: string | null | undefined): boolean {
  return reviewer.unitId == null || reviewer.unitId === unitId;
}

/** The reviewers a workspace in `unitId` may pick, in order. */
export function offeredReviewers<T extends ReviewerChoice>(all: readonly T[], unitId: string | null | undefined): T[] {
  return all.filter((r) => reviewerOffered(r, unitId));
}

/**
 * The reviewers a review runs, before the organization's required ones are added: the workspace's
 * own choice, else its team's default, else none (the blueprint's). Names a workspace in `unitId`
 * may not run (another unit's reviewer, or one that was deleted) are dropped.
 */
export function effectiveReviewers(workspace: readonly string[] | null | undefined, team: readonly string[] | null | undefined, all: readonly ReviewerChoice[], unitId: string | null | undefined): string[] {
  const ok = (names: readonly string[] | null | undefined) => (names ?? []).filter((n) => all.some((r) => r.name === n && reviewerOffered(r, unitId)));
  const own = ok(workspace);
  return own.length ? own : ok(team);
}

interface ModelResource {
  id: string;
  name: string;
  unitId: string | null;
  models: readonly string[];
}
interface EnvironmentResource {
  id: string;
  name: string;
  unitId: string | null;
}

/**
 * Whether `defaults` may be saved on `team`: each one exists and is within the team's Access (and
 * its unit's sharing). Refuses with a sentence naming the first problem.
 */
export function checkTeamDefaults(
  team: TeamAccess,
  defaults: TeamDefaults,
  resources: { providers: readonly ModelResource[]; environments: readonly EnvironmentResource[]; reviewers: readonly ReviewerChoice[] },
): Decision & { field?: keyof TeamDefaults } {
  if (defaults.model) {
    const [providerId, model] = defaults.model.split("::");
    const provider = resources.providers.find((p) => p.id === providerId);
    if (!provider || !model || !provider.models.includes(model)) return { allowed: false, field: "model", reason: "That default model no longer exists. Pick another one." };
    if (!teamAllows(team, "models", provider)) return { allowed: false, field: "model", reason: `${team.name} can't use ${provider.name}, so it can't be the default. Change the team's Access first, or pick another model.` };
  }
  if (defaults.environmentId) {
    const env = resources.environments.find((e) => e.id === defaults.environmentId);
    if (!env) return { allowed: false, field: "environmentId", reason: "That default environment no longer exists. Pick another one." };
    if (!teamAllows(team, "environments", env)) return { allowed: false, field: "environmentId", reason: `${team.name} can't use the ${env.name} environment, so it can't be the default. Change the team's Access first, or pick another environment.` };
  }
  for (const name of defaults.reviewers ?? []) {
    const r = resources.reviewers.find((x) => x.name === name);
    if (!r) return { allowed: false, field: "reviewers", reason: `There is no reviewer called ${name}.` };
    if (!reviewerOffered(r, team.unitId)) return { allowed: false, field: "reviewers", reason: `The ${name} reviewer belongs to another business unit, so ${team.name} can't use it.` };
  }
  return { allowed: true, reason: "Within the team's access" };
}

/**
 * What pickers preselect: the team's default model first (the first option is the preselected
 * one), and the team's default environment marked `isDefault` instead of the organization's. A
 * default the options don't include (Access narrowed, or the model was removed) is skipped.
 */
export function applyTeamDefaults<M extends { value: string }, E extends { id: string; isDefault: boolean }>(
  models: readonly M[],
  environments: readonly E[],
  defaults: TeamDefaults | null | undefined,
): { models: M[]; environments: E[] } {
  const model = defaults?.model ? models.find((m) => m.value === defaults.model) : undefined;
  const env = defaults?.environmentId ? environments.find((e) => e.id === defaults.environmentId) : undefined;
  return {
    models: model ? [model, ...models.filter((m) => m !== model)] : [...models],
    environments: env ? environments.map((e) => ({ ...e, isDefault: e === env })) : [...environments],
  };
}

/**
 * The environment for work nobody picked one for (a plan, a question, a review; gustwork#323): what
 * the pickers would preselect for `memberOf`, so the team's default, else the organization's, else
 * the first one they may use. When they may use none, it is still the organization's default: the
 * run is then refused with the reason, never started without the limits that environment sets.
 * Null when there is no such environment.
 */
export function defaultEnvironment<E extends EnvironmentResource & { isDefault: boolean }>(
  environments: readonly E[],
  teams: readonly TeamAccess[],
  memberOf: readonly string[],
  defaults: TeamDefaults | null | undefined,
): E | null {
  const options = applyTeamDefaults([], usable(environments, teams, memberOf, "environments"), defaults).environments;
  return options.find((e) => e.isDefault) ?? options[0] ?? environments.find((e) => e.isDefault) ?? null;
}

/**
 * "How to execute" in the hand-off dialog: a plan with one step (or none) is one pull request
 * (gustwork#195), otherwise the team's default, else a stack.
 */
export function handoffExecution(steps: number | undefined, team: HandoffExecution | null | undefined): HandoffExecution {
  if (steps !== undefined && steps <= 1) return "single";
  return team ?? "stack";
}

/** Reads `teams.defaults` as stored, dropping anything malformed. */
export function parseTeamDefaults(raw: unknown): TeamDefaults {
  const o = raw && typeof raw === "object" ? (raw as Record<string, unknown>) : {};
  const str = (v: unknown) => (typeof v === "string" && v ? v : null);
  const reviewers = Array.isArray(o.reviewers) ? [...new Set(o.reviewers.filter((r): r is string => typeof r === "string" && r !== ""))] : null;
  return {
    model: str(o.model),
    environmentId: str(o.environmentId),
    execution: isHandoffExecution(o.execution) ? o.execution : null,
    reviewers: reviewers?.length ? reviewers : null,
  };
}
