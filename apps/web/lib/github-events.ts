import "server-only";
import { installationRoute, isHosted, recordInstallation, removeInstallation, setInstallationSuspended, withOrganization } from "@gustwork/db";
import { mayStartWork, parseCodeIndexEvent, parseDeploymentStatus, parseFixTrigger, parseInstallationEvent, parseIssueTrigger, parseMergedPullRequest, parsePullRequestEvent, webhookInstallationId } from "@gustwork/forge-github/webhook";
import { PermissionUnknown, type IssueRef } from "@gustwork/core";
import { GitHubForge } from "@gustwork/forge-github";
import { queueAutoReview } from "./auto-review";
import { db } from "./db";
import { fixFromComment } from "./feedback";
import { webhookHostScope } from "./code-host";
import { githubConnection } from "./github";
import { recordDeployment, recordMerge } from "./deploys";
import { startFromIssue } from "./issues";
import { enqueueCodeIndex } from "./queue";

/**
 * What Gustwork does with a GitHub event, whether a webhook delivered it (app/api/webhooks/github)
 * or polling found it (lib/github-poll.ts, HALL-148). The caller has checked where it came from
 * and wraps this in `onceDelivered`. The response says what happened, as GitHub's delivery log shows it.
 * 503: GitHub couldn't say who may push, so the event isn't handled yet. Polling lists it again, also one
 * a webhook brought, because a failed delivery makes polling take over (`deliveredEvents`).
 */
export async function handleGitHubEvent(name: string, payload: unknown): Promise<Response> {
  if (!isHosted()) return handle(name, payload);

  const lifecycle = parseInstallationEvent(name, payload);
  if (lifecycle) {
    if (lifecycle.action === "deleted") await removeInstallation(db, lifecycle.installationId);
    else {
      await recordInstallation(db, lifecycle);
      if (lifecycle.action === "suspend" || lifecycle.action === "unsuspend") await setInstallationSuspended(db, lifecycle.installationId, lifecycle.suspendedAt);
    }
  }
  const installationId = webhookInstallationId(payload);
  const organizationId = installationId ? await installationRoute(db, installationId) : null;
  if (!organizationId) return Response.json({ ok: true, skipped: lifecycle ? `installation ${lifecycle.action}` : "no organization holds this installation" });
  return withOrganization(organizationId, () => handle(name, payload));
}

/** Never throws: the refusal stands whether or not GitHub takes the comment. */
async function replyOnIssue(issue: IssueRef, body: string) {
  try {
    const conn = await githubConnection();
    if (conn) await new GitHubForge(conn.auth({ issues: true }), conn.urls).comment(issue, body);
  } catch (err) {
    console.error("[issues] could not reply on the issue", err);
  }
}

/** Whether GitHub says `login` may push to `repo`; no when GitHub isn't connected. Throws PermissionUnknown when it can't say. */
async function mayPush(repo: string, login: string): Promise<boolean> {
  const conn = await githubConnection();
  return conn ? mayStartWork(conn.auth({ readOnly: true }), repo, login, { api: conn.urls.api }) : false;
}

async function handle(name: string, payload: unknown): Promise<Response> {
  try {
    return await act(name, payload);
  } catch (err) {
    if (!(err instanceof PermissionUnknown)) throw err;
    console.warn(`[github] ${err.message}. The comment is handled when it is read again`);
    return Response.json({ error: "GitHub couldn't say whether the commenter may push to the repository" }, { status: 503 });
  }
}

async function act(name: string, payload: unknown): Promise<Response> {
  // Only workspaces on GitHub: with several code hosts (gustwork#212), the same path elsewhere is another repository.
  const scope = await webhookHostScope("github");
  // `/gustwork fix` on a pull request an agent opened: the agent addresses its review feedback (lib/feedback.ts).
  const fix = parseFixTrigger(name, payload);
  if (!("ignored" in fix)) {
    const result = await fixFromComment(fix.trigger, "GitHub", () => mayPush(fix.trigger.repo, fix.check.login), scope, async () => {
      const conn = await githubConnection();
      return conn ? new GitHubForge(conn.auth({ prComments: true }), conn.urls) : null;
    });
    return "ignored" in result ? Response.json({ ok: true, skipped: result.ignored }) : Response.json({ ok: true, ...result }, { status: 202 });
  }
  if (name === "issues" || name === "issue_comment") {
    const parsed = parseIssueTrigger(name, payload);
    // GitHub shows the response in the App's delivery log: say why nothing happened.
    if ("ignored" in parsed) return Response.json({ ok: true, skipped: parsed.ignored });
    const { trigger, check } = parsed;
    // A comment proves nothing about its author's access: ask GitHub, whether a webhook or polling brought it (gustwork#385).
    if (check && !(await mayPush("repo" in trigger.issue ? trigger.issue.repo : "", check.login))) {
      return Response.json({ ok: true, skipped: "only people who may push to the repository can start work with a comment" });
    }
    const result = await startFromIssue(trigger, scope);
    // Refused for want of a linked Gustwork account (gustwork#225), or because there is nothing to hand off: say so on the issue, in Gustwork's own words.
    if ("ignored" in result && result.reply) await replyOnIssue(trigger.issue, result.reply);
    return "ignored" in result ? Response.json({ ok: true, skipped: result.ignored }) : Response.json({ ok: true, ...result }, { status: 202 });
  }
  const codeJob = parseCodeIndexEvent(name, payload);
  if (codeJob) {
    await enqueueCodeIndex(codeJob);
    return Response.json({ ok: true, codeIndex: "discover" in codeJob ? "discover" : codeJob.repo }, { status: 202 });
  }
  const deploy = parseDeploymentStatus(name, payload);
  if (deploy) {
    const result = await recordDeployment(deploy, "github", undefined, scope);
    return Response.json(result.recorded ? { ok: true, deployment: result.deploymentId, matchedRun: result.runId } : { ok: true, skipped: result.reason });
  }
  if (name === "deployment_status") return Response.json({ ok: true, skipped: "nothing to record for this deployment status" });
  const merged = parseMergedPullRequest(name, payload);
  if (merged) {
    const { runId } = await recordMerge(merged, scope);
    return Response.json({ ok: true, merged: `${merged.repo}#${merged.number}`, matchedRun: runId });
  }
  const event = parsePullRequestEvent(name, payload);
  if (!event) return Response.json({ ok: true, skipped: "nothing to do for this event" });
  const result = await queueAutoReview(event, "github", scope);
  return Response.json({ ok: true, ...result }, { status: "queued" in result ? 202 : 200 });
}
