/**
 * Ownership rules (gustwork#218, docs/config-as-code.md "Ownership rules"): "repositories matching
 * acme/risk-* belong to team Risk". Pure functions: the worker loads the rules and the repositories
 * the GitHub App can read, and asks these which workspaces to create.
 *
 * - A rule is a full name ("acme/payments-api") or a pattern ("acme/payments-*", "*" matches any run
 *   of characters, "/" included), with the team that owns what it matches.
 * - Of several matching rules the most specific wins, as for business unit ownership (repos.ts): a full
 *   name over any pattern, then the pattern with more fixed text, then the alphabetically first one.
 * - A rule only creates workspaces for repositories that have none yet. A workspace made by hand is
 *   never taken over, and one the rule made keeps following it ("Managed by rule").
 */
import type { CodeRepo } from "./ports";
import { normalizeRepo, repoMatches } from "./repos";

export interface OwnershipRule {
  id: string;
  name: string;
  /** Lower case, as `parseRepoPattern` returns it. */
  pattern: string;
  teamId: string;
}

const fixedText = (pattern: string) => pattern.replaceAll("*", "").length;

/** The rule that owns `repo`, if any. */
export function ownershipRuleFor<R extends Pick<OwnershipRule, "name" | "pattern">>(repo: string, rules: readonly R[]): R | undefined {
  const r = normalizeRepo(repo);
  const exact = rules.filter((x) => !x.pattern.includes("*") && x.pattern.toLowerCase() === r).sort((a, b) => a.name.localeCompare(b.name))[0];
  if (exact) return exact;
  return rules
    .filter((x) => x.pattern.includes("*") && repoMatches(x.pattern, r))
    .sort((a, b) => fixedText(b.pattern) - fixedText(a.pattern) || a.pattern.localeCompare(b.pattern) || a.name.localeCompare(b.name))[0];
}

export interface RuleWorkspace<R extends OwnershipRule = OwnershipRule> {
  repo: string;
  baseBranch: string;
  rule: R;
}

/**
 * The workspaces one App sync should create: a repository the host lists, that a rule matches, and
 * that no workspace uses yet (`taken`, any case). Archived repositories get none. Sorted by name.
 */
export function ruleWorkspaces<R extends OwnershipRule>(reachable: readonly CodeRepo[], taken: Iterable<string>, rules: readonly R[]): RuleWorkspace<R>[] {
  if (!rules.length) return [];
  const used = new Set([...taken].map(normalizeRepo));
  const out = new Map<string, RuleWorkspace<R>>();
  for (const r of reachable) {
    const key = normalizeRepo(r.repo);
    if (r.archived || used.has(key) || out.has(key)) continue;
    const rule = ownershipRuleFor(r.repo, rules);
    if (rule) out.set(key, { repo: r.repo, baseBranch: r.defaultBranch || "main", rule });
  }
  return [...out.values()].sort((a, b) => a.repo.localeCompare(b.repo));
}

/** What the web app says on a workspace a rule manages, and why it can't be moved by hand. */
export const managedByRuleNote = (rule: string) => `Managed by rule ${rule}: the rule decides its team. Change or remove the rule in your configuration to move it.`;
