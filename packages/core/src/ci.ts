import type { CodeHostKind } from "./code-host";
import type { CiOutcome, CiStatus } from "./ports";

/**
 * A workspace's CI settings (gustwork#196): whether runs wait for CI at all, and how many CI fix
 * pushes one run may make across all its pull requests. Unset means wait, with no cap beyond each
 * step's own `maxRounds`.
 */
export interface CiSettings {
  /** False: runs don't poll CI. Local checks still run before each push; PRs are marked not checked by CI. */
  wait: boolean;
  /** At most this many CI fix pushes per run, across a stack. Null: no cap. 0: never fix CI. */
  maxFixes: number | null;
  /** Check name patterns the CI loop never waits for or fixes (gustwork#210, `parseIgnoredChecks`), on top of the repository's own in `.gustwork/config.yml`. */
  ignoreChecks?: string[];
}

export const DEFAULT_CI_SETTINGS: CiSettings = { wait: true, maxFixes: null };

/** The highest cap the settings offer; above it the blueprint's per-PR rounds are the real limit. */
export const MAX_CI_FIXES = 10;

/**
 * How long a commit may go without any check, status or pipeline reporting before a repository
 * with no CI config is taken to have no CI. Short enough that a run reaches review within five
 * minutes of opening its PR; CI that is configured gets the step's whole timeout as before.
 */
export const NO_CI_GRACE_MINUTES = 3;

/**
 * How long a commit may go without any check, status or pipeline reporting when the repository has
 * a config file of a CI system the code host doesn't run itself. Such a system says that it started,
 * or is queued, long before this. One that isn't connected to the repository never says anything,
 * and would hold the run until its CI timeout.
 */
export const OTHER_CI_GRACE_MINUTES = 20;

/**
 * Where CI systems keep their config in a repository, as `git ls-files` pathspecs. A repository
 * with none of these whose commits get no checks has no CI. CI configured only on a server
 * (a Jenkins job without a Jenkinsfile) reports a pending status within the grace period, or the
 * run moves on without it.
 */
export const CI_CONFIG_PATHSPECS = [
  ".github/workflows/*.yml",
  ".github/workflows/*.yaml",
  ".gitlab-ci.yml",
  ".circleci/config.yml",
  ".buildkite/*",
  "azure-pipelines.yml",
  "azure-pipelines.yaml",
  ".azure-pipelines/*",
  "bitbucket-pipelines.yml",
  "Jenkinsfile",
  ".travis.yml",
  ".drone.yml",
  ".woodpecker.yml",
  ".woodpecker/*",
  "appveyor.yml",
  ".appveyor.yml",
  ".teamcity/*",
  "cloudbuild.yaml",
  "cloudbuild.yml",
  ".semaphore/semaphore.yml",
  "bitrise.yml",
  "codemagic.yaml",
];

/**
 * Whether the code host itself runs the CI that `file` (found with CI_CONFIG_PATHSPECS) configures,
 * and so knows when nothing ran (`CiStatus.unchecked`). Another system's config means a check may
 * still come from there, whatever the host says. GitHub's and GitLab's adapters say it so far.
 */
export function isHostCiConfig(host: CodeHostKind | undefined, file: string): boolean {
  if (host === "gitlab") return file === ".gitlab-ci.yml";
  return (host ?? "github") === "github" && file.startsWith(".github/workflows/");
}

/** The run page's one-line summary of how CI went, from the run's `ci.result` events. Null when the run never waited for CI. */
export function describeCi(results: { outcome: CiOutcome; fixesUsed: number; maxFixes?: number; ignored?: IgnoredCheck[] }[], t: { abbr: string; abbrs: string; ciRun: string } = { abbr: "PR", abbrs: "PRs", ciRun: "workflow" }): string | null {
  if (!results.length) return null;
  const last = results.at(-1)!;
  const count = (o: CiOutcome) => results.filter((r) => r.outcome === o).length;
  const parts: string[] = [];
  if (count("not_waited")) parts.push("Not waited for (workspace setting)");
  else if (count("no_ci")) parts.push("No CI configured");
  const some = (n: number) => (n === 1 ? `1 ${t.abbr}` : `${n} ${t.abbrs}`);
  for (const [o, why] of [["only_ignored", "every check is on the ignore list"], ["not_run", `no ${t.ciRun} ran`], ["skipped", "every check that counts was skipped"]] as const) {
    const n = count(o);
    if (n) parts.push(n === results.length ? `Not checked: ${why}` : `${some(n)} not checked: ${why}`);
  }
  if (count("not_fixed")) parts.push(`${some(count("not_fixed"))} left failing`);
  if (last.maxFixes !== undefined) parts.push(`${last.fixesUsed} of ${last.maxFixes} ${last.maxFixes === 1 ? "fix push" : "fix pushes"} used`);
  else if (!parts.length) parts.push(last.fixesUsed ? `Passed after ${last.fixesUsed === 1 ? "1 fix push" : `${last.fixesUsed} fix pushes`}` : "Passed");
  const ignored = new Set(results.flatMap((r) => r.ignored ?? []).map((c) => c.name)).size;
  if (ignored) parts.push(ignored === 1 ? "1 check ignored" : `${ignored} checks ignored`);
  return parts.join(" · ");
}

/** One check on a commit as the code host reports it, whatever the host calls it: a check run, a commit status, a pipeline job, a build. */
export interface CiCheck {
  name: string;
  state: "pending" | "passed" | "failed";
  /**
   * Whether the branch the change merges into requires this check (gustwork#210): GitHub's branch
   * protection and rulesets, Bitbucket Data Center's required builds, Azure DevOps' required build
   * validation and status policies. Undefined when the host can't say, wasn't told the base
   * branch, or the branch requires no check at all: every check then counts, as before.
   */
  required?: boolean;
  /** A finished check that gave no verdict: its job was skipped, or it ended neutral. Hosts count it as passed. */
  skipped?: boolean;
  /** A failed check that was cancelled before it had a verdict, as CI does with a commit once a newer one is pushed. */
  cancelled?: boolean;
}

/**
 * A check that didn't pass and that the CI loop leaves alone: the base branch doesn't require it
 * ("optional"), its name is on an ignore list ("ignored"), or the branch requires it and nothing
 * ever reported for it on this commit ("missing").
 */
export interface IgnoredCheck {
  name: string;
  state: "pending" | "failed";
  why: "optional" | "ignored" | "missing";
}

/** The most patterns one ignore list holds, and the longest one. */
export const MAX_IGNORED_CHECKS = 50;
export const MAX_IGNORED_CHECK_LENGTH = 200;

/**
 * An ignore list as people write it: one check name pattern per line or list entry. `*` stands
 * for any run of characters and everything else is literal; names are matched whole, without
 * regard to case. Blank entries and repeats are dropped. Throws a message a person can act on.
 */
export function parseIgnoredChecks(input: string | readonly string[]): string[] {
  const out: string[] = [];
  const seen = new Set<string>();
  for (const raw of typeof input === "string" ? input.split(/\r?\n/) : input) {
    const p = raw.trim();
    if (!p || seen.has(p.toLowerCase())) continue;
    if (p.length > MAX_IGNORED_CHECK_LENGTH) throw new Error(`A check name pattern can be ${MAX_IGNORED_CHECK_LENGTH} characters at most`);
    if (/^\*+$/.test(p)) throw new Error(`"${p}" would ignore every check. To skip CI altogether, turn on "Don't wait for CI"`);
    seen.add(p.toLowerCase());
    out.push(p);
  }
  if (out.length > MAX_IGNORED_CHECKS) throw new Error(`An ignore list can hold ${MAX_IGNORED_CHECKS} patterns at most`);
  return out;
}

/** Whether a check's name matches one of an ignore list's patterns (`parseIgnoredChecks`). */
export function ignoresCheck(patterns: readonly string[], name: string): boolean {
  const n = name.trim().toLowerCase();
  return patterns.some((p) => {
    const parts = p.trim().toLowerCase().split("*");
    if (parts.length === 1) return parts[0] === n;
    const first = parts[0]!;
    const last = parts.at(-1)!;
    if (!n.startsWith(first) || n.length < first.length + last.length || !n.endsWith(last)) return false;
    let at = first.length;
    const end = n.length - last.length;
    for (const part of parts.slice(1, -1)) {
      const found = n.indexOf(part, at);
      if (found < 0 || found + part.length > end) return false;
      at = found + part.length;
    }
    return true;
  });
}

/**
 * How long a required check that nothing has reported for is waited on after every other check
 * that counts passed (or, when no required check has reported at all, after anything else did). Code hosts list a check as soon as its job is queued, so one that is still missing after
 * this long isn't coming for this commit: a workflow that skips drafts or only runs for some paths.
 * The exception is a job that waits for others, which GitHub lists once those are done: while its
 * workflow is unfinished (`mayStillCome`) the wait goes on.
 * The run then goes on without it, and says so.
 */
export const REQUIRED_CHECK_GRACE_MINUTES = 10;

/**
 * A check an adapter hands to `judgeCi`. `expected` marks one the base branch requires that hasn't
 * reported yet, `more` an unfinished one whose workflow may still add checks that aren't listed.
 */
export type JudgedCheck = CiCheck & { expected?: boolean; more?: boolean };

/**
 * The verdict on a commit from its checks, the same on every code host (gustwork#210):
 *
 * - A check whose name is on the ignore list never counts.
 * - When the host says which checks the base branch requires (any check has `required: true`),
 *   only those count. Otherwise every check counts.
 * - Pending while a check that counts is unfinished; `none` while none of them has reported, so
 *   an ignored check that reports first isn't mistaken for all of CI.
 * - A required check nothing has reported for (`expected`) is waited for once every check that
 *   counts and did report has passed, or once only checks that don't count have reported: the
 *   status is pending with `awaiting`. The engine gives it REQUIRED_CHECK_GRACE_MINUTES, and
 *   longer while a check that isn't on the ignore list has `more` to come (`mayStillCome`).
 * - When the host names required checks and none of them is among `all` (the engine gave up on
 *   them, or the host won't start them for this commit), every check counts again, on purpose:
 *   the checks that did report are all there is to judge the commit by, and a run must not call
 *   CI passed without one check behind it. The ignore list still applies. The same holds when
 *   every required check is on the ignore list (a gate that waits on a person): the optional
 *   checks are then what is left to judge by.
 * - When checks have reported and every one of them is on the ignore list, with no required check
 *   left to wait for, the status is pending with `none` and `onlyIgnored`: nothing that counts is
 *   known to be coming. The engine waits REQUIRED_CHECK_GRACE_MINUTES for one, then ends the
 *   wait as not checked by CI instead of running to the timeout.
 * - When every check that counts was `skipped`, nothing was tested: the status is pending with
 *   `unchecked`, not a success, though a code host takes such a check as passed. So it is when
 *   nothing has reported and the adapter says that the host's own CI started nothing (`started`).
 * - Failed checks that count are described for the fix agent with `describe`, in order.
 *
 * The checks left out that didn't pass come back as `ignored`, for the log and the run page.
 */
export async function judgeCi<T extends JudgedCheck>(all: readonly T[], opts: { ignore?: readonly string[]; started?: boolean }, describe: (failed: T, index: number) => string | Promise<string>): Promise<CiStatus> {
  const onList = (c: T) => !!opts.ignore?.length && ignoresCheck(opts.ignore, c.name);
  // Required checks decide only while one of them is off the ignore list: otherwise nothing would ever count.
  const told = all.some((c) => c.required === true && !onList(c));
  const counts: T[] = [];
  const ignored: IgnoredCheck[] = [];
  for (const c of all) {
    const why: IgnoredCheck["why"] | undefined = onList(c) ? "ignored" : told && c.required !== true ? "optional" : undefined;
    if (!why) counts.push(c);
    else if (c.state !== "passed" && !c.expected) ignored.push({ name: c.name, state: c.state, why });
  }
  const mayStillCome = all.some((c) => c.more && !onList(c)) ? { mayStillCome: true } : {};
  const extra = {
    ...(all.length ? { list: all.map((c) => ({ name: c.name, state: c.state, ...(c.required === undefined ? {} : { required: c.required }), ...(c.skipped ? { skipped: true } : {}) })) } : {}),
    ...(ignored.length ? { ignored } : {}),
  };
  if (!counts.some((c) => !c.expected)) {
    // Nothing that counts has reported. When a check that doesn't count has (an optional one, one on
    // the ignore list), the commit does have CI, and the required checks are what is missing: they
    // get the grace period too, or a required check that never comes holds the run to its timeout.
    const awaiting = counts.map((c) => c.name);
    if (awaiting.length && all.some((c) => !c.expected)) return { state: "pending", failures: "", awaiting, ...mayStillCome, ...extra };
    // Checks did report, and all of them are on the ignore list: nothing that counts is known to be coming.
    const onlyIgnored = !counts.length && all.some((c) => !c.expected);
    return { state: "pending", failures: "", none: true, ...(onlyIgnored ? { onlyIgnored } : opts.started === false ? { unchecked: "not_run" as const } : {}), ...extra };
  }
  if (counts.some((c) => c.state === "pending" && !c.expected)) return { state: "pending", failures: "", ...extra };
  const failed = counts.filter((c) => c.state === "failed");
  const checks = { passed: counts.filter((c) => c.state === "passed").length, total: counts.length };
  // A failure is one whether or not a required check is still to report: nothing is gained by waiting for it.
  if (failed.length) {
    const failures: string[] = [];
    for (const [i, c] of failed.entries()) failures.push(await describe(c, i));
    return { state: "failure", failures: failures.join("\n\n"), checks, ...(failed.every((c) => c.cancelled) ? { cancelled: true } : {}), ...extra };
  }
  const awaiting = counts.filter((c) => c.expected).map((c) => c.name);
  if (awaiting.length) return { state: "pending", failures: "", awaiting, ...mayStillCome, ...extra };
  if (counts.every((c) => c.skipped)) return { state: "pending", failures: "", unchecked: "skipped", ...extra };
  return { state: "success", failures: "", checks, ...extra };
}

/** "coverage failed (not required), preview still running (on the ignore list)": the checks a wait for CI left out, for logs and the run page. */
export function describeIgnored(ignored: readonly IgnoredCheck[], max = 8): string {
  const shown = ignored
    .slice(0, max)
    .map((c) => (c.why === "missing" ? `${c.name} never reported (required)` : `${c.name} ${c.state === "failed" ? "failed" : "still running"} (${c.why === "optional" ? "not required" : "on the ignore list"})`));
  if (ignored.length > max) shown.push(`${ignored.length - max} more`);
  return shown.join(", ");
}

/**
 * What the code host tells Gustwork about required checks, in a sentence for the workspace's CI
 * settings: why the ignore list is the only lever on some hosts and a fallback on the others.
 */
export function requiredChecksNote(kind: CodeHostKind): string {
  switch (kind) {
    case "github":
      return "Where a branch's protection or rulesets name required status checks, agents already wait for and fix those only.";
    case "bitbucket-dc":
      return "Where a branch has required builds, agents already wait for and fix those only.";
    case "azure-devops":
      return "Where a branch has required build validation or status policies, agents already wait for and fix those only.";
    case "gitlab":
      return "GitLab has no list of required checks. Jobs that are allowed to fail are left out already, as are manual jobs and the jobs behind them when a merge doesn't need them. Every other job counts.";
    case "bitbucket":
      return "Bitbucket Cloud's merge checks count builds without naming them, so every build counts unless it is listed here.";
  }
}
