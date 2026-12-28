import { abandonedComment, abandonedPullRequest, auditEvent, branchCleanupDays, codeHostTerms, pushForkOf, SYSTEM_ACTOR, type CodeHostKind, type Forge } from "@gustwork/core";
import { auditEvents, notifySession, organizations, pullRequests, runs, stackItems, workspaces, type Db } from "@gustwork/db";
import { and, eq, inArray, isNotNull, isNull, lt, ne, sql } from "drizzle-orm";

/**
 * Removes what runs that ended without a merge left on the code host (gustwork#199): for each run
 * that failed or was cancelled longer ago than the organization's grace period, and that no newer
 * run continued on the same branch, it closes the draft pull requests nobody touched (with a short
 * comment) and deletes the branches that are not the head of an open pull request. A branch is only
 * swept when every run that worked on it ended that way: a failed address-feedback run on the pull
 * request (or stack step) of a run that succeeded removes nothing, and neither does a failed run a
 * later one finished. A run on a change ref (a review of somebody's pull request) is never swept.
 *
 * Never removed: a pull request a person took over (marked ready, or reviewed) and its branch; a
 * pull request Gustwork didn't open; in a stack, every step below one that is kept, since the kept
 * one is built on them; a merged step's branch, which the host's own "delete head branch" setting
 * decides about.
 *
 * Each run is looked at once (`runs.branches_cleaned_at`). A run whose host calls fail is tried
 * again at the next sweep; what was removed before the failure is recorded all the same. Every
 * removal is in the audit log, one `run.branches_cleaned` event per run.
 */
export interface CleanupResult {
  /** Runs looked at and settled. */
  runs: number;
  closed: number;
  deleted: number;
  /** Runs left for the next sweep because the code host refused a call. */
  failed: number;
}

interface Target {
  branch: string;
  /** Its position in the run's stack; undefined for a run with one branch. */
  position?: number;
  /** The step's pull request merged: its branch is the host's to delete. */
  merged: boolean;
  /** The pull requests Gustwork opened from this branch. */
  known: Set<number>;
}

const BATCH = 200;

export async function cleanUpAbandonedBranches(
  db: Db,
  /** One forge, or the forge of a workspace's code host (`workspaces.code_host`, null for the default) when the install has several (gustwork#212). */
  forgeOf: Forge | ((codeHost: string | null) => Forge),
  o: { organizationId: string; installDays: number | null; host?: CodeHostKind; now?: Date; limit?: number },
): Promise<CleanupResult> {
  const result: CleanupResult = { runs: 0, closed: 0, deleted: 0, failed: 0 };
  const [org] = await db.select({ days: organizations.branchCleanupDays }).from(organizations).where(eq(organizations.id, o.organizationId));
  const days = org ? branchCleanupDays(org.days, o.installDays) : null;
  if (days === null) return result;
  const now = o.now ?? new Date();

  const cutoff = new Date(now.getTime() - days * 86_400_000);
  // The run's own branches: `runs.branch`, and each step's branch when it is a stack.
  const mine = sql`(select ${runs.branch} as branch union select own.branch from ${stackItems} as own where own.run_id = ${runs.id})`;
  const due = await db
    .select({ run: runs, repo: workspaces.repo, pushFork: workspaces.pushFork, codeHost: workspaces.codeHost })
    .from(runs)
    .innerJoin(workspaces, eq(runs.workspaceId, workspaces.id))
    .where(
      and(
        eq(runs.organizationId, o.organizationId),
        inArray(runs.status, ["failed", "cancelled"]),
        isNotNull(runs.branch),
        // A review run works on a change ref (refs/pull/479/head): it has no branch of its own to remove.
        sql`${runs.branch} not like 'refs/%'`,
        isNull(runs.branchesCleanedAt),
        lt(runs.finishedAt, cutoff),
        // A run continued by a newer one on the same branch is history: the newer run owns the branch and its PRs.
        sql`not exists (select 1 from ${runs} as newer where newer.workspace_id = ${runs.workspaceId} and newer.branch = ${runs.branch} and newer.created_at > ${runs.createdAt})`,
        // Only when every run that worked on these branches ended without success, longer ago than
        // the grace period. A run that failed on the branch of one that succeeded (address feedback
        // on its pull request, or on a step of its stack) leaves that run's work alone, and so does
        // a failed run whose branch a later run finished on. A run that stopped to ask ("needs you")
        // only counts while it is the newest on its branch, still waiting for a person: once it was
        // answered or retried it stays `needs_human` for good, and the run that continued it decides.
        sql`not exists (
          select 1 from ${runs} as other
          where other.workspace_id = ${runs.workspaceId}
            and other.id <> ${runs.id}
            and not (
              other.status = 'needs_human'
              and exists (select 1 from ${runs} as later where later.workspace_id = other.workspace_id and later.branch = other.branch and later.created_at > other.created_at)
            )
            and (other.status not in ('failed', 'cancelled') or other.finished_at is null or other.finished_at >= ${cutoff.toISOString()}::timestamptz)
            and exists (
              select 1 from ${mine} as mine
              where mine.branch = other.branch
                or exists (select 1 from ${stackItems} as theirs where theirs.run_id = other.id and theirs.branch = mine.branch)
                or exists (select 1 from ${pullRequests} as pr where pr.run_id = other.id and pr.head = mine.branch)
            )
        )`,
      ),
    )
    // In no fixed order, so runs the host keeps refusing never hold up the others.
    .orderBy(sql`random()`)
    .limit(o.limit ?? BATCH);

  for (const { run, repo, pushFork, codeHost } of due) {
    // A workspace that pushes to a fork (gustwork#213): the branches are there, the pull requests in `repo`.
    const headRepo = pushForkOf({ repo, pushFork });
    const forge = typeof forgeOf === "function" ? forgeOf(codeHost) : forgeOf;
    const words = codeHostTerms(forge.kind ?? o.host ?? "github");
    const closed: number[] = [];
    const deleted: string[] = [];
    const kept: { branch: string; pr?: number; why: string }[] = [];
    let settled = false;
    try {
      const items = await db.select().from(stackItems).where(eq(stackItems.runId, run.id));
      if (!items.length) {
        // A run on one step of another run's stack (address feedback on that step) is settled with
        // nothing done: the stack's own run decides about its branches, top down, so a step is never
        // removed from under the ones built on it.
        const [step] = await db
          .select({ runId: stackItems.runId })
          .from(stackItems)
          .innerJoin(runs, eq(stackItems.runId, runs.id))
          .where(and(eq(runs.workspaceId, run.workspaceId), eq(stackItems.branch, run.branch!), ne(stackItems.runId, run.id)))
          .limit(1);
        if (step) {
          settled = true;
          continue;
        }
      }
      const branches = items.length ? items.map((i) => i.branch) : [run.branch!];
      const opened = await db
        .select({ number: pullRequests.number, head: pullRequests.head, state: pullRequests.state })
        .from(pullRequests)
        .where(and(eq(pullRequests.organizationId, o.organizationId), eq(pullRequests.repo, repo), inArray(pullRequests.head, branches)));
      const knownOn = (branch: string, own?: number | null) => new Set([...opened.filter((p) => p.head === branch).map((p) => p.number), ...(own ? [own] : [])]);
      const mergedOn = (branch: string) => opened.some((p) => p.head === branch && p.state === "merged");
      const targets: Target[] = items.length
        ? // From the top of the stack down: a step is only removed once nothing above it is kept.
          [...items].sort((a, b) => b.position - a.position).map((i) => ({ branch: i.branch, position: i.position, merged: i.state === "merged" || mergedOn(i.branch), known: knownOn(i.branch, i.prNumber) }))
        : [{ branch: run.branch!, merged: mergedOn(run.branch!), known: knownOn(run.branch!) }];

      let keptAbove: string | undefined;
      for (const t of targets) {
        if (t.merged) continue;
        if (keptAbove) {
          kept.push({ branch: t.branch, why: `${keptAbove} is built on it` });
          continue;
        }
        // The host's search first, then each pull request Gustwork opened by number: a search that
        // lags must never get the head of an open pull request deleted.
        const found = await forge.findPullRequest({ repo, head: t.branch, ...(headRepo ? { headRepo } : {}) });
        if (found && !t.known.has(found.number)) {
          kept.push({ branch: t.branch, pr: found.number, why: `Gustwork didn't open ${words.sigil}${found.number}` });
          keptAbove = t.branch;
          continue;
        }
        let keep: { pr: number; why: string } | undefined;
        const abandoned: number[] = [];
        let merged = false;
        for (const number of t.known) {
          const status = await forge.pullRequestStatus({ repo, pr: number });
          if (status.state === "merged") merged = true;
          if (status.state !== "open") continue;
          const verdict = abandonedPullRequest(status);
          if (verdict.close) abandoned.push(number);
          else keep = { pr: number, why: verdict.why };
        }
        if (keep) {
          kept.push({ branch: t.branch, ...keep });
          keptAbove = t.branch;
          continue;
        }
        for (const number of abandoned) {
          // The comment is a courtesy: a host that refuses it doesn't keep the draft open.
          await forge.postReview({ repo, pr: number, body: abandonedComment(run.status === "cancelled" ? "cancelled" : "failed", days), event: "COMMENT" }).catch(() => {});
          await forge.closePullRequest({ repo, pr: number });
          closed.push(number);
          if (t.position !== undefined) {
            // Said here rather than left to the stack sync, which would read it as closed by a person and ask about the steps above.
            await db
              .update(stackItems)
              .set({ state: "skipped", detail: `Closed by Gustwork: the run ended without a merge and nobody continued it`, afterClose: "done", updatedAt: new Date() })
              .where(and(eq(stackItems.runId, run.id), eq(stackItems.position, t.position)));
          }
        }
        if (merged) continue;
        if (await forge.deleteBranch({ repo: headRepo ?? repo, branch: t.branch })) deleted.push(t.branch);
      }
      settled = true;
    } catch (err) {
      result.failed++;
      console.warn(`[branch-cleanup] run ${run.id} (${repo}): ${err instanceof Error ? err.message : String(err)}`);
    } finally {
      if (settled) {
        // Only when nobody settled it meanwhile, so two workers' sweeps record one event.
        const marked = await db
          .update(runs)
          .set({ branchesCleanedAt: new Date() })
          .where(and(eq(runs.id, run.id), isNull(runs.branchesCleanedAt)))
          .returning({ id: runs.id });
        if (marked.length) result.runs++;
      }
      if (closed.length || deleted.length) {
        result.closed += closed.length;
        result.deleted += deleted.length;
        await db.insert(auditEvents).values(
          auditEvent(
            {
              action: "run.branches_cleaned",
              target: { type: "run", id: run.id, name: `the ${run.blueprint.replace(/^repo:/, "")} run` },
              data: { repo, closed, deleted, kept, status: run.status, finishedAt: run.finishedAt?.toISOString(), graceDays: days, workspaceId: run.workspaceId, sessionId: run.sessionId },
            },
            { organizationId: o.organizationId, actor: SYSTEM_ACTOR },
          ),
        );
        if (closed.length && run.sessionId) await notifySession(db, run.sessionId).catch(() => {});
      }
    }
  }
  return result;
}
