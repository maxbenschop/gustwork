/**
 * The one status message Gustwork keeps per Slack thread. Pure: the caller loads the
 * session's state, this decides what the message says and which buttons it shows.
 */

export type RunState = "queued" | "running" | "taken_over" | "succeeded" | "failed" | "needs_human" | "cancelled";

export interface ThreadState {
  title: string;
  workspace: string;
  startedBy: string;
  sessionUrl: string;
  run?: {
    id: string;
    blueprint: string;
    status: RunState;
    prUrl?: string | null;
    /** Steps started so far and the blueprint's step count, when known. */
    step?: number;
    steps?: number;
  };
  /** The latest plan version, when the session has a plan that hasn't been handed off. */
  planReady?: { versionId: string; version: number };
  /** An unanswered question from the agent. */
  question?: string;
  /** The unanswered question comes from this other repository of the change: the thread says so, and never quotes it. */
  questionIn?: string;
  /** Secrets or customer data were removed from the thread before the agent read it. */
  redacted?: boolean;
}

const IMPLEMENT = new Set(["implement-plan", "implement-stack"]);

/** The status word. It comes first in every message, so screen readers and notifications lead with it. */
export function statusWord(s: ThreadState): string {
  const run = s.run;
  if (s.question || s.questionIn || run?.status === "needs_human") return "Needs you";
  if (!run) return s.planReady ? "Plan ready" : "Starting";
  switch (run.status) {
    case "queued":
      return "Queued";
    case "running":
      if (IMPLEMENT.has(run.blueprint)) return run.step && run.steps ? `Implementing step ${Math.min(run.step, run.steps)} of ${run.steps}` : "Implementing";
      if (run.blueprint === "review-pr") return "Reviewing";
      return run.blueprint === "plan" ? "Planning" : "Researching";
    case "succeeded":
      if (run.prUrl) return "PR opened";
      if (s.planReady) return "Plan ready";
      return "Answered";
    case "taken_over":
      return "Taken over";
    case "cancelled":
      return "Cancelled";
    default:
      return "Failed";
  }
}

/** Slack's mrkdwn escaping: only &, < and > are special. */
export const escapeMrkdwn = (t: string) => t.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");

export const ACTION_HAND_OFF = "gustwork_hand_off";
export const ACTION_CANCEL = "gustwork_cancel";
export const ACTION_OPEN = "gustwork_open";

export interface SlackMessage {
  text: string;
  blocks: unknown[];
}

export function statusMessage(s: ThreadState): SlackMessage {
  const word = statusWord(s);
  const title = escapeMrkdwn(s.title);
  const details = [`Workspace: ${escapeMrkdwn(s.workspace)}`, `Started by ${escapeMrkdwn(s.startedBy)}`];
  if (s.run?.prUrl && /^https:\/\/[^\s|>]+$/.test(s.run.prUrl)) details.push(`<${s.run.prUrl}|Pull request>`);
  if (s.redacted) details.push("Secrets and customer data were removed from this thread before the agent read it");
  const buttons: unknown[] = [{ type: "button", action_id: ACTION_OPEN, text: { type: "plain_text", text: "Open in Gustwork" }, url: s.sessionUrl }];
  const busy = s.run?.status === "queued" || s.run?.status === "running" || s.run?.status === "taken_over";
  if (s.planReady && !busy && !s.question && !s.questionIn) {
    buttons.push({ type: "button", action_id: ACTION_HAND_OFF, style: "primary", text: { type: "plain_text", text: "Hand off to agent" }, value: s.planReady.versionId });
  }
  // Queued and running runs can be cancelled; a running one stops within seconds.
  if (busy && s.run) {
    buttons.push({ type: "button", action_id: ACTION_CANCEL, style: "danger", text: { type: "plain_text", text: "Cancel" }, value: s.run.id });
  }
  return {
    text: `${word}: ${s.title}`,
    blocks: [
      { type: "section", text: { type: "mrkdwn", text: `*${word}*  ${title}` } },
      { type: "context", elements: [{ type: "mrkdwn", text: details.join("  ·  ") }] },
      { type: "actions", elements: buttons },
    ],
  };
}

/** The reply that asks the starter to act. Mentions them so Slack notifies them. */
export function questionReply(slackUserId: string, question: string): string {
  return `<@${slackUserId}> The agent has a question: ${escapeMrkdwn(question)}\nReply in this thread to answer.`;
}

/**
 * The same for a question from another repository of a change (gustwork#213). It isn't quoted: the
 * thread belongs to the session's workspace, and its readers may not be allowed to open that one.
 */
export function questionElsewhereReply(slackUserId: string, repo: string, sessionUrl: string): string {
  return `<@${slackUserId}> The agent has a question about ${escapeMrkdwn(repo)}. <${sessionUrl}|Answer it in Gustwork>.`;
}
