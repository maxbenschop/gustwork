import { isRepoIssue, type IssueRef } from "./ports";

/*
 * Starting work from an issue tracker (docs/issue-trackers.md). GitHub Issues,
 * GitLab issues, Linear and Jira share the same triggers:
 *
 * - the `gustwork` label starts a plan session for the issue;
 * - the `gustwork:flaky` label starts the flaky-test fixer;
 * - a comment `/gustwork plan`, `/gustwork implement` or `/gustwork fix-flaky` does the same,
 *   and any text after the command is passed on as extra instructions;
 * - a comment `/gustwork fix` takes the short path for small changes (short-path.ts): a short
 *   plan, handed off at once as one pull request when the workspace's plans need no approval.
 *
 * Each tracker's adapter turns its webhooks into an `IssueTrigger`; what to start
 * is decided in one place (apps/web/lib/issues.ts).
 */

export type IssueCommand = "plan" | "implement" | "fix" | "fix-flaky";

export const PLAN_LABEL = "gustwork";
export const FLAKY_LABEL = "gustwork:flaky";

export interface IssueTrigger {
  command: IssueCommand;
  /** Title and body are untrusted: they reach agents fenced, like any input. */
  issue: IssueRef & { title: string; body: string };
  /** Who labelled or commented, as the tracker names them (a GitHub login, a Linear or Jira display name). */
  sender: string;
  /**
   * The tracker's own id for that account, where the webhook carries one that can't be renamed or
   * reused (GitHub's numeric user id), and only for a person: a bot or app has none. It is what a
   * linked Gustwork account is matched on (issue-starters.ts); `sender` is only a name.
   */
  senderId?: string;
  /** Text after a comment command, if any. */
  instructions: string;
}

/**
 * `/gustwork plan`, `/gustwork implement more tests please`, … on the first line of a comment.
 * On a pull request `/gustwork fix` means something else (feedback.ts): the code hosts' webhooks
 * tell the two apart by what the comment is on.
 */
export function parseCommand(text: string): { command: IssueCommand; instructions: string } | null {
  const m = /^\s*\/gustwork[ \t]+(plan|implement|fix-flaky|fix(?!-))\b[ \t]*([^\n]*)(?:\n([\s\S]*))?$/i.exec(text);
  if (!m) return null;
  const instructions = [m[2], m[3]].map((s) => s?.trim() ?? "").filter(Boolean).join("\n");
  return { command: m[1]!.toLowerCase() as IssueCommand, instructions };
}

/** What adding this label starts, if anything. */
export function commandForLabel(label: string): IssueCommand | undefined {
  const l = label.trim().toLowerCase();
  return l === PLAN_LABEL ? "plan" : l === FLAKY_LABEL ? "fix-flaky" : undefined;
}

/** What adding these labels starts: the flaky fixer wins over a plan when both are added at once. */
export function commandForLabels(labels: string[]): IssueCommand | undefined {
  const commands = labels.map(commandForLabel);
  return commands.includes("fix-flaky") ? "fix-flaky" : commands.includes("plan") ? "plan" : undefined;
}

/**
 * Stable key for "the session that belongs to this issue". GitHub and GitLab repository
 * paths are case-insensitive; Linear and Jira issues are keyed by id, so a moved or renamed issue
 * keeps its session.
 */
export function issueKey(issue: IssueRef): string {
  return isRepoIssue(issue) ? `${issue.tracker}:${issue.repo.toLowerCase()}#${issue.number}` : `${issue.tracker}:${issue.id}`;
}

/** How the person who labelled or commented is named: "@login" on GitHub and GitLab, the display name in Azure Boards, Linear and Jira. */
export function issueSenderName(issue: IssueRef, sender: string): string {
  return sender ? (isRepoIssue(issue) && issue.tracker !== "azure-devops" ? `@${sender}` : sender) : "";
}

/** "#12" on GitHub, "ENG-123" in Linear and Jira. */
export function issueName(issue: IssueRef): string {
  return isRepoIssue(issue) ? `#${issue.number}` : issue.key;
}

/** "acme/api#12", "ENG-123": unambiguous across repositories. */
export function issueFullName(issue: IssueRef): string {
  return isRepoIssue(issue) ? `${issue.repo}#${issue.number}` : issue.key;
}

export const TRACKER_NAMES: Record<IssueRef["tracker"], string> = { github: "GitHub", gitlab: "GitLab", "azure-devops": "Azure Boards", bitbucket: "Bitbucket", "bitbucket-dc": "Bitbucket", linear: "Linear", jira: "Jira" };
