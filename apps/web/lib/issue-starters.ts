import "server-only";
import {
  auditEvent,
  check,
  checkWorkspaceWork,
  effectiveIssueStarters,
  ISSUE_START_REFUSALS,
  ISSUE_START_REPLY_HOURS,
  issueFullName,
  issueKey,
  issueSenderName,
  issueStartPermission,
  issueStartRefusalReply,
  SYSTEM_ACTOR,
  type IssueStartRefusal,
  type IssueTrigger,
} from "@gustwork/core";
import { normalizeBaseUrl } from "@gustwork/auth";
import { auditEvents, guestsOf, organizations, teams, users, type workspaces } from "@gustwork/db";
import { and, eq, gt, sql } from "drizzle-orm";
import { loadActor, type CurrentUser } from "./actor";
import { db } from "./db";

/*
 * "Who can start work from GitHub issues" (gustwork#225, docs/issue-trackers.md): where a workspace
 * (or the organization, as its default) asks for a linked Gustwork account, the GitHub account
 * behind a label or a `/gustwork` comment must be linked to an active person who may start work in
 * the workspace and whose role allows the command. The work is then started by them, as if they had
 * asked in Gustwork. Everyone else starts nothing, and is told once how to link.
 *
 * Linking is proved through the GitHub App's user authorization (`users.github_user_id`,
 * packages/auth/src/github.ts); `users.github_login`, which people type for review routing, is
 * never looked at.
 */

type Workspace = typeof workspaces.$inferSelect;

export type IssueStarter =
  /** `actor` null: nobody is signed in and nobody has to be, as before. */
  | { actor: CurrentUser | null }
  /** `reply`: what to tell the person on the issue; missing when they were told recently or there is nobody to tell. */
  | { ignored: string; reply?: string };

/** Who starts the work a trigger asks for in `ws`, or why nobody does. */
export async function issueStarter(t: IssueTrigger, ws: Workspace): Promise<IssueStarter> {
  // Only GitHub accounts can be linked; the other trackers keep their own rule (docs/issue-trackers.md).
  if (t.issue.tracker !== "github") return { actor: null };
  const [org] = await db.select({ issueStarters: organizations.issueStarters, baseUrl: organizations.baseUrl }).from(organizations).where(eq(organizations.id, ws.organizationId));
  if (effectiveIssueStarters(ws.issueStarters, org?.issueStarters) !== "linked") return { actor: null };

  const githubUserId = Number(t.senderId);
  const valid = Number.isSafeInteger(githubUserId) && githubUserId > 0;
  const [linked] = valid
    ? await db
        .select({ id: users.id, status: users.status })
        .from(users)
        .where(and(eq(users.organizationId, ws.organizationId), eq(users.githubUserId, githubUserId)))
    : [];
  const refuse = (why: IssueStartRefusal) => refused(t, ws, why, valid ? githubUserId : null, org?.baseUrl ?? null);
  if (!linked) return refuse("not_linked");
  const actor = linked.status === "active" ? await loadActor(ws.organizationId, linked.id) : null;
  if (!actor) return refuse("removed");

  const [[team], guests] = await Promise.all([ws.teamId ? db.select({ name: teams.name }).from(teams).where(eq(teams.id, ws.teamId)) : [], guestsOf(db, ws.id)]);
  // The same two questions as in Gustwork itself: may they start work in this workspace, and does their role allow this.
  if (!checkWorkspaceWork(actor, { teamId: ws.teamId, teamName: team?.name ?? null, guests }).allowed) return refuse("no_access");
  if (!check(actor, issueStartPermission(t.command)).allowed) return refuse("no_permission");
  return { actor };
}

/**
 * Records the refusal and decides whether to say so on the issue: once per GitHub account and
 * repository in `ISSUE_START_REPLY_HOURS`, so someone who keeps trying (or a delivery GitHub sends
 * again) doesn't fill the issue with replies. Decided under a lock, so two deliveries at once
 * agree on which of them replies. Something with no GitHub account behind it (a label an app
 * added) gets no reply at all. The reply counts as given once it is decided here: the audit log is
 * append-only, so a comment GitHub then refuses (the App may not write to issues, GitHub is down)
 * is not offered again for the rest of the day. The refusal itself is in the audit log either way.
 */
async function refused(t: IssueTrigger, ws: Workspace, why: IssueStartRefusal, githubUserId: number | null, base: string | null): Promise<IssueStarter> {
  const repo = "repo" in t.issue ? t.issue.repo.toLowerCase() : "";
  const sender = issueSenderName(t.issue, t.sender) || "Someone";
  const reason = `${sender} can't start work here: ${ISSUE_START_REFUSALS[why]}`;
  const reply = await db.transaction(async (tx) => {
    let replied = false;
    if (githubUserId) {
      await tx.execute(sql`select pg_advisory_xact_lock(hashtext(${`gustwork-issue-refusal:${ws.organizationId}:${githubUserId}:${repo}`}))`);
      const [recent] = await tx
        .select({ id: auditEvents.id })
        .from(auditEvents)
        .where(
          and(
            eq(auditEvents.organizationId, ws.organizationId),
            eq(auditEvents.action, "issue.start_refused"),
            gt(auditEvents.createdAt, new Date(Date.now() - ISSUE_START_REPLY_HOURS * 3_600_000)),
            sql`${auditEvents.data}->>'githubUserId' = ${String(githubUserId)}`,
            sql`${auditEvents.data}->>'repo' = ${repo}`,
            sql`${auditEvents.data}->>'replied' = 'true'`,
          ),
        )
        .limit(1);
      replied = !recent;
    }
    await tx.insert(auditEvents).values(
      auditEvent(
        {
          action: "issue.start_refused",
          target: { type: "issue", id: issueKey(t.issue), name: issueFullName(t.issue) },
          data: { via: "github_issue", command: t.command, why, reason, sender: t.sender || null, githubUserId, repo, issue: t.issue.url, workspaceId: ws.id, replied },
        },
        { organizationId: ws.organizationId, actor: { ...SYSTEM_ACTOR, name: `GitHub ${sender}` }, source: "system" },
      ),
    );
    return replied;
  });
  // Where people reach Gustwork: set during setup, else GUSTWORK_URL. Not this request's address (`baseUrl` in lib/sign-in.ts),
  // which is wherever GitHub delivers webhooks; with neither, the reply names the page without a link.
  const home = base ?? (process.env.GUSTWORK_URL ? normalizeBaseUrl(process.env.GUSTWORK_URL) : null);
  const accountUrl = home ? `${home}/account` : null;
  return { ignored: reason, ...(reply ? { reply: issueStartRefusalReply({ login: t.sender, command: t.command, why, accountUrl }) } : {}) };
}
