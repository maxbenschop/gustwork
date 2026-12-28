import type { RunEvent } from "@gustwork/core";
import { messages, runEvents, type Db, type runs } from "@gustwork/db";
import { dataSettings } from "./data-settings";
import type { Issues } from "./issues";
import type { Notifications, Tx } from "./notifications";

type Run = typeof runs.$inferSelect;

/** How a run ended, as people hear it. */
export interface RunEnd {
  status: "succeeded" | "failed" | "needs_human";
  /** Why it didn't succeed. */
  error?: string | null;
  /** It stopped to ask something. Whoever started it was told when it asked. */
  question?: boolean;
  /** The pull request it opened. */
  prUrl?: string | null;
}

/**
 * What people are told when a run ends: at the end of `execute`, in its set-up, or when the reaper gives it
 * up. Its session says why it didn't succeed, and whoever started it gets an inbox item.
 *
 * Written in `tx`, together with the end itself, so a worker that dies the next moment leaves nobody waiting
 * for a run that ended long ago (gustwork#456). Returns the inbox items to `send` once that is committed.
 */
export async function recordEnd(tx: Tx, notifications: Pick<Notifications, "recordRun">, run: Run, end: RunEnd): Promise<string[]> {
  if (end.status === "succeeded") {
    // Chat answers and plans arrive while you watch the session; only tell people about work that ran on its own.
    if (!end.prUrl && ["research", "plan"].includes(run.blueprint)) return [];
    return notifications.recordRun(tx, run, { event: "run_succeeded", latest: end.prUrl ? "Run finished and opened a pull request" : "Run finished", body: end.prUrl ?? "" });
  }
  if (end.question) return [];
  const latest = end.status === "needs_human" ? "Run needs your help" : "Run failed";
  if (run.sessionId) await tx.insert(messages).values({ sessionId: run.sessionId, role: "assistant", content: `${latest}: ${end.error || "unknown error"}`, runId: run.id });
  return notifications.recordRun(tx, run, { event: "run_blocked", latest, body: end.error ?? "" });
}

export interface FailedByReaperDeps {
  db: Db;
  notifications: Pick<Notifications, "recordRun" | "send" | "notifySlack">;
  issues: Pick<Issues, "report">;
}

/**
 * `onFailed` of the reaper (./durable): a run whose worker is gone never reaches the end of `execute`, where
 * the issue and the Slack thread it came from hear how it ended.
 */
export const failedByReaper =
  ({ db, notifications, issues }: FailedByReaperDeps) =>
  async (tx: Tx, run: Run, reason: string): Promise<() => Promise<void>> => {
    const due = await recordEnd(tx, notifications, run, { status: "failed", error: reason });
    const emit = async (e: RunEvent) => void (await db.insert(runEvents).values({ runId: run.id, event: (await dataSettings(db)).redactJson(e) }));
    return async () => {
      await notifications.send(due);
      await notifications.notifySlack(run);
      await issues.report(run, { status: "failed", question: false, prs: run.checkpoint?.prs ?? [] }, emit);
    };
  };
