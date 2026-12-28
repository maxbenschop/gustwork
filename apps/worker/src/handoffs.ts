import { changeOf, type CodeHostKind, type Forge } from "@gustwork/core";
import { handOffShortPlan, linkChange, messages, runs, startNextLeg, type Db } from "@gustwork/db";
import { and, eq } from "drizzle-orm";
import type { IssueReportInput } from "./issue-report";
import type { Notifications } from "./notifications";

type Run = typeof runs.$inferSelect;
export type ShortPathOutcome = "handed_off" | { skipped: string } | null;

const str = (v: unknown) => (typeof v === "string" ? v : undefined);

/** For the comment on the issue: what became of a plan asked for with `/gustwork fix` (HALL-115). Undefined for any other plan. */
export function shortPathNote(run: Pick<Run, "inputs">, outcome: ShortPathOutcome): IssueReportInput["shortPath"] {
  if (outcome === "handed_off") return { handedOff: true };
  // Someone handed it off from the session first: the usual comment about the plan is right.
  if (outcome && outcome.skipped !== "already handed off") return { note: `Not handed off: ${outcome.skipped}` };
  const reason = str(run.inputs.notShortPath);
  return reason ? { note: `Not on the short path: ${reason}` } : undefined;
}

export interface HandoffsDeps {
  db: Db;
  hostOf: (ws: { codeHost: string | null }) => CodeHostKind;
  enqueueRun: (runId: string) => Promise<void>;
  notifications: Pick<Notifications, "configuredBaseUrl">;
  log?: Pick<Console, "warn" | "error">;
}

export type Handoffs = ReturnType<typeof handoffs>;

/** Work a finished run starts on its own: the next repository of a change, and a short-path plan's hand-off. Neither ever fails the run that finished. */
export function handoffs({ db, hostOf, enqueueRun, notifications, log = console }: HandoffsDeps) {
  /** A queued run that can't be put on the queue fails, so its session says why and it can be started again. */
  async function failUnqueued(run: Run, runId: string, err: unknown) {
    const error = `Could not queue the run: ${err instanceof Error ? err.message : String(err)}`;
    const [failed] = await db
      .update(runs)
      .set({ status: "failed", error, finishedAt: new Date() })
      .where(and(eq(runs.id, runId), eq(runs.status, "queued")))
      .returning({ id: runs.id });
    if (failed && run.sessionId) await db.insert(messages).values({ sessionId: run.sessionId, role: "assistant", content: `Run failed: ${error}`, runId });
  }

  /** An event in the session, for a hand-off that went wrong. Best effort. */
  const say = (run: Run, content: string) =>
    run.sessionId ? db.insert(messages).values({ sessionId: run.sessionId, role: "assistant", kind: "event", content, runId: run.id }).then(() => {}, () => {}) : Promise.resolve();

  /**
   * After a run of a change across repositories succeeded (@gustwork/db change.ts): its pull requests
   * are linked from the earlier legs' ones, and the next repository's run is queued.
   */
  async function continueChange(run: Run, forge: Forge) {
    if (!changeOf(run.inputs)) return;
    await linkChange(db, run, forge, (message) => log.warn(`[change] run ${run.id}: ${message}`)).catch((err) => log.error(`[change] could not link the pull requests of run ${run.id}`, err));
    let next: Awaited<ReturnType<typeof startNextLeg>>;
    try {
      next = await startNextLeg(db, run, { host: hostOf });
    } catch (err) {
      log.error(`[change] could not start the next repository after run ${run.id}`, err);
      await say(run, "Not started: something went wrong starting the next repository of this change. Retry the last step of this stack to try again.");
      return;
    }
    if (!next) return;
    try {
      await enqueueRun(next.runId);
    } catch (err) {
      log.error(`[change] could not queue run ${next.runId} on ${next.repo}`, err);
      await failUnqueued(run, next.runId, err).catch(() => {});
    }
  }

  /** For the pull request body of a short-path hand-off: the plan was not reviewed, and the session it is in. */
  async function shortPlanSource(run: Run) {
    const base = await notifications.configuredBaseUrl();
    const plan = base && run.sessionId ? `[a short plan](${base}/w/${run.workspaceId}/s/${run.sessionId})` : "a short plan";
    return `${plan}, on the short path for small changes: the workspace's plans need no approval, so it was not reviewed before this pull request`;
  }

  /**
   * Hands off a finished short-path plan (@gustwork/db short-path.ts). The plan stays in the session whatever happens.
   * "handed_off" when the hand-off run is queued, why not when the plan stays a plan, null when there was nothing to hand off.
   */
  async function shortPathHandOff(run: Run): Promise<ShortPathOutcome> {
    let outcome: Awaited<ReturnType<typeof handOffShortPlan>>;
    try {
      outcome = await handOffShortPlan(db, run);
    } catch (err) {
      log.error(`[short-path] could not hand off the plan of run ${run.id}`, err);
      await say(run, "Not handed off: something went wrong. Hand the plan off from the session.");
      return null;
    }
    if (!outcome || !("runId" in outcome)) return outcome;
    // Handed off: the run exists and the session says so. If it can't be queued, fail that run as
    // startNextTurn does, so the session shows why and the plan can be handed off again.
    try {
      await enqueueRun(outcome.runId);
    } catch (err) {
      log.error(`[short-path] could not queue the hand-off run ${outcome.runId}`, err);
      await failUnqueued(run, outcome.runId, err).catch((e) => log.error(`[short-path] could not mark the hand-off run ${outcome.runId} failed`, e));
      return null;
    }
    return "handed_off";
  }

  return { continueChange, shortPlanSource, shortPathHandOff };
}
