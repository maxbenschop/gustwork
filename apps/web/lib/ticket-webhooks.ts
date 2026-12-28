import "server-only";
import { REVIEW_CAP_NEXT, type IssueCommand, type IssueTrigger } from "@gustwork/core";
import type { JiraTracker, LinearTracker } from "@gustwork/trackers";
import { startFromIssue, type StartResult } from "./issues";

/** A webhook body bigger than this is not an issue or comment event. */
export const MAX_WEBHOOK_BYTES = 5 * 1024 * 1024;

/**
 * Starts the work a Linear or Jira webhook asked for. The webhook says only which issue and who; the
 * title and description are read from the tracker now, so a forged or stale payload can't supply
 * them. When nothing starts, the reason goes back on the issue as a comment, so the person who asked
 * isn't left guessing: these trackers have no delivery log people look at.
 */
export async function startFromTicket(
  tracker: LinearTracker | JiraTracker,
  t: { issueId: string; command: IssueCommand; instructions: string; sender: string },
): Promise<StartResult> {
  const issue = await tracker.getIssue(t.issueId);
  const trigger: IssueTrigger = { command: t.command, issue: { ...issue.ref, title: issue.title, body: issue.body }, sender: t.sender, instructions: t.instructions };
  const result = await startFromIssue(trigger);
  if ("ignored" in result) {
    // Only Gustwork's own words: the reasons never quote the issue or agent output.
    await tracker.comment(issue.ref, `Gustwork didn't start \`${t.command}\`: ${result.ignored}.`).catch((err) => console.error("[issues] could not comment on the issue", err));
  } else if (result.waiting) {
    // Handed off, but over the review cap (gustwork#214): say why nothing opens yet. Gustwork's own words only.
    await tracker.comment(issue.ref, `Gustwork handed off the plan. ${result.waiting} ${REVIEW_CAP_NEXT}`).catch((err) => console.error("[issues] could not comment on the issue", err));
  }
  return result;
}

export const webhookResponse = (result: StartResult) => ("ignored" in result ? Response.json({ ok: true, skipped: result.ignored }) : Response.json({ ok: true, ...result }, { status: 202 }));

/** Reads a webhook's raw body, refusing oversized ones before and after reading. */
export async function readBody(request: Request): Promise<Buffer | Response> {
  if (Number(request.headers.get("content-length") ?? 0) > MAX_WEBHOOK_BYTES) return Response.json({ error: "payload too large" }, { status: 413 });
  const body = Buffer.from(await request.arrayBuffer());
  return body.length > MAX_WEBHOOK_BYTES ? Response.json({ error: "payload too large" }, { status: 413 }) : body;
}
