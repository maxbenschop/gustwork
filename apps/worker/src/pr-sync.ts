import {
  afterMerge,
  CLOSED_REVIEW_SYNC_MS,
  codeHostTerms,
  MERGED_OUT_OF_ORDER,
  RepoUnreachable,
  REOPEN_WATCH_DAYS,
  reopenedDetail,
  reviewSyncDue,
  STACK_SYNC_DAYS,
  stackStillSyncing,
  stackSyncDue,
  SYNCED_STACK_STATES,
  syncConflicting,
  syncStackState,
  type CodeHostKind,
  type PullRequestStatus,
} from "@gustwork/core";
import { addressHold, carryOutReady, explicitOrganization, notifySession, pullRequests, recordMerge, requestReadyReviewers, runs, stackItems, workspaces, type Db } from "@gustwork/db";
import { tellRunDeploys } from "@gustwork/notify";
import { and, eq, gt, inArray, isNotNull, lt, notInArray, sql } from "drizzle-orm";
import { askAfterCloses } from "./closed";
import type { CodeHosts } from "./code-hosts";
import { startRestack } from "./restack";

export interface PrSyncDeps {
  db: Db;
  hosts: Pick<CodeHosts, "kind" | "hostOf" | "syncForge">;
  /** Puts a run on the run queue. */
  enqueueRun: (runId: string) => Promise<void>;
  log?: Pick<Console, "log" | "warn" | "error">;
  now?: () => number;
}

export type PrSync = ReturnType<typeof prSync>;

/** How long an answer about a pull request serves both syncs: they run in the same minute, and both follow the pull requests of a stack. */
const SAME_PASS_MS = 30_000;
/** How many pull requests' last answers are kept. */
const KEPT_ANSWERS = 5_000;

/** A question about a pull request, and what came back. */
interface Asked {
  at: number;
  answer: Promise<PullRequestStatus>;
  status?: PullRequestStatus;
}

/**
 * Keeps agent pull requests in step with the code host: stacks (`syncStacks`), the review inbox
 * (`syncReviews`) and "Mark ready for review" (`markReady`). It runs here because code host
 * credentials stay in the worker (docs/security.md).
 */
export function prSync({ db, hosts, enqueueRun, log = console, now = Date.now }: PrSyncDeps) {
  /** The code host of each workspace (`hostOf`), for work that starts from a row that names only the workspace. */
  async function workspaceHosts(ids: readonly string[]): Promise<Map<string, CodeHostKind>> {
    const unique = [...new Set(ids)];
    if (!unique.length) return new Map();
    const rows = await db.select({ id: workspaces.id, codeHost: workspaces.codeHost }).from(workspaces).where(inArray(workspaces.id, unique));
    return new Map(rows.map((r) => [r.id, hosts.hostOf(r)]));
  }

  /**
   * The last answers of a host that allows few requests an hour, which it tells by giving `quietSince`
   * (Bitbucket Cloud, gustwork#393). In memory: after a restart every pull request is asked about once more.
   */
  const answers = new Map<string, Asked>();
  const keyOf = (host: CodeHostKind, repo: string, pr: number) => `${explicitOrganization() ?? ""} ${host} ${repo.toLowerCase()} ${pr}`;

  /** What the code host says about a pull request now. On such a host, one answer serves both syncs of the same minute. */
  function ask(host: CodeHostKind, repo: string, pr: number): Promise<PullRequestStatus> {
    const key = keyOf(host, repo, pr);
    const last = answers.get(key);
    if (last && now() - last.at < SAME_PASS_MS) return last.answer;
    const asked: Asked = { at: now(), answer: hosts.syncForge(host).pullRequestStatus({ repo, pr }) };
    const forget = () => void (answers.get(key) === asked && answers.delete(key));
    asked.answer.then((s) => (s.quietSince ? void (asked.status = s) : forget()), forget);
    // Last in line, so what nothing asks about any more goes first.
    answers.delete(key);
    answers.set(key, asked);
    if (answers.size > KEPT_ANSWERS) answers.delete(answers.keys().next().value!);
    return asked.answer;
  }

  /**
   * Whether the review inbox leaves a pull request for a later pass: nothing happened on it for a
   * while, on a host that allows few requests an hour. As often as a stack's (`stackSyncIntervalMs`).
   */
  function quiet(host: CodeHostKind, pr: typeof pullRequests.$inferSelect, at: number): boolean {
    const key = keyOf(host, pr.repo, pr.number);
    const last = answers.get(key)?.status;
    if (!last?.quietSince || pr.syncError) return false;
    // Changed from here since: a run pushed to it or addressed its feedback, or it is being marked ready. That answer is too old for either sync.
    if (!pr.syncedAt || pr.readyRequestedAt || (last.headSha || pr.headSha) !== pr.headSha || (last.draft ?? pr.draft) !== pr.draft) {
      answers.delete(key);
      return false;
    }
    return !stackSyncDue({ updatedAt: last.quietSince, syncedAt: pr.syncedAt }, at);
  }

  /**
   * Moves finished stacks on from what the code host says: reviews, merges and closes
   * happen there after the run. Which PRs and how often: `stackStillSyncing`
   * and `stackSyncDue` in @gustwork/core, which the pages use too. A merge with
   * open PRs above it starts a restack run.
   */
  async function syncStacks() {
    const at0 = now();
    const rows = await db
      .select({ item: stackItems, repo: workspaces.repo, codeHost: workspaces.codeHost, workspaceId: runs.workspaceId, status: runs.status, finishedAt: runs.finishedAt })
      .from(stackItems)
      .innerJoin(runs, eq(stackItems.runId, runs.id))
      .innerJoin(workspaces, eq(runs.workspaceId, workspaces.id))
      .where(
        and(
          inArray(stackItems.state, [...SYNCED_STACK_STATES]),
          isNotNull(stackItems.prNumber),
          notInArray(runs.status, ["queued", "running", "taken_over"]),
          gt(runs.finishedAt, new Date(at0 - STACK_SYNC_DAYS * 86_400_000)),
          // A run continued by a newer one on the same branch (after a question, a retry or a restack) is history; the newer run owns its PRs.
          sql`not exists (select 1 from ${runs} as newer where newer.workspace_id = ${runs.workspaceId} and newer.branch = ${runs.branch} and newer.created_at > ${runs.createdAt})`,
        ),
      );
    /** Runs with a PR that merged under open ones, and the merged positions. */
    const merges = new Map<string, number[]>();
    /** Runs whose PRs closed or merged in this pass, with the positions closed without merging. */
    const closes = new Map<string, number[]>();
    /** Runs whose stack looks different after this pass: their session pages reload. */
    const touched = new Set<string>();
    /** The code host of each run whose PRs closed or merged, for the words of what is asked or restacked next. */
    const hostOfRun = new Map<string, CodeHostKind>();
    for (const { item, repo, codeHost, workspaceId, status, finishedAt } of rows) {
      if (!stackStillSyncing(item, { status, finishedAt }, at0) || !stackSyncDue(item, at0)) continue;
      const where = and(eq(stackItems.runId, item.runId), eq(stackItems.position, item.position));
      const host = hosts.hostOf({ codeHost });
      hostOfRun.set(item.runId, host);
      try {
        const pr = await ask(host, repo, item.prNumber!);
        // A "Needs you" the review-feedback flow set keeps its reason under a change request that was already standing.
        const next = syncStackState(item.state, pr, codeHostTerms(host), await addressHold(db, workspaceId, item));
        // One instant for both: `addressHold` reads a step as not synced since it was marked while `syncedAt` is the older.
        const at = new Date(now());
        if (next.state === "merged") {
          const siblings = await db.select().from(stackItems).where(eq(stackItems.runId, item.runId));
          const after = afterMerge(siblings, item.position);
          if (after.outOfOrder) next.detail = MERGED_OUT_OF_ORDER;
          if (after.restack) merges.set(item.runId, [...(merges.get(item.runId) ?? []), item.position]);
        }
        // A closed PR somebody opened again: the PRs above it that are closed stay closed, and its line says so.
        const reopened = item.state === "skipped" && next.state !== "skipped" && next.state !== "merged";
        let stayClosed: number[] = [];
        if (reopened) {
          const siblings = await db.select().from(stackItems).where(eq(stackItems.runId, item.runId));
          stayClosed = siblings.filter((i) => i.position > item.position && i.prNumber && i.state === "skipped").map((i) => i.position).sort((a, b) => a - b);
          if (stayClosed.length && next.detail !== undefined) next.detail = reopenedDetail(stayClosed, codeHostTerms(host));
        }
        const conflicting = syncConflicting(item.conflicting, pr);
        const changed = next.state !== item.state || (next.detail !== undefined && next.detail !== item.detail) || (next.review !== undefined && next.review !== item.review) || conflicting !== item.conflicting;
        const updated = await db
          .update(stackItems)
          .set({ ...next, conflicting, added: pr.additions, removed: pr.deletions, syncedAt: at, syncError: null, noAccessAt: null, ...(changed ? { updatedAt: at } : {}) })
          // Still the state this sync read: when two workers sync the same PR, one records the change.
          .where(and(where, eq(stackItems.state, item.state)))
          .returning({ position: stackItems.position });
        if (changed && updated.length) touched.add(item.runId);
        if (reopened && updated.length) {
          log.log(`[stack-sync] ${repo}#${item.prNumber} was reopened: following it again`);
          // Said on the PR too, where the person who reopened it is. A courtesy: a host that refuses it changes nothing.
          if (stayClosed.length) {
            await hosts
              .syncForge(host)
              .postReview({ repo, pr: item.prNumber!, body: `${reopenedDetail(stayClosed, codeHostTerms(host))}.`, event: "COMMENT" })
              .catch(() => {});
          }
        }
        // Closed by hand just now: whether to ask about the PRs above is decided once the whole pass is in.
        if (next.state === "skipped" && item.state !== "skipped" && updated.length) closes.set(item.runId, [...(closes.get(item.runId) ?? []), item.position]);
        if (next.state === "merged" && updated.length) closes.set(item.runId, closes.get(item.runId) ?? []);
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        // The code host won't show the repository at all: say so, and ask again only every half hour.
        const noAccess = err instanceof RepoUnreachable ? { noAccessAt: new Date(now()) } : {};
        await db.update(stackItems).set({ syncError: message.slice(0, 500), ...noAccess }).where(where);
      }
    }
    // A merge or a close can also leave an unanswered question with no open PR above: withdrawn there.
    if (touched.size) {
      const shown = await db.selectDistinct({ sessionId: runs.sessionId }).from(runs).where(and(inArray(runs.id, [...touched]), isNotNull(runs.sessionId)));
      for (const { sessionId } of shown) await notifySession(db, sessionId!);
    }
    for (const [runId, closed] of closes) {
      await askAfterCloses(db, runId, closed, hostOfRun.get(runId) ?? hosts.kind()).catch((err) => log.error(`[stack-sync] couldn't ask about closed PRs of run ${runId}`, err));
    }
    for (const [runId, positions] of merges) {
      await startRestack(db, runId, positions, enqueueRun, hostOfRun.get(runId) ?? hosts.kind())
        .then((id) => id && log.log(`[stack-sync] restacking run ${runId} in run ${id}`))
        .catch((err) => log.error(`[stack-sync] couldn't start a restack after run ${runId}`, err));
    }
  }

  /**
   * Keeps the review inbox in step with the code host: approvals, changes requested,
   * pushes after approval, merges (with the merge commit, for deploys) and closes. Open PRs are checked oldest-synced
   * first, so a merged PR drops out of the inbox within about a minute.
   *
   * A PR closed without merging can be opened again: those are asked about for a
   * while longer, at a lower rate (`reviewSyncDue` in @gustwork/core), and a
   * reopened one comes back to the inbox. `quiet` says which others can wait.
   */
  async function syncReviews() {
    const at0 = now();
    // The quiet ones come on top of each limit: they are the oldest-synced, and must not keep the others waiting.
    const open = await db
      .select()
      .from(pullRequests)
      .where(notInArray(pullRequests.state, ["merged", "closed"]))
      .orderBy(sql`${pullRequests.syncedAt} asc nulls first`, pullRequests.createdAt)
      .limit(100 + answers.size);
    // Their own, smaller share of the pass, so closed PRs never keep open ones waiting.
    const closed = await db
      .select()
      .from(pullRequests)
      .where(and(eq(pullRequests.state, "closed"), gt(pullRequests.closedAt, new Date(at0 - REOPEN_WATCH_DAYS * 86_400_000)), lt(pullRequests.syncedAt, new Date(at0 - CLOSED_REVIEW_SYNC_MS + 5_000))))
      .orderBy(pullRequests.syncedAt)
      .limit(25 + answers.size);
    const byWorkspace = await workspaceHosts([...open, ...closed].map((p) => p.workspaceId));
    const hostFor = (pr: (typeof open)[number]) => byWorkspace.get(pr.workspaceId) ?? hosts.kind();
    const due = (rows: typeof open, most: number) => rows.filter((pr) => reviewSyncDue(pr, at0) && !quiet(hostFor(pr), pr, at0)).slice(0, most);
    for (const pr of [...due(open, 100), ...due(closed, 25)]) {
      const host = hostFor(pr);
      try {
        const s = await ask(host, pr.repo, pr.number);
        const state = s.state !== "open" ? s.state : s.review.state === "none" ? "open" : s.review.state;
        if (pr.state === "closed" && state !== "closed") log.log(`[reviews] ${pr.repo}#${pr.number} was reopened: back in the review inbox`);
        // The merge commit is what deploy reports are matched by, and no webhook may ever bring it (gustwork#324).
        // Before the row says merged: a failure here leaves the PR to the next pass, which asks no more once it does.
        if (s.state === "merged" && s.mergeSha) {
          const mergedAt = pr.mergedAt ?? s.mergedAt ?? s.closedAt ?? new Date(now());
          const { runId } = await recordMerge(db, { repo: pr.repo, number: pr.number, mergeSha: s.mergeSha, mergedAt }, { kind: host, fallback: hosts.kind() });
          // Also without newly attached deploys: an earlier pass may have attached them and stopped there.
          if (runId) await tellRunDeploys(db, runId);
        }
        await db
          .update(pullRequests)
          .set({
            state,
            headSha: s.headSha || pr.headSha,
            approvedSha: s.approvedSha ?? null,
            conflicting: syncConflicting(pr.conflicting, s),
            additions: s.additions,
            deletions: s.deletions,
            firstReviewedAt: pr.firstReviewedAt ?? s.firstReviewedAt ?? null,
            // The code host's own times when it gives them, so Insights matches it; otherwise when we noticed.
            closedAt: s.state === "open" ? null : (s.closedAt ?? pr.closedAt ?? new Date(now())),
            mergedAt: s.state === "merged" ? (pr.mergedAt ?? s.mergedAt ?? s.closedAt ?? new Date(now())) : pr.mergedAt,
            ...(s.draft === undefined ? {} : { draft: s.draft }),
            syncError: null,
            syncedAt: new Date(now()),
          })
          // Still as this pass read it: a run that pushed or somebody who marked it ready meanwhile knows better than this answer, and the next pass asks again.
          .where(and(eq(pullRequests.id, pr.id), sql`(${pullRequests.headSha}, ${pullRequests.draft}) is not distinct from (${pr.headSha}::text, ${pr.draft}::boolean)`));
        // "Mark ready for review" whose job never ran (a worker stopped under it) is carried out here.
        if (pr.readyRequestedAt && s.state === "open" && at0 - pr.readyRequestedAt.getTime() > 60_000) await markReady(pr.id);
        // A draft somebody marked ready: its reviewers (configured, or the code owners) are asked on the host now.
        const asked = await requestReadyReviewers(db, pr, s, hosts.syncForge(host));
        if (asked?.requested.length) log.log(`[reviews] asked ${asked.requested.join(", ")} to review ${pr.repo}#${pr.number}`);
        for (const problem of asked?.problems ?? []) log.warn(`[reviews] ${pr.repo}#${pr.number}: ${problem}`);
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        await db.update(pullRequests).set({ syncError: message.slice(0, 300), syncedAt: new Date(now()) }).where(eq(pullRequests.id, pr.id));
      }
    }
  }

  /**
   * "Mark ready for review" on a stack step or in the review inbox (gustwork#204): the web app notes
   * who asked on the PR and queues this. Only that PR leaves draft; the audit event and the request
   * for its reviewers are `carryOutReady`'s.
   */
  async function markReady(pullRequestId: string) {
    const [pr] = await db.select().from(pullRequests).where(eq(pullRequests.id, pullRequestId));
    if (!pr) return;
    const host = (await workspaceHosts([pr.workspaceId])).get(pr.workspaceId) ?? hosts.kind();
    const done = await carryOutReady(db, pr, hosts.syncForge(host));
    answers.delete(keyOf(host, pr.repo, pr.number));
    if (done.outcome === "none") return;
    if (done.outcome === "failed") log.warn(`[reviews] couldn't mark ${pr.repo}#${pr.number} ready for review: ${done.error}`);
    else log.log(`[reviews] marked ${pr.repo}#${pr.number} ready for review${done.reviewers?.requested.length ? `, and asked ${done.reviewers.requested.join(", ")} to review it` : ""}`);
    for (const problem of done.reviewers?.problems ?? []) log.warn(`[reviews] ${pr.repo}#${pr.number}: ${problem}`);
    // The run page and the session show the step's draft state.
    const [run] = await db.select({ sessionId: runs.sessionId }).from(runs).where(eq(runs.id, pr.runId));
    if (run?.sessionId) await notifySession(db, run.sessionId).catch(() => {});
  }

  return { syncStacks, syncReviews, markReady, workspaceHosts };
}
