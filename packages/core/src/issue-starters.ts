import type { IssueCommand } from "./issues";
import type { Permission } from "./permissions";

/*
 * Who may start work from a GitHub issue (gustwork#225, docs/issue-trackers.md). GitHub's own
 * answer (write access for a comment, triage access for a label) says nothing about
 * Gustwork: in a large GitHub organization most people have no Gustwork account, and some were
 * removed from Gustwork on purpose. A workspace, or the organization as its default, can ask for
 * more: the GitHub account must be linked to an active Gustwork person (proved through the GitHub
 * App's user authorization, never a typed login) who may open the workspace and whose role allows
 * what the command starts. The run is then theirs.
 */

/** `host`: anyone the code host trusts, as before. `linked`: only people with a linked Gustwork account. */
export const ISSUE_STARTERS = ["host", "linked"] as const;
export type IssueStarters = (typeof ISSUE_STARTERS)[number];

export const ISSUE_STARTERS_LABELS: Record<IssueStarters, string> = {
  host: "Anyone GitHub trusts",
  linked: "Only people with a linked Gustwork account",
};

export const isIssueStarters = (v: unknown): v is IssueStarters => typeof v === "string" && (ISSUE_STARTERS as readonly string[]).includes(v);

/** The workspace's own choice, else the organization's default, else anyone the host trusts. */
export const effectiveIssueStarters = (workspace: string | null | undefined, organization: string | null | undefined): IssueStarters =>
  isIssueStarters(workspace) ? workspace : isIssueStarters(organization) ? organization : "host";

/**
 * What a linked person's role must allow for a command, the same as in Gustwork itself: writing a
 * plan for `plan` and `fix` (which brings "Start sessions"), handing off for `implement` and
 * `fix-flaky`, which push a branch and open pull requests. `fix` also hands off at once where plans
 * need no approval, but only for someone who may hand off (short-path.ts).
 */
export const issueStartPermission = (command: IssueCommand): Permission => (command === "implement" || command === "fix-flaky" ? "hand_off" : "write_plans");

/** Why a person on GitHub was refused: recorded in the audit log, never shown on the issue beyond `issueStartRefusalReply`. */
export type IssueStartRefusal = "not_linked" | "removed" | "no_access" | "no_permission";

export const ISSUE_START_REFUSALS: Record<IssueStartRefusal, string> = {
  not_linked: "no Gustwork account is linked to this GitHub account",
  removed: "the Gustwork account linked to this GitHub account was removed",
  no_access: "their Gustwork account can't start work in this workspace",
  no_permission: "their Gustwork role doesn't allow this",
};

/** One reply per GitHub account and repository in this long, however often they try. */
export const ISSUE_START_REPLY_HOURS = 24;

/**
 * The comment a refused person gets on the issue. Only Gustwork's own words and the login GitHub
 * sent: nothing from the issue, and nothing about the account beyond what the person can act on.
 * A removed account reads like one that was never linked, so the issue doesn't say who was removed.
 * `accountUrl` null: Gustwork doesn't know its own address (no URL set), so the reply names the page without a link.
 */
export function issueStartRefusalReply(o: { login: string; command: IssueCommand; why: IssueStartRefusal; accountUrl: string | null }): string {
  const who = o.login ? `@${o.login}, ` : "";
  const start = `${who}Gustwork didn't start \`${o.command}\`: this repository only takes requests from people with a linked Gustwork account.`;
  if (o.why === "no_access" || o.why === "no_permission") {
    return `${start} Your Gustwork account is linked, but it may not start this here. Ask a Gustwork admin for access to the workspace or a role that allows it.`;
  }
  return `${start} Sign in to Gustwork, open Your account${o.accountUrl ? ` (${o.accountUrl})` : ""}, choose **Link GitHub**, then ask again. No Gustwork account? Ask a Gustwork admin for an invitation.`;
}
