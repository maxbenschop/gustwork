import { isRepoIssue, issueFullName, TRACKER_NAMES, type IssueRef, type IssueTracker, type RunEvent, type TrackerStatus } from "@gustwork/core";
import { runs, sessions, trackerProjects, type Db } from "@gustwork/db";
import { ticketTracker } from "@gustwork/trackers";
import { and, eq } from "drizzle-orm";
import type { CodeHosts } from "./code-hosts";
import { issueReport, type IssueReportInput } from "./issue-report";
import type { Notifications } from "./notifications";

type Run = typeof runs.$inferSelect;
type Emit = (e: RunEvent) => Promise<void>;

/** Blueprints whose runs work on the issue itself, as opposed to answering a question about it. */
export const movesIssue = (blueprint: string) => blueprint !== "research";

export interface IssuesDeps {
  db: Db;
  hosts: Pick<CodeHosts, "kinds" | "connected" | "forgeFor">;
  notifications: Pick<Notifications, "configuredBaseUrl">;
  /** The Linear or Jira client for an issue; `ticketTracker` from @gustwork/trackers. */
  ticketTracker?: (kind: "linear" | "jira") => IssueTracker | null;
}

export type RunOutcome = { status: "succeeded" | "failed" | "needs_human"; question: boolean; prs: { number: number; url: string }[]; planTitle?: string; shortPath?: IssueReportInput["shortPath"] };

export type Issues = ReturnType<typeof issues>;

/** The issue a session started from (GitHub, GitLab, Linear, Jira...): its runs link it, move it and report on it. */
export function issues({ db, hosts, notifications, ticketTracker: tickets = ticketTracker }: IssuesDeps) {
  /** The issue a run's session started from, for the runs that work on it: their pull requests link it. */
  async function sessionIssue(run: Run): Promise<IssueRef | undefined> {
    if (!run.sessionId || !movesIssue(run.blueprint)) return undefined;
    const [session] = await db.select({ issue: sessions.issue }).from(sessions).where(eq(sessions.id, run.sessionId));
    return session?.issue ?? undefined;
  }

  /** The tracker an issue lives in, ready to comment on it; null when that tracker isn't connected. */
  function trackerFor(issue: IssueRef): IssueTracker | null {
    // A code host: its own token, asking only for `issues`; if the installation never granted that, only this comment fails.
    if (isRepoIssue(issue)) {
      // An issue on a host this install doesn't reach (any more) can't be answered.
      if (!hosts.kinds().includes(issue.tracker) || !hosts.connected(issue.tracker)) return null;
      return hosts.forgeFor(issue.tracker, { issues: true });
    }
    return tickets(issue.tracker);
  }

  /**
   * Moves a Linear or Jira issue to the workflow state its team or project maps `status` to
   * (Settings → Integrations). Unmapped statuses leave the issue alone. Never fails the run.
   */
  async function move(run: Run, status: TrackerStatus, emit: Emit) {
    if (!run.sessionId || !movesIssue(run.blueprint)) return;
    try {
      const [session] = await db.select({ issue: sessions.issue }).from(sessions).where(eq(sessions.id, run.sessionId));
      const issue = session?.issue;
      if (!issue || isRepoIssue(issue)) return;
      const [mapping] = await db
        .select({ statuses: trackerProjects.statuses })
        .from(trackerProjects)
        .where(and(eq(trackerProjects.tracker, issue.tracker), eq(trackerProjects.project, issue.project.toUpperCase())));
      const state = mapping?.statuses[status]?.trim();
      const tracker = state ? trackerFor(issue) : null;
      if (!state || !tracker?.setStatus) return;
      await tracker.setStatus(issue, state);
      await emit({ type: "log", step: "report", message: `Moved ${issue.key} to ${state}` });
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      await emit({ type: "log", step: "report", message: `Could not move the issue: ${message.slice(0, 500)}` }).catch(() => {});
    }
  }

  /**
   * Posts the run's outcome on the issue its session came from, if any, attaches its pull requests to
   * a Linear or Jira issue, and moves that issue to "in review" once it has them. Never fails the run.
   */
  async function report(run: Run, outcome: RunOutcome, emit: Emit) {
    if (!run.sessionId) return;
    const [session] = await db.select().from(sessions).where(eq(sessions.id, run.sessionId));
    const issue = session?.issue;
    if (!issue) return;
    const tracker = trackerFor(issue);
    const where = issue.url || issueFullName(issue);
    if (!tracker) {
      await emit({ type: "log", step: "report", message: `Could not report to ${where}: ${TRACKER_NAMES[issue.tracker]} isn't connected` }).catch(() => {});
      return;
    }
    try {
      for (const pr of outcome.prs) if (pr.url && tracker.link) await tracker.link(issue, pr.url, `Pull request #${pr.number}`);
      const base = await notifications.configuredBaseUrl();
      const body = issueReport({
        blueprint: run.blueprint,
        ...outcome,
        sessionUrl: base && `${base}/w/${run.workspaceId}/s/${session.id}`,
        runUrl: base && `${base}/runs/${run.id}`,
      });
      if (body) {
        await tracker.comment(issue, body);
        await emit({ type: "log", step: "report", message: `Posted the result on ${where}` });
      }
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      await emit({ type: "log", step: "report", message: `Could not comment on the issue: ${message.slice(0, 500)}` }).catch(() => {});
    }
    if (outcome.status === "succeeded" && outcome.prs.length) await move(run, "in_review", emit);
  }

  return { sessionIssue, trackerFor, move, report };
}
