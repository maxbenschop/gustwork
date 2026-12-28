/**
 * The review inbox (docs/design/README.md, "Reviews"): who should review an
 * agent's pull request, how risky and how big it is, and in which order the
 * queue should be worked through. Pure functions only: the worker and the web
 * app load the rows and ask these functions.
 */

// ---------------------------------------------------------------------------
// CODEOWNERS
// ---------------------------------------------------------------------------

export interface CodeownersRule {
  pattern: string;
  owners: string[];
}

/** Where GitHub looks for the file, in its order. */
export const CODEOWNERS_PATHS = [".github/CODEOWNERS", "CODEOWNERS", "docs/CODEOWNERS"] as const;

export function parseCodeowners(text: string): CodeownersRule[] {
  const rules: CodeownersRule[] = [];
  for (const raw of text.split("\n")) {
    const line = raw.replace(/(^|\s)#.*$/, "").trim();
    if (!line) continue;
    const [pattern, ...owners] = line.split(/\s+/);
    // A pattern with no owners is valid: it means "nobody owns this", and still wins over earlier rules.
    rules.push({ pattern: pattern!, owners });
  }
  return rules;
}

const regexCache = new Map<string, RegExp>();

/** GitHub's CODEOWNERS pattern syntax (a subset of .gitignore). */
export function patternRegex(pattern: string): RegExp {
  const hit = regexCache.get(pattern);
  if (hit) return hit;
  let p = pattern;
  const dirOnly = p.endsWith("/");
  // "docs/*" means files directly in docs/, not deeper (GitHub differs from .gitignore here).
  const shallow = p.endsWith("/*");
  if (dirOnly) p = p.slice(0, -1);
  // A slash at the start or in the middle anchors the pattern to the repository root.
  const anchored = p.startsWith("/") || p.includes("/");
  if (p.startsWith("/")) p = p.slice(1);
  let body = "";
  for (let i = 0; i < p.length; i++) {
    const c = p[i]!;
    if (c === "*" && p[i + 1] === "*") {
      if (p[i + 2] === "/") {
        body += "(?:.*/)?";
        i += 2;
      } else {
        body += ".*";
        i += 1;
      }
    } else if (c === "*") body += "[^/]*";
    else if (c === "?") body += "[^/]";
    else body += c.replace(/[.+^${}()|[\]\\]/g, "\\$&");
  }
  const re = new RegExp(`^${anchored ? "" : "(?:.*/)?"}${body}${dirOnly ? "/.*" : shallow ? "" : "(?:/.*)?"}$`);
  regexCache.set(pattern, re);
  return re;
}

/** The rule that decides who owns `path`: the last matching one, as on GitHub. */
export function ruleFor(rules: readonly CodeownersRule[], path: string): CodeownersRule | undefined {
  for (let i = rules.length - 1; i >= 0; i--) if (patternRegex(rules[i]!.pattern).test(path)) return rules[i];
  return undefined;
}

export interface OwnerShare {
  /** As written in CODEOWNERS: "@org/team", "@login" or an email address. */
  owner: string;
  /** How many of the changed files this owner owns. */
  files: number;
  /** The pattern that matched the most of them, to explain the request ("owns `payments/ledger/`"). */
  pattern: string;
}

/** Owners of a set of changed files, the owner of the most files first. */
export function ownersOf(rules: readonly CodeownersRule[], files: readonly string[]): OwnerShare[] {
  const acc = new Map<string, { files: number; patterns: Map<string, number> }>();
  for (const f of files) {
    const rule = ruleFor(rules, f);
    for (const owner of rule?.owners ?? []) {
      const a = acc.get(owner) ?? { files: 0, patterns: new Map() };
      a.files++;
      a.patterns.set(rule!.pattern, (a.patterns.get(rule!.pattern) ?? 0) + 1);
      acc.set(owner, a);
    }
  }
  return [...acc.entries()]
    .map(([owner, a]) => ({ owner, files: a.files, pattern: [...a.patterns.entries()].sort((x, y) => y[1] - x[1])[0]![0] }))
    .sort((a, b) => b.files - a.files);
}

// ---------------------------------------------------------------------------
// Routing
// ---------------------------------------------------------------------------

/** Most open agent PRs one person is asked to review before routing skips them. */
export const REVIEW_LOAD_CAP = 5;

export interface RoutingPerson {
  id: string;
  name: string;
  email: string;
  githubLogin?: string | null;
  /** Agent PRs waiting on this person right now. */
  openReviews: number;
  /** Set while the person is away: they get no new reviews. */
  away?: boolean;
}

export interface RoutingTeam {
  id: string;
  name: string;
  members: readonly string[];
}

/** Why a PR went to its reviewer, stored with the PR and shown in "Requested because". */
export type RouteReason =
  | { kind: "owner"; pattern: string }
  | { kind: "team"; team: string; pattern: string }
  | { kind: "rotation"; team: string }
  | { kind: "manual"; by: string }
  | { kind: "none" };

export interface Route {
  reviewerId: string | null;
  reason: RouteReason;
}

/** "@acme/payments-team" → "payments-team"; team names are matched by their GitHub-style slug. */
export const teamSlug = (name: string) =>
  name
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "");

/**
 * Picks a reviewer:
 * 1. Look the changed files up in CODEOWNERS.
 * 2. Owners that are teams bring their members; owners that are people bring themselves.
 * 3. Assign the least-loaded of them, skipping anyone at the cap, away, or who handed the work off.
 * 4. With no code owner available, fall back to the rotation of the hand-off engineer's own teams.
 * 5. Otherwise leave it unassigned: it still shows in "Your team" for everyone on the author's teams.
 */
export function routeReview(input: {
  owners: readonly OwnerShare[];
  people: readonly RoutingPerson[];
  teams: readonly RoutingTeam[];
  /** Who handed the work off; never their own reviewer. */
  authorId: string | null;
  cap?: number;
}): Route {
  const cap = input.cap ?? REVIEW_LOAD_CAP;
  const byId = new Map(input.people.map((p) => [p.id, p]));
  const eligible = (id: string) => {
    const p = byId.get(id);
    return !!p && id !== input.authorId && !p.away && p.openReviews < cap;
  };
  const pick = <T extends { id: string; rank: number }>(cands: T[]) =>
    cands
      .filter((c) => eligible(c.id))
      .sort((a, b) => byId.get(a.id)!.openReviews - byId.get(b.id)!.openReviews || a.rank - b.rank || byId.get(a.id)!.name.localeCompare(byId.get(b.id)!.name))[0];

  const cands: { id: string; rank: number; reason: RouteReason }[] = [];
  input.owners.forEach((o, rank) => {
    const team = o.owner.startsWith("@") && o.owner.includes("/") ? input.teams.find((t) => teamSlug(t.name) === o.owner.split("/")[1]!.toLowerCase()) : undefined;
    if (team) {
      for (const id of team.members) cands.push({ id, rank, reason: { kind: "team", team: team.name, pattern: o.pattern } });
      return;
    }
    const who = o.owner.startsWith("@")
      ? input.people.find((p) => p.githubLogin && p.githubLogin.toLowerCase() === o.owner.slice(1).toLowerCase())
      : input.people.find((p) => p.email.toLowerCase() === o.owner.toLowerCase());
    // A person named directly ranks just ahead of a team at the same level.
    if (who) cands.push({ id: who.id, rank: rank - 0.5, reason: { kind: "owner", pattern: o.pattern } });
  });
  const owner = pick(cands);
  if (owner) return { reviewerId: owner.id, reason: owner.reason };

  const authorTeams = input.authorId ? input.teams.filter((t) => t.members.includes(input.authorId!)) : [];
  const rotation = pick(authorTeams.flatMap((t, rank) => t.members.map((id) => ({ id, rank, team: t.name }))));
  if (rotation) return { reviewerId: rotation.id, reason: { kind: "rotation", team: rotation.team } };
  return { reviewerId: null, reason: { kind: "none" } };
}

/** "You own `api/billing/`", "Payments owns `api/billing/`", "Payments rotation". */
export function describeRoute(reason: RouteReason, reviewerIsYou: boolean): string {
  switch (reason.kind) {
    case "owner":
      return `${reviewerIsYou ? "You own" : "Owns"} ${reason.pattern}`;
    case "team":
      return `${reason.team} owns ${reason.pattern}`;
    case "rotation":
      return `${reason.team} rotation`;
    case "manual":
      return `Assigned by ${reason.by}`;
    case "none":
      return "No code owner found";
  }
}

// ---------------------------------------------------------------------------
// Size, risk and AI review findings
// ---------------------------------------------------------------------------

export type ReviewSize = "S" | "M" | "L";
/** Above this many changed lines a PR is "Too large to review well". */
export const TOO_LARGE_LINES = 1000;

export function sizeOf(additions: number, deletions: number): ReviewSize {
  const n = additions + deletions;
  return n <= 50 ? "S" : n <= 300 ? "M" : "L";
}

export const isTooLarge = (additions: number, deletions: number) => additions + deletions > TOO_LARGE_LINES;

export type RiskLevel = "low" | "medium" | "high";

export interface Risk {
  level: RiskLevel;
  /** Plain sentences, the most serious first: "Touches a migration", "Tests not changed". */
  reasons: string[];
}

const MIGRATION = /(^|\/)(migrations?|migrate|db\/schema)(\/|\.)|\.sql$|(^|\/)schema\.(rb|prisma)$/i;
const TEST = /(^|\/)(tests?|__tests__|spec|specs)\/|[._-](test|spec)\.[a-z]+$|_test\.go$/i;
const DOCS = /\.(md|mdx|txt|rst)$|(^|\/)docs\//i;
const CI = /(^|\/)(\.github\/workflows|\.circleci|\.gitlab-ci\.yml|Dockerfile|docker-compose[^/]*\.ya?ml|terraform|k8s|helm|deploy)(\/|$|\.)/i;
const DEPS = /(^|\/)(package\.json|pnpm-lock\.yaml|package-lock\.json|yarn\.lock|go\.(mod|sum)|Gemfile(\.lock)?|Cargo\.(toml|lock)|requirements[^/]*\.txt|poetry\.lock|pyproject\.toml)$/i;
const SENSITIVE = /(^|\/|_|-)(auth|authn|authz|security|crypto|secrets?|permissions?|billing|payments?|ledger)(\/|_|-|\.|$)/i;

/** An AI review was posted without a number of findings: a reviewer's answer was cut off, empty or unreadable (gustwork#400). */
export const aiReviewIncomplete = (pr: { aiFindings?: number | null; aiReview?: string | null }) => pr.aiFindings == null && Boolean(pr.aiReview);

/**
 * Risk as a word with its reasons, never a score: people read the reasons, not a number.
 * High when any high signal fires or three medium ones do; medium for any medium signal.
 */
export function assessRisk(pr: { files: readonly string[]; additions: number; deletions: number; aiBlocking?: number | null; aiFindings?: number | null; aiReview?: string | null }): Risk {
  const high: string[] = [];
  const medium: string[] = [];
  const { files } = pr;
  if (files.some((f) => MIGRATION.test(f))) high.push("Touches a migration");
  if (isTooLarge(pr.additions, pr.deletions)) high.push(`Over ${TOO_LARGE_LINES.toLocaleString("en")} lines changed`);
  if (pr.aiBlocking) high.push(pr.aiBlocking === 1 ? "AI review found a blocking issue" : `AI review found ${pr.aiBlocking} blocking issues`);
  else if (pr.aiFindings) medium.push(pr.aiFindings === 1 ? "AI review found 1 issue" : `AI review found ${pr.aiFindings} issues`);
  else if (aiReviewIncomplete(pr)) medium.push("AI review is incomplete");
  const code = files.filter((f) => !TEST.test(f) && !DOCS.test(f));
  if (code.length > 0 && !files.some((f) => TEST.test(f))) medium.push("Tests not changed");
  const sensitive = files.find((f) => SENSITIVE.test(f));
  if (sensitive) medium.push(`Touches sensitive code (${sensitive})`);
  if (files.some((f) => CI.test(f))) medium.push("Changes CI or deploy config");
  if (files.some((f) => DEPS.test(f))) medium.push("Changes dependencies");
  const level: RiskLevel = high.length || medium.length >= 3 ? "high" : medium.length ? "medium" : "low";
  const reasons = [...high, ...medium];
  return { level, reasons: reasons.length ? reasons : ["No risk signals: tests changed, no migrations or sensitive paths"] };
}

// ---------------------------------------------------------------------------
// The queue
// ---------------------------------------------------------------------------

/** Review SLA: a PR waiting longer than this shows "Over SLA". */
export const REVIEW_SLA_HOURS = 4;

export type PrReviewState = "open" | "approved" | "changes_requested" | "merged" | "closed";

/** Whose move it is, which decides the inbox section. */
export type InboxStatus = "needs_review" | "re_review" | "waiting_on_author" | "approved" | "done";

export function inboxStatus(pr: { state: PrReviewState; headSha?: string | null; approvedSha?: string | null }): InboxStatus {
  switch (pr.state) {
    case "merged":
    case "closed":
      return "done";
    case "changes_requested":
      return "waiting_on_author";
    case "approved":
      return pr.approvedSha && pr.headSha && pr.approvedSha !== pr.headSha ? "re_review" : "approved";
    default:
      return "needs_review";
  }
}

export const needsReview = (s: InboxStatus) => s === "needs_review" || s === "re_review";

export interface StackMember {
  id: string;
  /** PRs of one stack share their run. */
  runId: string;
  stackPosition: number;
  stackTotal: number;
  status: InboxStatus;
  /**
   * Whether the run that opens the stack is still going (queued, running or
   * waiting on a person). Only then do PRs it hasn't opened yet count: a run
   * that finished, failed or was stopped won't open them, and items that needed
   * no changes never get a PR.
   */
  runActive: boolean;
}

/**
 * Stacks are reviewed bottom-up: only the lowest PR that still needs review is
 * "next". Returns, per PR id, whether it is next and how many open PRs sit on top of it.
 */
export function stackInfo<T extends StackMember>(prs: readonly T[]): Map<string, { next: boolean; blocking: number }> {
  const out = new Map<string, { next: boolean; blocking: number }>();
  const byRun = new Map<string, T[]>();
  for (const p of prs) byRun.set(p.runId, [...(byRun.get(p.runId) ?? []), p]);
  for (const group of byRun.values()) {
    const sorted = [...group].sort((a, b) => a.stackPosition - b.stackPosition);
    const next = sorted.find((p) => needsReview(p.status));
    for (const p of sorted) {
      const above = sorted.filter((q) => q.stackPosition > p.stackPosition && q.status !== "done").length;
      // PRs the agent hasn't opened yet still wait on this one, while it may still open them.
      const unopened = p.runActive ? Math.max(0, p.stackTotal - Math.max(...sorted.map((q) => q.stackPosition))) : 0;
      out.set(p.id, { next: p === next, blocking: p.stackTotal > 1 && p.status !== "done" ? above + unopened : 0 });
    }
  }
  return out;
}

export interface Rankable {
  /** PRs stacked on top of this one that are still open. */
  blocking: number;
  waitingMs: number;
  risk: RiskLevel;
  size: ReviewSize;
}

const RISK_ORDER: Record<RiskLevel, number> = { high: 0, medium: 1, low: 2 };
const SIZE_ORDER: Record<ReviewSize, number> = { S: 0, M: 1, L: 2 };

/**
 * Priority order: PRs that block a stack, then past SLA, then high risk, then
 * small PRs first (quick to clear), then the longest waiting.
 */
export function compareReviews(a: Rankable, b: Rankable, slaMs = REVIEW_SLA_HOURS * 3_600_000): number {
  const over = (x: Rankable) => (x.waitingMs > slaMs ? 0 : 1);
  return (
    (a.blocking > 0 ? 0 : 1) - (b.blocking > 0 ? 0 : 1) ||
    over(a) - over(b) ||
    (a.risk === "high" ? 0 : 1) - (b.risk === "high" ? 0 : 1) ||
    SIZE_ORDER[a.size] - SIZE_ORDER[b.size] ||
    RISK_ORDER[a.risk] - RISK_ORDER[b.risk] ||
    b.waitingMs - a.waitingMs
  );
}

/** Why a PR sits where it does in the queue, in the order the rules apply. */
export function priorityReasons(x: Rankable, slaMs = REVIEW_SLA_HOURS * 3_600_000): string[] {
  const out: string[] = [];
  if (x.blocking > 0) out.push(x.blocking === 1 ? "Blocks 1 pull request stacked on it" : `Blocks ${x.blocking} pull requests stacked on it`);
  if (x.waitingMs > slaMs) out.push(`Over SLA: waiting ${hours(x.waitingMs)}, the target is ${hours(slaMs)}`);
  if (x.risk === "high") out.push("High risk");
  if (x.size === "S") out.push("Small, quick to review");
  if (!out.length) out.push(`Waiting ${hours(x.waitingMs)}`);
  return out;
}

function hours(ms: number): string {
  const h = ms / 3_600_000;
  if (h < 1) return `${Math.max(1, Math.round(ms / 60_000))}m`;
  return h < 48 ? `${Math.floor(h)}h` : `${Math.floor(h / 24)}d`;
}
