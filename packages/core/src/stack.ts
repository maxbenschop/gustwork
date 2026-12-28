import { CODE_HOST_KINDS, codeHostTerms, type CodeHostTerms } from "./code-host";
import type { AfterClose, PullRequestStatus, StackItem, StackState } from "./ports";

/**
 * States the engine is done with that the forge can still move on (a review, a merge, a close).
 * "skipped" is here for a PR closed on the forge, which somebody can open again (#200); a
 * skipped step without a PR is never synced.
 */
export const SYNCED_STACK_STATES = ["in_review", "changes_requested", "approved", "needs_you", "failed", "skipped"] as const satisfies readonly StackState[];

/** Blueprints whose runs own a PR stack: the stacked hand-off, and the restack the worker starts after a merge. */
export const STACK_BLUEPRINTS: ReadonlySet<string> = new Set(["implement-stack", "restack-stack"]);

/** States in which an agent is working on the step right now. */
export const ACTIVE_STACK_STATES: readonly StackState[] = ["implementing", "ci_running", "ci_failed", "restacking"];

/**
 * States a continued stack keeps as they are: the step is done (or deliberately
 * left out), so the new run neither implements it again nor opens another PR.
 */
export const CARRIED_STACK_STATES: readonly StackState[] = ["in_review", "changes_requested", "approved", "merged", "skipped"];

/** States of a step whose PR is open and can still be reviewed or fixed: what a restack moves. */
export const OPEN_STACK_STATES: readonly StackState[] = ["in_review", "changes_requested", "approved", "needs_you", "failed"];

/** The sub-line of a PR merged while one below it is still open (only a merge in order is expected). */
export const MERGED_OUT_OF_ORDER = "Merged outside Gustwork";

type StackLike = { position: number; state: StackState; prNumber: number | null };

/**
 * What a merge on the forge means for the rest of the stack: whether it was out
 * of order (a PR below is still open) and whether open PRs above it need a restack.
 */
export function afterMerge(items: StackLike[], position: number): { outOfOrder: boolean; restack: boolean } {
  const withPr = items.filter((i) => i.prNumber && i.position !== position);
  return {
    outOfOrder: withPr.some((i) => i.position < position && OPEN_STACK_STATES.includes(i.state)),
    restack: withPr.some((i) => i.position > position && OPEN_STACK_STATES.includes(i.state)),
  };
}

/** One PR to move in a restack: rebase its own commits (those after `from`'s old tip) onto `onto`. */
export interface RestackMove {
  position: number;
  /** The branch it now stacks on: the nearest open PR below, or the base branch. */
  onto: string;
  /**
   * The position of the PR it used to stack on, whose old commits it drops. None when nothing
   * below it has commits to drop: it only takes over a closed PR's changes at the bottom.
   */
  from?: number;
  /**
   * Closed PRs above a kept one whose own commits are cut out first, bottom first: each one's
   * range runs from the tip of the closed PR `after` it to its own tip. A kept PR below them
   * keeps its commits, so one `from` can't drop these.
   */
  drops?: { position: number; after: number }[];
}

type RestackItem = { position: number; branch: string; state: StackState; pr?: { number: number }; afterClose?: AfterClose };

/**
 * Which open PRs a restack moves, bottom first. A merged PR's changes now live
 * in the branch it merged into, so the PR above it moves onto that branch; and
 * every PR above a moved one moves with it. Steps without a PR are transparent:
 * they never had commits of their own.
 *
 * A PR closed by hand (Skipped, with a PR) moves the PRs above it as its
 * `afterClose` says: `drop` like a merge, whose commits are dropped instead of
 * kept; `keep` points the PR above at the PR below, keeping the closed PR's
 * commits in it. A `drop` above a `keep` can't move the boundary past the kept
 * commits, so its own commits are cut out on their own (`drops`). While it is
 * `ask` (or `close`, which the restack does first) nothing above it moves, and
 * neither does anything above a choice below it. Once done, it is transparent
 * like a step without a PR.
 */
export function planRestack(items: RestackItem[], base: string): RestackMove[] {
  const moves: RestackMove[] = [];
  const moved = new Set<number>();
  let parent = base;
  let below: RestackItem | undefined;
  /** A closed PR whose changes the next PR takes over lies between `below` and the next PR. */
  let keep = false;
  /** Dropped closed PRs above a kept one, to cut out of the next PR. */
  let drops: { position: number; after: number }[] = [];
  /** The last closed PR whose commits are still under the next PR: where a cut-out range starts. */
  let last: RestackItem | undefined;
  // The highest closed PR still waiting for an answer: a choice below it waits too, so that all
  // the PRs between them move once, in one restack, from the commits they are built on now.
  const unanswered = Math.max(-Infinity, ...items.filter((i) => i.state === "skipped" && i.pr && (i.afterClose === "ask" || i.afterClose === "close")).map((i) => i.position));
  for (const item of [...items].sort((a, b) => a.position - b.position)) {
    if (!item.pr) continue;
    if (item.state === "skipped" && (item.afterClose === "drop" || item.afterClose === "keep") && item.position < unanswered) break;
    if (item.state === "merged") {
      below = last = item;
      keep = false;
      drops = [];
      continue;
    }
    if (item.state === "skipped") {
      if (item.afterClose === "ask" || item.afterClose === "close") break;
      if (item.afterClose === "drop") {
        if (keep) drops.push({ position: item.position, after: last!.position });
        else below = item;
        last = item;
      } else if (item.afterClose === "keep") {
        keep = true;
        last = item;
      }
      continue;
    }
    if (keep || (below && (below.state === "merged" || below.state === "skipped" || moved.has(below.position)))) {
      moves.push({ position: item.position, onto: parent, ...(below ? { from: below.position } : {}), ...(drops.length ? { drops } : {}) });
      moved.add(item.position);
    }
    keep = false;
    drops = [];
    parent = item.branch;
    below = last = item;
  }
  return moves;
}

/** A PR closed by hand whose PRs above wait for someone to say what happens to them. */
export function awaitingAfterClose<T extends { state: StackState; afterClose?: AfterClose | null }>(items: T[]): T | undefined {
  return items.find((i) => i.state === "skipped" && i.afterClose === "ask");
}

/** Whether a choice made after a PR was closed by hand still has to be carried out (by a restack). */
export function afterClosePending(items: { state: StackState; afterClose?: AfterClose | null }[]): boolean {
  return items.some((i) => i.state === "skipped" && (i.afterClose === "drop" || i.afterClose === "keep" || i.afterClose === "close"));
}

/**
 * The PRs a PR closed by hand leaves behind: open PRs above it, which are built on its commits.
 * Empty means there is nothing to ask about.
 */
export function builtOnClosed<T extends { position: number; state: StackState; prNumber: number | null }>(items: T[], position: number): T[] {
  return items.filter((i) => i.position > position && i.prNumber && OPEN_STACK_STATES.includes(i.state)).sort((a, b) => a.position - b.position);
}

/** The words these sentences need. GitHub's when the caller doesn't say, as before other hosts existed. */
type Words = Pick<CodeHostTerms, "name" | "abbr" | "abbrs" | "sigil">;


/**
 * The log line a stack run writes as it starts each step: "PR 2 of 5: Add ledger", or
 * "MR 2 of 5: …" on GitLab. My work reads the stack's size back from it, so it is written
 * here, next to what reads it (`stackLogTotal`, `STACK_LOG_SQL_PATTERN`).
 */
export function stackLogLine(position: number, total: number, title: string, words: Pick<CodeHostTerms, "abbr"> = codeHostTerms()): string {
  return `${words.abbr} ${position} of ${total}: ${title}`;
}

/** Every host's short word for a change ("PR", "MR"): a database holds lines in whichever the install used. */
const STACK_LOG_ABBRS = CODE_HOST_KINDS.map((k) => codeHostTerms(k).abbr).join("|");

/** Matches `stackLogLine`'s lines in Postgres (`message ~ …`), on any code host. */
export const STACK_LOG_SQL_PATTERN = `^(${STACK_LOG_ABBRS}) [0-9]+ of [0-9]+`;

const STACK_LOG = new RegExp(`^(?:${STACK_LOG_ABBRS}) \\d+ of (\\d+)`);

/** The stack's size from one of `stackLogLine`'s lines, or 0 for any other message. */
export function stackLogTotal(message: unknown): number {
  return Number(STACK_LOG.exec(String(message))?.[1] ?? 0);
}

/** "PRs 3 and 4", "PR 3", "PRs 3, 4 and 5" ("MRs 3 and 4" on GitLab). */
export function prList(positions: number[], words: Words = codeHostTerms()): string {
  if (positions.length === 1) return `${words.abbr} ${positions[0]}`;
  return `${words.abbrs} ${positions.slice(0, -1).join(", ")} and ${positions.at(-1)}`;
}

/** The question asked in the session when a PR of a stack is closed on the forge without merging. */
export function closedPrQuestion(closed: { position: number; title: string; prNumber: number | null }, above: { position: number }[], words: Words = codeHostTerms()): string {
  const which = prList(above.map((a) => a.position), words);
  return `${words.abbr} ${closed.position}, “${closed.title}”${closed.prNumber ? ` (${words.sigil}${closed.prNumber})` : ""}, was closed on ${words.name} without merging. ${which} ${above.length === 1 ? "is" : "are"} built on its commits. Do the later steps still apply?`;
}

/**
 * The sub-line of a closed PR somebody opened again. `closedAbove` are the PRs above it that are
 * closed (by "Close the later PRs", or by hand): they stay closed, since nobody asked for them back.
 */
export function reopenedDetail(closedAbove: number[], words: Words = codeHostTerms()): string {
  const reopened = `Reopened on ${words.name}`;
  if (!closedAbove.length) return reopened;
  return `${reopened}. ${prList(closedAbove, words)} above it ${closedAbove.length === 1 ? "stays" : "stay"} closed: reopen ${closedAbove.length === 1 ? "it" : "them"} on ${words.name} to bring ${closedAbove.length === 1 ? "it" : "them"} back`;
}

const people = (by: string[]) => (by.length > 2 ? `${by.slice(0, 2).join(", ")} and ${by.length - 2} more` : by.join(" and "));

/**
 * A "Needs you" the review-feedback flow set on a step (the round limit, or an address run that
 * ended needing a person; `addressHold` in @gustwork/db). The sync keeps it, with its reason,
 * while the review on the host is the one it was set under.
 */
export interface StackHold {
  /** The review line the step shows now. */
  review: string | null;
  /** Not synced since the step was marked: whatever the host reports now is what it was marked under. */
  fresh: boolean;
}

/**
 * The state a stacked PR moves to given what the forge reports now. `detail`
 * and `review` are left alone when undefined and cleared when null. A step under a `hold` stays
 * "Needs you" until the pull request is merged or closed, or a reviewer approves or requests
 * changes anew: a change request that was already standing must not bring back "Changes
 * requested" and drop the reason (#180).
 *
 * A closed PR ("skipped") that is open again, or merged after all, is followed like any other
 * (#200). What was asked or decided about the PRs above it (`afterClose`) no longer applies and is
 * cleared, which also withdraws an unanswered question. While it stays closed nothing changes:
 * its sub-line may say more than "closed" by now (who closed it, what happened to the PRs above).
 */
export function syncStackState(
  current: StackState,
  pr: PullRequestStatus,
  words: Words = codeHostTerms(),
  hold?: StackHold | null,
): { state: StackState; detail?: string | null; review?: string | null; afterClose?: null } {
  const reopened = current === "skipped" ? { afterClose: null } : {};
  if (pr.state === "merged") return { state: "merged", detail: null, ...reopened };
  if (pr.state === "closed") return current === "skipped" ? { state: "skipped" } : { state: "skipped", detail: `Closed on ${words.name} without merging` };
  const review = pr.review.state === "changes_requested" ? `Changes requested by ${people(pr.review.by)}` : pr.review.state === "approved" ? `Approved by ${people(pr.review.by)}` : null;
  if (hold && current === "needs_you" && (hold.fresh || review === null || review === hold.review)) return { state: "needs_you", review };
  if (pr.review.state === "changes_requested") return { state: "changes_requested", detail: null, review, ...reopened };
  if (pr.review.state === "approved") return { state: "approved", detail: null, review, ...reopened };
  if (current === "skipped") return { state: "in_review", detail: reopenedDetail([], words), review: null, ...reopened };
  // A rebase or a new push can dismiss an approval or a change request.
  if (current === "approved" || current === "changes_requested") {
    return { state: "in_review", detail: current === "approved" ? "Approval dismissed" : null, review: null };
  }
  return { state: current };
}

/**
 * Whether a PR is shown as conflicting with its base, given what was shown before and what the
 * forge reports now. The forge takes a moment to work it out after every push to either branch
 * ("unknown"): the last answer stands until then, so the mark doesn't flicker. Only an open PR conflicts.
 */
export function syncConflicting(current: boolean, pr: Pick<PullRequestStatus, "state" | "mergeable">): boolean {
  if (pr.state !== "open") return false;
  return pr.mergeable === "unknown" ? current : pr.mergeable === "conflicting";
}

/** "6 PRs: 2 merged, 1 in review, 3 waiting", for screen readers and summaries. */
export function describeStack(states: StackState[], label: (s: StackState) => string, words: Words = codeHostTerms()): string {
  const counts = new Map<StackState, number>();
  for (const s of states) counts.set(s, (counts.get(s) ?? 0) + 1);
  const parts = [...counts].map(([s, n]) => `${n} ${label(s).toLowerCase()}`);
  return `${states.length} ${states.length === 1 ? words.abbr : words.abbrs}: ${parts.join(", ")}`;
}

/** Stacks stop syncing this long after their run finished: older PRs are left as they were. */
export const STACK_SYNC_DAYS = 30;

/**
 * Whether the worker still refreshes this PR from the forge, and so whether
 * pages showing it should keep refreshing. The run must be over (the engine
 * owns its PRs while it runs), recent, and not continued by a newer run.
 */
export function stackStillSyncing(
  item: { state: StackState; prNumber: number | null },
  run: { status: string; finishedAt: Date | null; superseded?: boolean },
  now = Date.now(),
): boolean {
  if (!item.prNumber || !(SYNCED_STACK_STATES as readonly StackState[]).includes(item.state)) return false;
  if (run.superseded || !run.finishedAt || run.status === "queued" || run.status === "running" || run.status === "taken_over") return false;
  return now - run.finishedAt.getTime() < STACK_SYNC_DAYS * 86_400_000;
}

/**
 * How often to ask the forge about a PR, by how long ago it last changed:
 * every minute for an hour, every 5 minutes for a day, then every 30. Keeps
 * a quiet stack from spending the GitHub App's hourly request budget.
 */
export function stackSyncIntervalMs(lastChange: Date, now = Date.now()): number {
  const age = now - lastChange.getTime();
  if (age < 3_600_000) return 60_000;
  if (age < 86_400_000) return 5 * 60_000;
  return 30 * 60_000;
}

/** A pull request closed without merging is looked at again for this long, in case somebody reopens it. */
export const REOPEN_WATCH_DAYS = 14;

/** How often the review inbox asks the forge about a closed pull request: rarer than an open one, which is asked every pass. */
export const CLOSED_REVIEW_SYNC_MS = 10 * 60_000;

/**
 * Whether the review inbox still asks the forge about this pull request. An open one always; a
 * merged one never; one closed without merging for `REOPEN_WATCH_DAYS`, every
 * `CLOSED_REVIEW_SYNC_MS`, so that a reopened one comes back to the inbox (#200).
 */
export function reviewSyncDue(pr: { state: string; closedAt: Date | null; syncedAt: Date | null }, now = Date.now()): boolean {
  if (pr.state === "merged") return false;
  if (pr.state !== "closed") return true;
  if (!pr.closedAt || now - pr.closedAt.getTime() >= REOPEN_WATCH_DAYS * 86_400_000) return false;
  return !pr.syncedAt || now - pr.syncedAt.getTime() >= CLOSED_REVIEW_SYNC_MS - 5_000;
}

/** How often to try again a PR in a repository the forge refused to show (the App lost access). */
export const NO_ACCESS_RETRY_MS = 30 * 60_000;

/**
 * Whether a PR is due for another look, given when it last changed and when it was last synced.
 * `noAccessAt` is the last try the forge refused: access rarely comes back within minutes.
 */
export function stackSyncDue(item: { updatedAt: Date; syncedAt: Date | null; noAccessAt?: Date | null }, now = Date.now()): boolean {
  if (item.noAccessAt) return now - item.noAccessAt.getTime() >= NO_ACCESS_RETRY_MS - 5_000;
  if (!item.syncedAt) return true;
  // Leave a few seconds of slack so a once-a-minute job doesn't skip a PR due a moment later.
  return now - item.syncedAt.getTime() >= stackSyncIntervalMs(item.updatedAt, now) - 5_000;
}

/**
 * Answering an agent's question continues a run in a new run on the same
 * branch, which reports the whole stack again. Groups runs by branch and
 * returns, for each run, the newest run on its branch (itself if none is newer).
 */
export function newestRunByBranch<R extends { id: string; branch: string | null; createdAt: Date }>(runs: R[]): Map<string, R> {
  const newest = new Map<string, R>();
  for (const r of runs) {
    if (!r.branch) continue;
    const cur = newest.get(r.branch);
    if (!cur || r.createdAt > cur.createdAt) newest.set(r.branch, r);
  }
  return new Map(runs.map((r) => [r.id, (r.branch && newest.get(r.branch)) || r]));
}

/** What the `stack_items` table keeps of a pull request in a stack, besides its run and position: the other way around from `stackItemFromRow`. */
export const stackItemRow = (item: Omit<StackItem, "total">) => ({
  number: item.number,
  title: item.title,
  branch: item.branch,
  state: item.state,
  detail: item.detail ?? null,
  prNumber: item.pr?.number ?? null,
  prUrl: item.pr?.url ?? null,
  checksPassed: item.checks?.passed ?? null,
  checksTotal: item.checks?.total ?? null,
  added: item.lines?.added ?? null,
  removed: item.lines?.removed ?? null,
  review: item.review ?? null,
  afterClose: item.afterClose ?? null,
  ci: item.ci ?? null,
});

/** A stored stack row (the `stack_items` table) as the engine's `StackItem`, for a run that continues the stack. */
export function stackItemFromRow(
  row: {
    position: number;
    number: number;
    title: string;
    branch: string;
    state: StackState;
    detail: string | null;
    prNumber: number | null;
    prUrl: string | null;
    checksPassed: number | null;
    checksTotal: number | null;
    added: number | null;
    removed: number | null;
    review: string | null;
    afterClose?: AfterClose | null;
    ci?: "unchecked" | "not_fixed" | null;
  },
  total: number,
): StackItem {
  return {
    position: row.position,
    total,
    number: row.number,
    title: row.title,
    branch: row.branch,
    state: row.state,
    ...(row.detail ? { detail: row.detail } : {}),
    ...(row.prNumber ? { pr: { number: row.prNumber, url: row.prUrl ?? "" } } : {}),
    ...(row.checksTotal !== null ? { checks: { passed: row.checksPassed ?? 0, total: row.checksTotal } } : {}),
    ...(row.added !== null ? { lines: { added: row.added, removed: row.removed ?? 0 } } : {}),
    ...(row.review ? { review: row.review } : {}),
    ...(row.afterClose ? { afterClose: row.afterClose } : {}),
    ...(row.ci ? { ci: row.ci } : {}),
  };
}

/**
 * How a restack moves the open PRs above a merged one (gustwork#205). `rebase` replays each PR's
 * own commits onto its new base and force-pushes; `merge` merges the new base into each PR's
 * branch and pushes that as an ordinary fast-forward, for hosts that forbid force-pushes.
 */
export const RESTACK_MODES = ["rebase", "merge"] as const;
export type RestackMode = (typeof RESTACK_MODES)[number];
/** What each mode is called in the workspace settings and the audit log. */
export const RESTACK_MODE_LABELS: Record<RestackMode, string> = { rebase: "Rebase and force-push", merge: "Merge the new base in" };
export const isRestackMode = (v: unknown): v is RestackMode => typeof v === "string" && (RESTACK_MODES as readonly string[]).includes(v);

/**
 * What hosts say when they refuse a push because it rewrites a branch: a GitHub ruleset or branch
 * protection ("Cannot force-push to this branch", "protected branch hook declined"), a GitLab
 * protected branch ("not allowed to force push"), a Bitbucket branch permission or hook
 * ("pre-receive hook declined"), Azure DevOps' missing Force push permission (TF401027, "ForcePush")
 * and git's own `receive.denyNonFastForwards`. The wording per host is from their documentation
 * and error reports, not from a run against each one, so the patterns are deliberately broad.
 */
const FORCE_PUSH_REFUSALS = [/force[- ]?push/i, /non-fast-forward/i, /rewrit\w+ (?:branch |git )?history/i, /TF401027/];
/**
 * What git prints for any push a hook or a branch rule declined, whatever the reason: a file too
 * large, a commit message rule, a detected secret, a required check. Alone these say a rewrite
 * was refused only when the host gave no reason of its own.
 */
const DECLINED = [/protected branch/i, /pre-receive hook declined/i];

/**
 * The host's own words when `output` (a failed `git push --force-with-lease`) was refused because
 * the branch may not be rewritten. Undefined for any other failure: a network error, a lease
 * that no longer holds because somebody pushed in between ("stale info"), or a hook that declined
 * the push and said why without a word about forcing or rewriting (merge restacks would not help).
 */
export function forcePushRefusal(output: string): string | undefined {
  if (/\(stale info\)/.test(output)) return undefined;
  const reasons = output.split("\n").filter((l) => /^remote:\s*\S/.test(l) && !DECLINED.some((r) => r.test(l)));
  const refused = FORCE_PUSH_REFUSALS.some((r) => r.test(output)) || (!reasons.length && DECLINED.some((r) => r.test(output)));
  if (!refused) return undefined;
  const remote = output
    .split("\n")
    .filter((l) => /^remote:/.test(l) || /^\s*!/.test(l) || /^error:/.test(l))
    .map((l) => l.replace(/^remote:\s?/, "").trimEnd())
    .filter((l) => l.trim());
  return (remote.length ? remote : output.trim().split("\n")).slice(0, 12).join("\n");
}

/**
 * What a person reads when a restack's force-push was refused: what was refused, the branch, and
 * the two ways out. Starts with "Couldn't restack" so a retried step goes back to review once it moves.
 */
export function forcePushBlocked(o: { position: number; branch: string; refused: string }, words: Words = codeHostTerms()): string {
  const slash = o.branch.indexOf("/");
  const where = slash > 0 ? `\`${o.branch.slice(0, slash + 1)}\` branches` : `the branch \`${o.branch}\``;
  return (
    `Couldn't restack step ${o.position}: ${words.name} refused the force-push to the branch \`${o.branch}\`. Nothing was pushed to it.\n${o.refused}\n` +
    `Switch this workspace to merge restacks (workspace settings → Restacking), or allow force-pushes on ${where} on ${words.name}, then retry the step.`
  );
}

/** The step's warning before a restack rewrites a PR that people already reviewed. */
export function rewritesReviewedWarning(o: { position: number; number: number; by: string[] }, words: Words = codeHostTerms()): string {
  const who = o.by.length ? ` by ${o.by.length > 2 ? `${o.by.slice(0, 2).join(", ")} and ${o.by.length - 2} more` : o.by.join(" and ")}` : "";
  return (
    `Warning: ${words.abbr} ${o.position} (${words.sigil}${o.number}) was already reviewed${who}. Force-pushing the restack can mark earlier review comments outdated and, ` +
    `depending on ${words.name}'s settings, dismiss approvals. Merge restacks (workspace settings → Restacking) leave reviewed commits as they are.`
  );
}
