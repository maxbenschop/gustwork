/**
 * Which business unit owns a repository (gustwork#186, docs/business-units.md). Pure functions:
 * the web app and the worker load the rules (`repository_owners`) and ask these.
 *
 * - A rule is a full name ("acme/payments-api") or a pattern ("acme/payments-*") owned by one unit.
 * - A full name wins over any pattern; of two matching patterns the one with more fixed text wins
 *   ("acme/payments-*" over "acme/*"). Ties go to the alphabetically first pattern, so every
 *   caller picks the same owner.
 * - A repository no rule matches is the organization's. With no rules, every repository is.
 *
 * Who may use a repository is `canUse(…, "repos", …)` in access.ts, with the same rules as a model
 * provider: a unit's own repositories for its teams only, the organization's ones for a unit's
 * teams when the unit's Sharing includes them.
 */

export interface RepoRule {
  pattern: string;
  unitId: string;
}

/** "https://github.com/Acme/API.git" → "acme/api". Code hosts compare names without case. */
export function normalizeRepo(input: string): string {
  return input
    .trim()
    .replace(/^[a-z][a-z0-9+.-]*:\/\/[^/]+\//i, "")
    .replace(/\.git$/i, "")
    .replace(/^\/+|\/+$/g, "")
    .toLowerCase();
}

/** Checks and normalizes a rule typed by a person. Throws an Error whose message is a sentence for them. */
export function parseRepoPattern(input: string): string {
  const p = normalizeRepo(input);
  if (!p || p.length > 500 || /[\r\n\t]/.test(p) || !p.includes("/") || p.split("/").some((part) => part === "")) {
    throw new Error("Enter a repository like acme/payments-api, or a pattern like acme/payments-*.");
  }
  return p;
}

const fixedText = (pattern: string) => pattern.replaceAll("*", "").length;

/** Whether `repo` matches a full name or a pattern. "*" matches any run of characters, "/" included, so "acme/payments/*" covers GitLab subgroups. */
export function repoMatches(pattern: string, repo: string): boolean {
  const p = pattern.toLowerCase();
  const r = normalizeRepo(repo);
  if (!p.includes("*")) return p === r;
  const re = new RegExp(`^${p.split("*").map((s) => s.replace(/[.+?^${}()|[\]\\]/g, "\\$&")).join(".*")}$`);
  return re.test(r);
}

/** The rule that decides who owns `repo`, if any. */
export function owningRule<R extends RepoRule>(repo: string, rules: readonly R[]): R | undefined {
  const r = normalizeRepo(repo);
  const exact = rules.find((x) => !x.pattern.includes("*") && x.pattern.toLowerCase() === r);
  if (exact) return exact;
  return rules
    .filter((x) => x.pattern.includes("*") && repoMatches(x.pattern, r))
    .sort((a, b) => fixedText(b.pattern) - fixedText(a.pattern) || a.pattern.localeCompare(b.pattern))[0];
}

/** The unit that owns `repo`; null when it is the organization's. */
export function repoOwner(repo: string, rules: readonly RepoRule[]): string | null {
  return owningRule(repo, rules)?.unitId ?? null;
}

/** A repository as a resource for `canUse`: its normalized name as id, with its owner. */
export function repoResource(repo: string, rules: readonly RepoRule[]): { id: string; unitId: string | null } {
  return { id: normalizeRepo(repo), unitId: repoOwner(repo, rules) };
}

/** Parses Unit > Sharing > Repositories: "all", or one repository or pattern per line. */
export function repoSharingFromForm(mode: string | null, text: string): string[] | null {
  if (mode !== "selected") return null;
  const out: string[] = [];
  for (const line of text.split("\n")) {
    if (!line.trim()) continue;
    const p = parseRepoPattern(line);
    if (!out.includes(p)) out.push(p);
  }
  return out;
}
