/**
 * Per-team access to model providers, environments and tool servers (#16).
 * Pure functions: the web app and the worker load teams from the database
 * and ask these functions what a run may use.
 *
 * The model (docs/access-and-budgets.md):
 * - Each team says, per kind, "everything in the org" (null) or "only these"
 *   (a list of ids). New teams start with everything.
 * - What a workspace can use is decided by the team that owns it, whoever
 *   starts the run (`accessTeams`). A workspace without a team (admins only)
 *   falls back to the teams of the person starting the run: any of them
 *   allowing something is enough.
 * - Someone in no team may use only what every team allows. With no teams at
 *   all, everyone may use everything, exactly as before teams existed.
 * - Turning something off at org level (a disabled provider) always wins;
 *   callers check that first.
 * - Business units (units.ts, docs/business-units.md) add two rules on top.
 *   Something a unit owns can be used by that unit's teams only. And of the
 *   organization's things, a unit's teams may use at most what the
 *   organization shares with the unit (`unitAccess`), whatever their own list says.
 */

import type { Decision } from "./permissions";
import { normalizeRepo, repoMatches, repoResource, type RepoRule } from "./repos";

export const RESOURCE_KINDS = ["models", "environments", "tools"] as const;
export type ResourceKind = (typeof RESOURCE_KINDS)[number];
/**
 * What a business unit's Sharing can list: the kinds above, by id, and repositories, by name or
 * pattern (repos.ts, gustwork#186). A team's own Access list has no "repos" yet, so it allows every
 * repository its unit may use.
 */
export type ShareKind = ResourceKind | "repos";

/** Stored on each team and each business unit. A missing or null kind means "everything". */
export type TeamAccessConfig = Partial<Record<ShareKind, string[] | null>>;

export interface TeamAccess {
  id: string;
  name: string;
  access: TeamAccessConfig;
  /** The business unit the team is part of, if any. */
  unitId?: string | null;
  /** What the organization shares with that unit: the most this team's own list can allow. */
  unitAccess?: TeamAccessConfig | null;
}

/** A model provider, environment or tool server, with the business unit that owns it (null: the organization). */
export interface Resource {
  id: string;
  unitId: string | null;
}

const NOUN: Record<ShareKind, string> = { models: "model provider", environments: "environment", tools: "tool server", repos: "repository" };

/** The teams whose access applies to a run: the workspace's team, else the person's own teams. */
export function accessTeams(ws: { teamId: string | null } | null | undefined, memberOf: readonly string[]): readonly string[] {
  return ws?.teamId ? [ws.teamId] : memberOf;
}

/** Whether a list allows `id`. Repositories are listed by name or pattern; everything else by id. */
const listed = (list: readonly string[] | null | undefined, id: string, kind: ShareKind) =>
  list == null || (kind === "repos" ? list.some((p) => repoMatches(p, id)) : list.includes(id));

/** Whether one team may use one resource. */
export function teamAllows(team: TeamAccess, kind: ShareKind, resource: Resource): boolean {
  // A unit's own things never leave the unit; the organization's reach a unit's teams only when shared with the unit.
  if (resource.unitId ? team.unitId !== resource.unitId : team.unitId != null && !listed(team.unitAccess?.[kind], resource.id, kind)) return false;
  return listed(team.access[kind], resource.id, kind);
}

/** Which teams may use a resource: everyone (every team allows it), or the names of the teams that do. */
export function accessSummary(teams: readonly TeamAccess[], kind: ResourceKind, resource: Resource): { everyone: true } | { everyone: false; teams: string[] } {
  const allowed = teams.filter((t) => teamAllows(t, kind, resource));
  if (allowed.length === teams.length && !resource.unitId) return { everyone: true };
  return { everyone: false, teams: allowed.map((t) => t.name) };
}

/** Short text for the Access column: "Everyone", "Payments", "2 teams", "No teams". */
export function accessLabel(summary: ReturnType<typeof accessSummary>): string {
  if (summary.everyone) return "Everyone";
  if (summary.teams.length === 0) return "No teams";
  if (summary.teams.length === 1) return summary.teams[0]!;
  return `${summary.teams.length} teams`;
}

/** Whether someone in `memberOf` (team ids) may use a resource. */
export function canUse(teams: readonly TeamAccess[], memberOf: readonly string[], kind: ShareKind, resource: Resource): boolean {
  const mine = teams.filter((t) => memberOf.includes(t.id));
  // Outside every team: only what every team's own list allows, which is never something one unit owns.
  // What the organization shares with a unit (`unitAccess`) limits that unit's teams, not people outside them.
  if (mine.length === 0) return !resource.unitId && teams.every((t) => listed(t.access[kind], resource.id, kind));
  return mine.some((t) => teamAllows(t, kind, resource));
}

/** The allowed subset of `items`, in order. */
export function usable<T extends Resource>(items: readonly T[], teams: readonly TeamAccess[], memberOf: readonly string[], kind: ShareKind): T[] {
  return items.filter((i) => canUse(teams, memberOf, kind, i));
}

/**
 * Fallbacks some team may not follow: for each fallback provider, the teams that may use `primary`
 * but not it. The worker leaves such a fallback out of those teams' runs (gustwork#184), so the
 * Routing dialog warns about it.
 */
export function fallbackGaps<T extends Resource>(teams: readonly TeamAccess[], primary: Resource, fallbacks: readonly T[]): { fallback: T; teams: string[] }[] {
  const users = teams.filter((t) => teamAllows(t, "models", primary));
  // Runs on a workspace without a team, started by someone in no team, follow `canUse` with no teams.
  const outsiders = canUse(teams, [], "models", primary);
  return fallbacks
    .map((fallback) => {
      const names = users.filter((t) => !teamAllows(t, "models", fallback)).map((t) => t.name);
      if (outsiders && !canUse(teams, [], "models", fallback)) names.push(OUTSIDERS);
      return { fallback, teams: names };
    })
    .filter((g) => g.teams.length > 0);
}

const OUTSIDERS = "People outside a team";

/** "Checkout and people outside a team can't use Cloud, so their runs skip that fallback." */
export function fallbackGapSentence(gap: { fallback: { name: string }; teams: readonly string[] }): string {
  const names = gap.teams.map((n, i) => (i > 0 && n === OUTSIDERS ? n.toLowerCase() : n));
  const who = names.length <= 2 ? names.join(" and ") : `${names.slice(0, -1).join(", ")} and ${names.at(-1)}`;
  const solo = names.length === 1 && names[0] !== OUTSIDERS;
  return `${who} can't use ${gap.fallback.name}, so ${solo ? "its" : "their"} runs skip that fallback.`;
}

/** The sentence shown when someone picks something their teams can't use. */
export function checkUse(teams: readonly TeamAccess[], memberOf: readonly string[], kind: ShareKind, resource: Resource & { name: string }): Decision {
  if (canUse(teams, memberOf, kind, resource)) return { allowed: true, reason: "Allowed for your team" };
  const mine = teams.filter((t) => memberOf.includes(t.id)).map((t) => t.name);
  const who = mine.length === 0 ? "People outside a team" : mine.length === 1 ? mine[0]! : mine.join(" and ");
  // "Payments can't use the deploy environment." Workspaces owned by a team speak for that team.
  return { allowed: false, reason: `${who} can't use the ${resource.name} ${NOUN[kind]}.` };
}

/**
 * Whether a workspace or docs source for `memberOf` (a workspace's team, or [] for one without a
 * team) may be on `repo`, with the reason in a sentence when not (gustwork#186):
 * "Checkout can't use acme/risk-engine: it belongs to the Risk business unit."
 */
export function checkRepo(
  teams: readonly TeamAccess[],
  memberOf: readonly string[],
  repo: string,
  rules: readonly RepoRule[],
  unitName: (unitId: string) => string,
): Decision {
  const resource = repoResource(repo, rules);
  if (canUse(teams, memberOf, "repos", resource)) return { allowed: true, reason: "Allowed for your team" };
  const mine = teams.filter((t) => memberOf.includes(t.id));
  const who = mine.length === 0 ? "A workspace without a team" : mine.length === 1 ? mine[0]!.name : mine.map((t) => t.name).join(" and ");
  const unit = mine.find((t) => t.unitId)?.unitId;
  const why = resource.unitId
    ? `it belongs to the ${unitName(resource.unitId)} business unit`
    : `the organization doesn't share it with the ${unit ? unitName(unit) : "team's"} business unit`;
  return { allowed: false, reason: `${who} can't use ${normalizeRepo(repo)}: ${why}.` };
}

/** Whether anything limits who may use which repository: an owner rule, or a list in a unit's Sharing. Without either, every team may use every repository. */
export function reposLimited(teams: readonly TeamAccess[], rules: readonly RepoRule[]): boolean {
  return rules.length > 0 || teams.some((t) => t.unitAccess?.repos != null || t.access.repos != null);
}

/**
 * Of `repos`, the ones `memberOf` may use, for code search. Null when nothing limits repositories
 * at all (no owner rules, no unit's Sharing lists them), so callers leave out the filter and an
 * install without business units searches exactly as before. Otherwise always a list, even when
 * it holds every one of `repos`: a repository indexed later is then not searched until it is checked.
 */
export function usableRepos(repos: readonly string[], teams: readonly TeamAccess[], memberOf: readonly string[], rules: readonly RepoRule[]): string[] | null {
  if (!reposLimited(teams, rules)) return null;
  return repos.filter((r) => canUse(teams, memberOf, "repos", repoResource(r, rules)));
}

/** Parses the form on Team > Access: `<kind>Mode` is "all" or "selected", `<kind>` holds the checked ids. */
export function accessFromForm(get: (key: string) => string | null, getAll: (key: string) => string[]): TeamAccessConfig {
  const out: TeamAccessConfig = {};
  for (const kind of RESOURCE_KINDS) {
    out[kind] = get(`${kind}Mode`) === "selected" ? [...new Set(getAll(kind).filter(Boolean))] : null;
  }
  return out;
}
