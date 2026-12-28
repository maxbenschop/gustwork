import { cleanText, clipDiff, runEval, type ChatModel, type EvalCaseInput, type EvalJob, type EvalResultRow, type Forge, type ModelAccess, type PromptLoader } from "@gustwork/core";
import { customReviewers, evalCases, evalResults, evalRuns, reviewerLive, reviewerVersions, workspaces, type Db } from "@gustwork/db";
import { and, desc, eq, sql } from "drizzle-orm";

/**
 * Reviewer evals (docs/evals.md). Importing a PR and replaying it are both plain
 * API calls: GitHub for the diff, the model for the review. No sandbox is involved,
 * and nothing is ever posted back to GitHub.
 */
export interface EvalDeps {
  store: EvalStore;
  /** A forge for one job, on the workspace's code host; with the GitHub App it mints its own repo-scoped tokens. */
  forge: (codeHost?: string | null) => Forge;
  /**
   * Model access for one pass over an eval. In the worker this is a key on the model gateway,
   * so every call is logged and counts towards budgets like a run's. `halt` gives the reason once
   * the eval is over its own budget, which stops it; `revoke` ends the key.
   */
  access: (run: EvalRunRow) => Promise<{ model: ModelAccess; chat: ChatModel; halt?: () => string | undefined; revoke?: () => void }>;
}

export interface EvalRunRow {
  id: string;
  evalSetId: string;
  reviewer: string;
  status: string;
  versions: { key: string; prompt: string }[];
  providerId: string | null;
  model: string;
  createdBy: string | null;
  startedAt: Date | null;
}

/** An imported PR as stored: the diff is null until the import has run. */
export type StoredCase = Omit<EvalCaseInput, "diff"> & { id: string; diff: string | null };

/** What the eval jobs read and write. `evalStore` is the database; tests use one in memory. */
export interface EvalStore {
  /** `codeHost`: the workspace's (`workspaces.code_host`), null or absent for the install's default. */
  importCase(caseId: string): Promise<{ status: string; prNumber: number; repo: string; codeHost?: string | null } | undefined>;
  updateCase(caseId: string, patch: Partial<typeof evalCases.$inferInsert>): Promise<void>;
  run(evalRunId: string): Promise<EvalRunRow | undefined>;
  /** Imported cases of a set. */
  readyCases(evalSetId: string): Promise<StoredCase[]>;
  storedResults(evalRunId: string): Promise<{ caseId: string; versionKey: string }[]>;
  updateRun(evalRunId: string, patch: Partial<typeof evalRuns.$inferInsert>): Promise<void>;
  /**
   * Stores one review and counts it as done. "duplicate": already stored, nothing counted.
   * "gone": its PR was removed from the set since the eval started, so there is nothing to store.
   * Throws when the run itself no longer exists (its set was deleted), which stops the eval.
   */
  saveResult(evalRunId: string, row: EvalResultRow): Promise<"stored" | "duplicate" | "gone">;
}

export async function handleEvalJob(job: EvalJob, deps: EvalDeps, signal?: AbortSignal) {
  if (job.kind === "import") await importCase(job.caseId, deps);
  else await executeEval(job.evalRunId, deps, signal);
}

/** Fetches the PR and stores its diff, so later evals replay it even if the branch is gone. */
async function importCase(caseId: string, { store, forge }: EvalDeps) {
  const row = await store.importCase(caseId);
  if (!row || row.status !== "importing") return;
  try {
    const pr = await forge(row.codeHost).pullRequest({ repo: row.repo, number: row.prNumber });
    if (!pr.diff.trim()) throw new Error("the pull request has an empty diff");
    await store.updateCase(caseId, { status: "ready", error: null, title: pr.title, prUrl: pr.url, headSha: pr.headSha, diff: clipDiff(cleanText(pr.diff)) });
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    const reason = / 404 /.test(message) ? "it doesn't exist, or Gustwork's GitHub connection can't see it" : message.slice(0, 300);
    await store.updateCase(caseId, { status: "failed", error: `Couldn't import #${row.prNumber} from ${row.repo}: ${reason}. Remove it or re-import.` });
  }
}

/** Evals this process is replaying. A second job for the same eval waits for the first to stop. */
const active = new Map<string, Promise<void>>();

/**
 * One eval is one queue job. pg-boss hands the job out again when its worker died
 * (no heartbeat) or it outlived EVAL_QUEUE_OPTIONS.expireInSeconds; the new pass then
 * continues from the stored results. `signal` is the job's: pg-boss aborts it when this
 * pass no longer holds the job, and the pass stops without settling the run.
 */
async function executeEval(evalRunId: string, deps: EvalDeps, signal?: AbortSignal) {
  const prior = active.get(evalRunId);
  const pass = (async () => {
    await prior?.catch(() => {});
    await replay(evalRunId, deps, signal);
  })();
  active.set(evalRunId, pass);
  try {
    await pass;
  } finally {
    if (active.get(evalRunId) === pass) active.delete(evalRunId);
  }
}

async function replay(evalRunId: string, { store, access }: EvalDeps, signal?: AbortSignal) {
  const run = await store.run(evalRunId);
  // "running" is accepted too: this job is only handed out again once the pass before it lost it.
  if (!run || (run.status !== "queued" && run.status !== "running") || signal?.aborted) return;
  let revoke: (() => void) | undefined;
  try {
    const { model, chat, ...key } = await access(run);
    revoke = key.revoke;
    // An incident PR without a culprit can't be scored, so it is left out.
    const cases = (await store.readyCases(run.evalSetId)).flatMap((c) => (c.diff && (c.type === "clean" || c.culprit) ? [{ ...c, diff: c.diff }] : []));
    const live = new Set(cases.flatMap((c) => run.versions.map((v) => `${c.id}:${v.key}`)));
    const have = new Set((await store.storedResults(run.id)).map((e) => `${e.caseId}:${e.versionKey}`).filter((k) => live.has(k)));
    await store.updateRun(run.id, { status: "running", startedAt: run.startedAt ?? new Date(), total: live.size, done: have.size });
    await runEval({
      cases,
      versions: run.versions,
      chat,
      model,
      signal,
      skip: (caseId, key) => have.has(`${caseId}:${key}`),
      onResult: async (r) => {
        await store.saveResult(run.id, r);
        // Over budget: every further call would be refused, so stop with the reason instead of recording each refusal.
        const over = key.halt?.();
        if (over) throw new Error(over);
      },
    });
    // Aborted: the job went to another pass, which finishes the run.
    if (signal?.aborted) return;
    await store.updateRun(run.id, { status: "finished", finishedAt: new Date() });
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    await store.updateRun(run.id, { status: "failed", error: message.slice(0, 1000), finishedAt: new Date() });
  } finally {
    revoke?.();
  }
}

/** Postgres foreign_key_violation; drizzle wraps the driver's error as `cause`. */
const isForeignKeyViolation = (err: unknown) => [err, (err as { cause?: unknown } | null)?.cause].some((e) => (e as { code?: unknown } | null | undefined)?.code === "23503");

export function evalStore(db: Db): EvalStore {
  return {
    async importCase(caseId) {
      const [row] = await db
        .select({ status: evalCases.status, prNumber: evalCases.prNumber, repo: workspaces.repo, codeHost: workspaces.codeHost })
        .from(evalCases)
        .innerJoin(workspaces, eq(workspaces.id, evalCases.workspaceId))
        .where(eq(evalCases.id, caseId));
      return row;
    },
    async updateCase(caseId, patch) {
      await db.update(evalCases).set(patch).where(eq(evalCases.id, caseId));
    },
    async run(evalRunId) {
      const [run] = await db.select().from(evalRuns).where(eq(evalRuns.id, evalRunId));
      return run;
    },
    readyCases: (evalSetId) =>
      db
        .select({ id: evalCases.id, type: evalCases.type, diff: evalCases.diff, culprit: evalCases.culprit })
        .from(evalCases)
        .where(and(eq(evalCases.evalSetId, evalSetId), eq(evalCases.status, "ready"))) as Promise<StoredCase[]>,
    storedResults: (evalRunId) => db.select({ caseId: evalResults.evalCaseId, versionKey: evalResults.versionKey }).from(evalResults).where(eq(evalResults.evalRunId, evalRunId)),
    async updateRun(evalRunId, patch) {
      await db.update(evalRuns).set(patch).where(eq(evalRuns.id, evalRunId));
    },
    async saveResult(evalRunId, r) {
      let stored: { id: string }[];
      try {
        stored = await db
          .insert(evalResults)
          .values({ evalRunId, evalCaseId: r.caseId, versionKey: r.versionKey, status: r.status, error: r.error ?? null, comments: r.comments })
          .onConflictDoNothing()
          .returning({ id: evalResults.id });
      } catch (err) {
        if (!isForeignKeyViolation(err)) throw err;
        // The PR left the set mid-run. Its reviews no longer count towards the total.
        const run = await db.update(evalRuns).set({ total: sql`greatest(${evalRuns.total} - 1, ${evalRuns.done})` }).where(eq(evalRuns.id, evalRunId)).returning({ id: evalRuns.id });
        // No run either: the whole set was deleted. Throwing stops the eval instead of paying for reviews nobody can store.
        if (run.length === 0) throw new Error("The eval was deleted while it was running.");
        return "gone";
      }
      if (stored.length === 0) return "duplicate";
      await db.update(evalRuns).set({ done: sql`${evalRuns.done} + 1` }).where(eq(evalRuns.id, evalRunId));
      return "stored";
    },
  };
}

/**
 * Real reviews use the promoted version of a reviewer when there is one, and the
 * file in prompts/reviewers/ otherwise. Every other prompt loads as before.
 */
export function promotedPrompts(livePrompt: (reviewer: string) => Promise<string | undefined>, files: PromptLoader): PromptLoader {
  return async (ref) => {
    const name = /^@reviewers\/([a-z0-9-]+)\.md$/.exec(ref)?.[1];
    return (name && (await livePrompt(name))) || files(ref);
  };
}

/**
 * The promoted prompt of a reviewer, if a saved version was promoted. A reviewer saved in Gustwork
 * (gustwork#220) has no file to fall back to: with nothing promoted (say configuration reset it),
 * its newest version runs, the one Admin > Reviewers shows as live.
 */
export const livePrompt = (db: Db) => async (reviewer: string) => {
  const [live] = await db
    .select({ prompt: reviewerVersions.prompt })
    .from(reviewerLive)
    .innerJoin(reviewerVersions, eq(reviewerVersions.id, reviewerLive.versionId))
    .where(eq(reviewerLive.reviewer, reviewer))
    .limit(1);
  if (live) return live.prompt;
  const [newest] = await db
    .select({ prompt: reviewerVersions.prompt })
    .from(reviewerVersions)
    .innerJoin(customReviewers, and(eq(customReviewers.organizationId, reviewerVersions.organizationId), eq(customReviewers.name, reviewerVersions.reviewer)))
    .where(eq(reviewerVersions.reviewer, reviewer))
    .orderBy(desc(reviewerVersions.version))
    .limit(1);
  return newest?.prompt;
};
