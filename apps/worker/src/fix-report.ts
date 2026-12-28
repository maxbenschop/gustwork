import { ADDRESS_BLUEPRINT, fixCommentOf, fixStatus, type RunEvent } from "@gustwork/core";
import { messages, runEvents, runs, workspaces, type Db } from "@gustwork/db";
import { and, desc, eq, gt, inArray, sql } from "drizzle-orm";
import type { CodeHosts } from "./code-hosts";
import { plainText } from "./issue-report";
import type { Notifications } from "./notifications";

/*
 * The result of a `/gustwork fix` comment, posted as a reply to it (gustwork#321). A run can end in
 * the worker, in the web app (cancelled), or in the reaper, so this looks for ended runs that still
 * owe an answer instead of hooking into each of those places.
 */

type Addressed = Extract<RunEvent, { type: "feedback.addressed" }>;

export interface FixReport {
  status: "succeeded" | "failed" | "needs_human" | "cancelled";
  /** The agent paused to ask something. */
  question?: boolean;
  /** What the agent did, if it got that far. */
  addressed?: Pick<Addressed, "commit" | "summary">;
  sessionUrl?: string;
}

/**
 * The reply. The agent's one-line summary is the only text in it that isn't Gustwork's own, and goes
 * in as plain text; errors and questions stay in Gustwork, as for issues (issue-report.ts).
 */
export function fixReport(r: FixReport): string {
  const where = r.sessionUrl ? `[in Gustwork](${r.sessionUrl})` : "in Gustwork";
  const summary = r.addressed?.summary ? plainText(r.addressed.summary, 300) : "";
  const commit = r.addressed?.commit?.slice(0, 7);
  const pushed = commit ? (summary ? `Pushed ${commit}: ${summary}` : `Pushed ${commit}.`) : "";
  const lines: string[] = pushed ? [pushed] : [];
  if (r.status === "succeeded") {
    if (!r.addressed) lines.push(`The agent finished. See what it did ${where}.`);
    else if (!pushed) lines.push(summary ? `No code change needed: ${summary}` : `The agent changed no code. See why ${where}.`);
  } else if (r.status === "needs_human") {
    lines.push(r.question ? `The agent has a question. Answer it ${where}.` : `This needs a person now. See why, or take over, ${where}.`);
  } else if (r.status === "cancelled") lines.push(`The run was cancelled ${where}.`);
  else lines.push(`The run failed. See why ${where}.`);
  return fixStatus(lines.join("\n\n"));
}

/** Runs that ended longer ago than this are left alone: an answer that late helps nobody. */
const REPORT_WITHIN_MS = 24 * 3_600_000;

export interface FixReportsDeps {
  db: Db;
  hosts: Pick<CodeHosts, "hostOf" | "forgeFor">;
  notifications: Pick<Notifications, "configuredBaseUrl">;
  log?: Pick<Console, "error">;
}

/** Answers every `/gustwork fix` comment whose run ended and that wasn't answered yet, each at most once across workers. */
export function fixReports({ db, hosts, notifications, log = console }: FixReportsDeps) {
  const owed = sql`${runs.inputs} ? 'fixComment' and not ${runs.inputs} ? 'fixReported'`;

  return async function reportFixes(): Promise<void> {
    const ended = await db
      .select({ run: runs, ws: { id: workspaces.id, repo: workspaces.repo, codeHost: workspaces.codeHost } })
      .from(runs)
      .innerJoin(workspaces, eq(runs.workspaceId, workspaces.id))
      .where(and(eq(runs.blueprint, ADDRESS_BLUEPRINT), inArray(runs.status, ["succeeded", "failed", "needs_human", "cancelled"]), gt(runs.finishedAt, new Date(Date.now() - REPORT_WITHIN_MS)), owed))
      .orderBy(runs.finishedAt)
      .limit(50);
    for (const { run, ws } of ended) {
      // Claimed before posting, so two workers never both answer. A host that refuses the reply is not asked again.
      const [mine] = await db
        .update(runs)
        .set({ inputs: sql`${runs.inputs} || '{"fixReported": true}'::jsonb` })
        .where(and(eq(runs.id, run.id), owed))
        .returning({ id: runs.id });
      const comment = fixCommentOf(run.inputs);
      if (!mine || !comment || typeof run.inputs.prNumber !== "number") continue;
      try {
        const events = (
          await db
            .select({ event: runEvents.event })
            .from(runEvents)
            .where(and(eq(runEvents.runId, run.id), sql`${runEvents.event}->>'type' = 'feedback.addressed'`))
            .orderBy(desc(runEvents.id))
        ).map((e) => e.event as Addressed);
        const [question] = await db.select({ id: messages.id }).from(messages).where(and(eq(messages.runId, run.id), eq(messages.kind, "question"))).limit(1);
        const base = await notifications.configuredBaseUrl();
        const body = fixReport({
          status: run.status as FixReport["status"],
          question: !!question,
          // A run resumed after a restart repeats the step and finds nothing left to push: the attempt that pushed says what happened.
          addressed: events.find((e) => e.commit) ?? events[0],
          sessionUrl: base && run.sessionId ? `${base}/w/${ws.id}/s/${run.sessionId}` : undefined,
        });
        await hosts.forgeFor(hosts.hostOf(ws), { prComments: true }).replyToReviewThread({ repo: ws.repo, pr: run.inputs.prNumber, thread: comment.thread, body });
      } catch (err) {
        log.error(`[fix-report] could not answer the comment that started run ${run.id}`, err);
      }
    }
  };
}
