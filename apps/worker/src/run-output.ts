import { planTitle, UNTITLED_PLAN, type RunEvent } from "@gustwork/core";
import { carryThreads, comments, messages, planVersions, plans, runs, stackItems, type Db } from "@gustwork/db";
import { and, desc, eq, inArray, isNotNull } from "drizzle-orm";
import type { Notifications } from "./notifications";

type Run = typeof runs.$inferSelect;

/** Lines added and removed between two versions, for the "+66 −4" on plan cards. */
export function lineDiff(before: string, after: string) {
  const count = (text: string) => text.split("\n").reduce((m, l) => m.set(l, (m.get(l) ?? 0) + 1), new Map<string, number>());
  const a = count(before);
  const b = count(after);
  let added = 0;
  let removed = 0;
  for (const [l, n] of b) added += Math.max(0, n - (a.get(l) ?? 0));
  for (const [l, n] of a) removed += Math.max(0, n - (b.get(l) ?? 0));
  return before ? { added, removed } : { added: after.split("\n").length, removed: 0 };
}

export interface RunOutputDeps {
  db: Db;
  notifyRun: Notifications["notifyRun"];
  /** The organization's redaction (docs/data.md). */
  redact: (text: string) => Promise<string>;
}

export type RunOutput = ReturnType<typeof runOutput>;

/** What a run's events leave behind: chat answers, plan versions and the stack table. */
export function runOutput({ db, notifyRun, redact }: RunOutputDeps) {
  /**
   * Saves agent output: chat answers become messages, plans become (new versions of) plan documents.
   * Returns the plan's title when it saved a plan.
   */
  async function save(run: Run, e: Extract<RunEvent, { type: "output" }>): Promise<string | undefined> {
    if (!run.sessionId) return;
    if (e.kind === "message") {
      await db.insert(messages).values({ sessionId: run.sessionId, role: "assistant", content: await redact(e.content), runId: run.id });
      return;
    }
    const title = planTitle(e.content) ?? UNTITLED_PLAN;
    const existingPlanId = typeof run.inputs.planId === "string" ? run.inputs.planId : undefined;
    const planId = existingPlanId ?? (await db.insert(plans).values({ sessionId: run.sessionId, title }).returning())[0]!.id;
    const [last] = await db.select().from(planVersions).where(eq(planVersions.planId, planId)).orderBy(desc(planVersions.version)).limit(1);
    const version = (last?.version ?? 0) + 1;
    const [v] = await db.insert(planVersions).values({ planId, version, content: e.content, createdBy: run.createdBy }).returning();
    if (last) await carryThreads(db, last, v!, Array.isArray(run.inputs.threadIds) ? run.inputs.threadIds.map(String) : []);
    await db.insert(messages).values({
      sessionId: run.sessionId,
      role: "assistant",
      kind: "plan",
      content: title,
      runId: run.id,
      planVersionId: v!.id,
      meta: lineDiff(last?.content ?? "", e.content),
    });
    if (existingPlanId) {
      const earlier = await db.select({ id: planVersions.id }).from(planVersions).where(eq(planVersions.planId, planId));
      const commenters = await db
        .selectDistinct({ id: comments.authorId })
        .from(comments)
        .where(and(inArray(comments.planVersionId, earlier.map((x) => x.id)), isNotNull(comments.authorId)));
      await notifyRun(run, { event: "plan_version", to: commenters.map((c) => c.id), actorId: run.createdBy, latest: `Version ${version} of "${title}" is ready` });
    }
    return title;
  }

  /** Keeps the run's stack table in step with the engine: one row per PR, replaced whole on every change. */
  async function saveStackItem(runId: string, e: Extract<RunEvent, { type: "stack.item" }>) {
    const row = {
      number: e.number,
      title: e.title,
      branch: e.branch,
      state: e.state,
      detail: e.detail ?? null,
      prNumber: e.pr?.number ?? null,
      prUrl: e.pr?.url ?? null,
      checksPassed: e.checks?.passed ?? null,
      checksTotal: e.checks?.total ?? null,
      added: e.lines?.added ?? null,
      removed: e.lines?.removed ?? null,
      review: e.review ?? null,
      afterClose: e.afterClose ?? null,
      ci: e.ci ?? null,
      updatedAt: new Date(),
    };
    await db
      .insert(stackItems)
      .values({ runId, position: e.position, ...row })
      .onConflictDoUpdate({ target: [stackItems.runId, stackItems.position], set: row });
  }

  return { save, saveStackItem };
}
