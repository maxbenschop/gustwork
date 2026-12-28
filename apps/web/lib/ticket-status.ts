import "server-only";
import { isRepoIssue } from "@gustwork/core";
import { pullRequests, runEvents, runs, sessions, trackerProjects } from "@gustwork/db";
import { ticketTracker } from "@gustwork/trackers";
import { and, eq } from "drizzle-orm";
import { db } from "./db";

/**
 * When the last pull request of a run started from a Linear or Jira issue merges, the issue moves
 * to the "done" state its team or project maps (Settings → Integrations; docs/issue-trackers.md).
 * Never throws: the merge is already recorded, and the run's log says what went wrong.
 */
export async function closeTicketAfterMerge(runId: string): Promise<void> {
  const log = (message: string) => db.insert(runEvents).values({ runId, event: { type: "log", step: "report", message } }).catch(() => {});
  try {
    const [row] = await db.select({ issue: sessions.issue }).from(runs).innerJoin(sessions, eq(runs.sessionId, sessions.id)).where(eq(runs.id, runId));
    const issue = row?.issue;
    if (!issue || isRepoIssue(issue)) return;
    const prs = await db.select({ mergedAt: pullRequests.mergedAt }).from(pullRequests).where(eq(pullRequests.runId, runId));
    if (!prs.length || prs.some((p) => !p.mergedAt)) return;
    const [mapping] = await db
      .select({ statuses: trackerProjects.statuses })
      .from(trackerProjects)
      .where(and(eq(trackerProjects.tracker, issue.tracker), eq(trackerProjects.project, issue.project.toUpperCase())));
    const state = mapping?.statuses.done?.trim();
    const tracker = state ? ticketTracker(issue.tracker) : null;
    if (!state || !tracker) return;
    await tracker.setStatus(issue, state);
    await log(`Every pull request merged: moved ${issue.key} to ${state}`);
  } catch (err) {
    await log(`Could not move the issue after the merge: ${(err instanceof Error ? err.message : String(err)).slice(0, 500)}`);
  }
}
