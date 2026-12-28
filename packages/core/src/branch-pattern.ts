/**
 * Agent branch names (#183). An organization sets a pattern, a workspace may
 * override it: `bot/{issue}-{slug}` gives `bot/ENG-12-fix-login-3fa9c1`.
 *
 * The pattern's fixed text before the first placeholder is the run's branch
 * prefix. It is a security boundary: it is stored on the run when the run is
 * created, and the git gateway lets the run push only its own branch, which
 * must start with that prefix (packages/egress/src/git.ts). Changing a pattern
 * later never touches runs that already have a branch.
 */

/**
 * The default prefix of agent branches, and the prefix of every run from before
 * branch patterns. A run's own prefix is stored on it (`runs.branch_prefix`).
 */
export const RUN_BRANCH_PREFIX = "gustwork/";

export const BRANCH_PLACEHOLDERS = ["prefix", "slug", "issue", "random"] as const;
export type BranchPlaceholder = (typeof BRANCH_PLACEHOLDERS)[number];

/** What every organization starts with: the branches Gustwork always made. */
export const DEFAULT_BRANCH_PATTERN = `${RUN_BRANCH_PREFIX}{slug}-{random}`;

export const MAX_BRANCH_PATTERN = 100;

/**
 * Names a prefix may not start with, as its first path segment: pushing under
 * them could touch a branch a team protects. The workspace's base branch is
 * checked too.
 */
export const PROTECTED_BRANCH_NAMES = ["main", "master", "trunk", "develop", "development", "dev", "release", "releases", "production", "prod", "staging", "head", "hotfix", "hotfixes", "gh-pages"] as const;

export type BranchPatternCheck = { ok: true; pattern: string; prefix: string } | { ok: false; error: string };

const PLACEHOLDER = /\{([^{}]*)\}/g;
const LITERAL = /^[A-Za-z0-9._/-]*$/;

/**
 * Checks a pattern and works out its fixed prefix. `{prefix}` (only at the
 * start) stands for the prefix one level up: in a workspace pattern, the
 * organization's; in the organization's, `gustwork/`. The returned pattern has
 * it filled in, and ends with `{random}` (appended when missing), so every run
 * gets a branch of its own.
 */
export function checkBranchPattern(input: string, opts: { parentPrefix?: string; baseBranch?: string } = {}): BranchPatternCheck {
  const fail = (error: string): BranchPatternCheck => ({ ok: false, error });
  const raw = input.trim();
  if (!raw) return fail("Enter a pattern, like bot/{slug}.");
  if (raw.length > MAX_BRANCH_PATTERN) return fail(`Keep the pattern under ${MAX_BRANCH_PATTERN} characters.`);

  for (const m of raw.matchAll(PLACEHOLDER)) {
    if (!(BRANCH_PLACEHOLDERS as readonly string[]).includes(m[1]!)) return fail(`{${m[1]}} isn't a placeholder. Use {prefix}, {slug}, {issue} or {random}.`);
    if (m[1] === "prefix" && m.index !== 0) return fail("{prefix} can only come first.");
  }
  let pattern = raw.startsWith("{prefix}") ? `${opts.parentPrefix ?? RUN_BRANCH_PREFIX}${raw.slice("{prefix}".length)}` : raw;
  const literals = pattern.split(PLACEHOLDER).filter((_, i) => i % 2 === 0);
  if (literals.some((l) => /[{}]/.test(l))) return fail("Placeholders are written in braces, like {slug}.");
  if (!literals.every((l) => LITERAL.test(l))) return fail("Use only letters, digits, -, _, . and / outside placeholders. Wildcards and spaces aren't allowed.");
  if (!pattern.includes("{random}")) pattern = /[-_./]$/.test(pattern) ? `${pattern}{random}` : `${pattern}-{random}`;

  const prefix = pattern.slice(0, pattern.indexOf("{"));
  if (!prefix) return fail("Start the pattern with fixed text, like bot/. Gustwork lets agents push only to branches that start with it.");
  const whole = pattern.replace(PLACEHOLDER, "x");
  if (whole.includes("..") || whole.includes("//")) return fail("A branch name can't contain .. or //.");
  if (/^[-./]/.test(whole)) return fail("A branch name can't start with -, . or /.");
  if (/\/$|\.lock(\/|$)|\/\./.test(whole)) return fail("A branch name can't end with / or .lock, or have a part that starts with a dot.");
  if (/^refs\//i.test(prefix)) return fail("Leave out refs/: the pattern names a branch.");
  // "release/", "main-", "Main/": the first part of the prefix, without a trailing separator.
  const first = prefix.split("/")[0]!.replace(/[-_.]+$/, "").toLowerCase();
  const reserved: string[] = [...PROTECTED_BRANCH_NAMES, ...(opts.baseBranch ? [opts.baseBranch.split("/")[0]!.toLowerCase()] : [])];
  if (reserved.includes(first)) return fail(`Branches under ${first} are usually protected. Pick a prefix of Gustwork's own, like bot/.`);
  return { ok: true, pattern, prefix };
}

/** The fixed prefix of a pattern that passed `checkBranchPattern`. */
export function branchPatternPrefix(pattern: string): string {
  return pattern.slice(0, pattern.indexOf("{"));
}

export interface BranchPatternSettings {
  /** The organization's pattern; null for the default. */
  organization?: string | null;
  /** The workspace's own pattern; null to use the organization's. */
  workspace?: string | null;
  baseBranch?: string;
}

/**
 * The pattern new runs in a workspace use, and its prefix. A stored pattern
 * that no longer passes the checks (they may have tightened) falls back to
 * the level above, and finally to the default, so a run never fails for it.
 */
export function effectiveBranchPattern(s: BranchPatternSettings): { pattern: string; prefix: string } {
  const fallback = { pattern: DEFAULT_BRANCH_PATTERN, prefix: RUN_BRANCH_PREFIX };
  const org = s.organization ? checkBranchPattern(s.organization) : undefined;
  const top = org?.ok ? { pattern: org.pattern, prefix: org.prefix } : fallback;
  const ws = s.workspace ? checkBranchPattern(s.workspace, { parentPrefix: top.prefix, baseBranch: s.baseBranch }) : undefined;
  return ws?.ok ? { pattern: ws.pattern, prefix: ws.prefix } : top;
}

const slugOf = (s: string) => s.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+/, "").slice(0, 40).replace(/-+$/, "");
const issueOf = (s: string) => s.replace(/[^A-Za-z0-9]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 40).replace(/-+$/, "");

export interface BranchValues {
  /** Free text, made into a slug (the plan title, the blueprint name). */
  title: string;
  /** The tracker's key ("ENG-12") or the issue number ("#183" gives "183"). Left out, `{issue}` and the separator after it go. */
  issue?: string | null;
  /** Six hex characters by default; pass one in tests. */
  random: string;
  /** For an empty slug. */
  fallback?: string;
}

/** A branch name from a checked pattern. The prefix is always kept as written. */
export function renderBranch(pattern: string, v: BranchValues): string {
  const prefix = branchPatternPrefix(pattern);
  const values: Record<string, string> = { slug: slugOf(v.title) || v.fallback || "work", issue: issueOf(v.issue ?? ""), random: v.random };
  const tail = pattern
    .slice(prefix.length)
    .replace(PLACEHOLDER, (_, name: string) => values[name] ?? "")
    .replace(/[-_.]*\/[-_./]*/g, "/")
    .replace(/-{2,}/g, "-")
    .replace(/^[-_./]+|[-_./]+$/g, "");
  return `${prefix}${tail || v.random}`;
}

/** A new branch for a run: its name, and the prefix to store on the run. */
export function newRunBranch(s: BranchPatternSettings, v: BranchValues): { branch: string; prefix: string } {
  const { pattern, prefix } = effectiveBranchPattern(s);
  return { branch: renderBranch(pattern, v), prefix };
}

/** An example for settings pages: what a run for an issue would get. */
export function exampleBranch(pattern: string): string {
  return renderBranch(pattern, { title: "Fix login redirect", issue: "ENG-12", random: "3fa9c1" });
}
