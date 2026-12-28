/**
 * One agent turn at a time. Messages sent while the agent works wait in a queue;
 * when it is free, everything waiting goes to it as one turn with each author named.
 * Pure functions only: @gustwork/db reads the queue and writes the run.
 */

import type { FixComment } from "./feedback";
import type { ShortPathHandOff } from "./short-path";

/** What a turn does: answer, write a plan, or address review feedback on a pull request (feedback.ts). */
export type TurnMode = "research" | "plan" | "address";

/** The pull request an `address` turn works on. */
export interface AddressTarget {
  /**
   * The workspace of the pull request's repository, where the turn runs: a change across repositories
   * has pull requests outside its session's own (gustwork#213). Missing on a request an older release
   * queued: the session's.
   */
  workspaceId?: string;
  /** The pull request's number on the code host. */
  pr: number;
  /** Its head branch: the one the run pushes new commits to. */
  branch: string;
  environmentId: string | null;
  /** The `/gustwork fix` comment that asked, which gets the result. */
  comment?: FixComment;
}

/** A message waiting for the agent, oldest first. */
export interface QueuedTurnMessage {
  id: string;
  authorId: string | null;
  authorName: string | null;
  content: string;
  createdAt: Date;
  mode: TurnMode;
  providerId: string | null;
  model: string;
  /** Sent to the agent instead of `content`; such a message is always a turn of its own. */
  prompt?: string;
  /** With mode "address": the pull request whose review feedback this turn addresses. Always a turn of its own. */
  address?: AddressTarget;
  planId?: string;
  /** The review threads a plan revision addresses. */
  threadIds?: string[];
  /** The agent's question this message answers. */
  answers?: string;
  /** Tool calls approved for this turn, each allowed once (`toolCallKey`). Only on an answer to the agent's question. */
  approvedToolCalls?: string[];
  /** "Make this change" (short-path.ts): the plan this turn writes is handed off as one pull request. Only with `prompt`. */
  short?: ShortPathHandOff;
  /** `/gustwork fix` on an issue that stays a plan: why, for the comment on the issue when the plan is written. Only with `prompt`. */
  notShort?: string;
}

export interface Turn {
  /** The queued messages this turn answers, in order. */
  messageIds: string[];
  mode: TurnMode;
  providerId: string | null;
  model: string;
  question: string;
  address?: AddressTarget;
  planId?: string;
  threadIds?: string[];
  /** The agent's question this turn answers: the run that starts is recorded on it. */
  answers?: string;
  /** Tool calls approved for this turn, each allowed once (`toolCallKey`). Only on an answer to the agent's question. */
  approvedToolCalls?: string[];
  /** The plan this turn writes is handed off at once, as one pull request (short-path.ts). */
  short?: ShortPathHandOff;
  /** Why the plan this turn writes is not handed off at once, though the short path was asked for from an issue. */
  notShort?: string;
  /** The first author starts the run, so they are who may cancel it. */
  createdBy: string | null;
}

const hhmm = (d: Date) => d.toISOString().slice(11, 16);
const nameOf = (m: { authorName: string | null }) => m.authorName ?? "Someone";

/**
 * The next turn to run from the queue, or null when nothing waits.
 *
 * Ordinary messages that wait together are answered together: the model of the
 * first one is used, and the turn writes a plan if any of them asked for one.
 * A message with its own prompt (a plan revision) never shares a turn.
 */
export function nextTurn(queue: readonly QueuedTurnMessage[]): Turn | null {
  const first = queue[0];
  if (!first) return null;
  const base = { providerId: first.providerId, model: first.model, createdBy: first.authorId };
  if (first.prompt || first.address) {
    const own: Turn = { ...base, messageIds: [first.id], mode: first.mode, question: first.prompt ?? "" };
    if (first.address) own.address = first.address;
    if (first.planId) own.planId = first.planId;
    if (first.threadIds) own.threadIds = first.threadIds;
    if (first.answers) own.answers = first.answers;
    if (first.approvedToolCalls?.length) own.approvedToolCalls = first.approvedToolCalls;
    if (first.short && first.prompt && first.mode === "plan") own.short = first.short;
    else if (first.notShort && first.prompt && first.mode === "plan") own.notShort = first.notShort;
    return own;
  }

  const stop = queue.findIndex((m) => m.prompt || m.address);
  const batch = stop < 0 ? queue : queue.slice(0, stop);
  const mode: TurnMode = batch.some((m) => m.mode === "plan") ? "plan" : "research";
  const question =
    batch.length === 1
      ? first.content
      : [
          `${batch.length} messages were sent while you were working. Answer them together, in the order they were sent. If they contradict each other, say so and ask which to follow.`,
          ...batch.map((m) => `${nameOf(m)} (${hhmm(m.createdAt)} UTC):\n${m.content}`),
        ].join("\n\n");
  return { ...base, messageIds: batch.map((m) => m.id), mode, question };
}

export interface TranscriptMessage {
  role: "user" | "assistant";
  kind: "text" | "plan" | "question" | "event";
  content: string;
  authorName: string | null;
}

/** The conversation so far, as the agent reads it. Each person's messages carry their name; timeline notes ("Review requested") are left out. */
export function transcript(history: readonly TranscriptMessage[], limit = 20): string {
  return history
    .filter((m) => m.kind !== "event")
    .slice(-limit)
    .map((m) => {
      const who = m.role === "assistant" ? "Assistant" : m.authorName ? `User (${m.authorName})` : "User";
      return `${who}: ${m.kind === "plan" ? `(created plan "${m.content}")` : m.content}`;
    })
    .join("\n\n");
}

/**
 * Blueprints that are a turn in the conversation. Implementation and review runs work in the background
 * and don't hold the turn. Addressing review feedback does (feedback.ts): a second request waits for the first.
 */
export const TURN_BLUEPRINTS = ["research", "plan", "address-feedback"] as const;

/** The blueprint a turn runs. */
export const turnBlueprint = (mode: TurnMode): (typeof TURN_BLUEPRINTS)[number] => (mode === "address" ? "address-feedback" : mode);
