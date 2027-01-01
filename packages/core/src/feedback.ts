import type { ReviewThread } from "./ports";

/*
 * Addressing review feedback on a pull request an agent opened (#180). A reviewer comments or
 * requests changes; `/gustwork fix` on the pull request, or "Address feedback" on its step in
 * Gustwork, starts one `address-feedback` run. The run reads the open review threads, changes
 * the code, pushes new commits on top of the branch and answers each thread.
 *
 * Pure rules only: the forge adapters read and answer threads (`Forge.reviewThreads`), the
 * engine's `address` step does the work, and apps/web/lib/feedback.ts decides whether a run starts.
 */

/** The blueprint that addresses review feedback. Its runs are a turn of the pull request's session. */
export const ADDRESS_BLUEPRINT = "address-feedback";

/**
 * How many times feedback on one pull request is addressed before a person has to take over,
 * as `ci_loop`'s `maxRounds` (docs/decisions.md #4). Runs that failed, were cancelled or stopped to
 * ask a question don't count; a run that ended needing a person for another reason does.
 */
export const ADDRESS_ROUNDS = 2;

const LIMIT_REASON = "Review feedback on this pull request was addressed ";

/** Why a pull request past `ADDRESS_ROUNDS` needs a person: the step's "Needs you" reason. */
export function addressLimitReason(rounds: number = ADDRESS_ROUNDS): string {
  return `${LIMIT_REASON}${rounds === 1 ? "once" : `${rounds} times`} already, the limit for one pull request. Fix what is left by hand, or take over the sandbox of the last run.`;
}

/** Whether a step's detail is `addressLimitReason`'s, for any limit. */
export function isAddressLimitReason(detail: string | null | undefined): boolean {
  return !!detail?.startsWith(LIMIT_REASON);
}

/** The detail a stack step shows while an `address-feedback` run works on it. */
export const ADDRESSING_DETAIL = "Addressing review feedback";

/** `/gustwork fix`, `/gustwork fix keep the old name as an alias`, … on the first line of a comment on a pull request. */
export function parseFixCommand(text: string): { instructions: string } | null {
  const m = /^\s*\/gustwork[ \t]+fix\b(?!-)[ \t]*([^\n]*)(?:\n([\s\S]*))?$/i.exec(text);
  if (!m) return null;
  return { instructions: [m[1], m[2]].map((s) => s?.trim() ?? "").filter(Boolean).join("\n") };
}

/** A `/gustwork fix` comment on a pull request, as a code host's webhook reports it. */
export interface FixTrigger {
  /** "owner/name" (on GitLab, the project's full path). */
  repo: string;
  /** The pull request's number. */
  pr: number;
  /** Who commented, as the host names them. */
  sender: string;
  /** Text after the command, if any. Untrusted: it reaches the agent fenced, like any input. */
  instructions: string;
  /** The comment itself, to answer it. Left out when the delivery doesn't say where it is. */
  comment?: FixComment;
}

/** Where a `/gustwork fix` comment is on its code host, so Gustwork can answer it (gustwork#321). */
export interface FixComment {
  /** The host's id for the comment: what `Forge.acknowledgeComment` takes. */
  id: string;
  /** The thread it is in, as `Forge.replyToReviewThread` takes it. */
  thread: string;
}

/** The comment saved on an `address-feedback` run (`inputs.fixComment`), or null when a comment didn't start it. */
export function fixCommentOf(inputs: Record<string, unknown>): FixComment | null {
  const c = inputs.fixComment as Partial<FixComment> | null | undefined;
  return c && typeof c === "object" && typeof c.id === "string" && typeof c.thread === "string" ? { id: c.id, thread: c.thread } : null;
}

/**
 * Hidden in what Gustwork says about a `/gustwork fix` comment: picked up, refused, done. The
 * comment can be a reply in a reviewer's thread, and such a note must not count as the answer to
 * that thread (`pendingThreads`), or the run would skip what it was asked to address.
 */
export const FIX_STATUS_MARKER = "<!-- gustwork:fix-status -->";

/** A note about a `/gustwork fix` comment, as it is posted. */
export const fixStatus = (text: string): string => `${text}\n\n${FIX_STATUS_MARKER}`;

const inGustwork = (url?: string) => (url ? `[in Gustwork](${url})` : "in Gustwork");

/** What a `/gustwork fix` comment is answered with before its run ends. Only Gustwork's own words and links. */
export const FIX_REPLIES = {
  started: (url?: string) => fixStatus(`Picked up. Follow the agent ${inGustwork(url)}; the result will be posted here.`),
  waiting: (url?: string) => fixStatus(`Queued: the agent is finishing something else in this session first. Follow it ${inGustwork(url)}; the result will be posted here.`),
  mayNotPush: () => fixStatus("Not started: `/gustwork fix` needs push access to this repository, and Gustwork could not confirm that you have it."),
  /** The host never says who may push, so the comment can't work for anyone: name the way that does. */
  cantAsk: (host: string) => fixStatus(`Not started: ${host} doesn't tell Gustwork who may push to this repository, so \`/gustwork fix\` can't be used here. Choose “Address feedback” next to this pull request in Gustwork instead.`),
  notStarted: (why: string, url?: string) => fixStatus(`Not started: ${why}${url ? ` ([session](${url}))` : ""}`),
} as const;

/**
 * The threads a run still has to address: not resolved, not a `/gustwork` command, and not
 * answered already. A thread whose last comment is Gustwork's own was answered in an earlier
 * round; it counts again once a person replies to that. Gustwork's notes about a `/gustwork fix`
 * comment in the thread (`FIX_STATUS_MARKER`) are no answer, and are left out of what is returned.
 */
export function pendingThreads(threads: readonly ReviewThread[]): ReviewThread[] {
  return threads
    .map((t) => ({ ...t, replies: t.replies.filter((r) => !(r.own && r.body.includes(FIX_STATUS_MARKER))) }))
    .filter((t) => !t.resolved && !/^\s*\/gustwork\b/i.test(t.body) && !t.replies.at(-1)?.own);
}

/** Limits on what a run reads, so one pull request can't fill the prompt. */
export const FEEDBACK_LIMITS = { threads: 40, comment: 4000, reply: 2000, summary: 300 } as const;

const clip = (s: string, n: number) => (s.length > n ? `${s.slice(0, n)}\n[cut short]` : s);

/**
 * The threads as the agent reads them, numbered from 1: the number is what it answers with
 * (`parseReplies`). The caller fences the result as untrusted.
 */
export function renderThreads(threads: readonly ReviewThread[]): string {
  return threads
    .map((t, i) => {
      const where = t.path ? `${t.path}${t.line ? `:${t.line}` : ""}` : "the pull request as a whole";
      const replies = t.replies.map((r) => `  ${r.own ? "Gustwork" : r.author} replied: ${clip(r.body, FEEDBACK_LIMITS.comment)}`);
      return [`Thread ${i + 1}, on ${where}, by ${t.author}:`, clip(t.body, FEEDBACK_LIMITS.comment), ...replies].join("\n");
    })
    .join("\n\n");
}

/**
 * Where the agent writes its answers: a JSON list of `{ "thread": <number>, "reply": "<text>" }`, and one `{ "summary": "<text>" }`.
 * In a fix round (`renderBlockingFindings`) it answers findings instead: `{ "finding": <number>, "reply": "<text>" }`.
 */
export const REPLIES_FILE = ".gustwork/replies.json";

/**
 * The agent's answers by thread or finding number (1-based, as it was shown them). Anything
 * that isn't shaped as asked is left out: a thread without an answer gets a default one.
 */
export function parseReplies(text: string, count: number): Map<number, string> {
  const out = new Map<number, string>();
  let data: unknown;
  try {
    data = JSON.parse(text);
  } catch {
    return out;
  }
  if (!Array.isArray(data)) return out;
  for (const item of data) {
    if (!item || typeof item !== "object") continue;
    const { thread, finding, reply } = item as { thread?: unknown; finding?: unknown; reply?: unknown };
    const number = thread ?? finding;
    const n = typeof number === "string" ? Number(number) : number;
    if (typeof n !== "number" || !Number.isInteger(n) || n < 1 || n > count) continue;
    if (typeof reply !== "string" || !reply.trim()) continue;
    out.set(n, reply.trim().slice(0, FEEDBACK_LIMITS.reply));
  }
  return out;
}

/** The agent's one-line summary of the round, from a `{ "summary": "..." }` entry in the same file. Undefined when it left none. */
export function parseSummary(text: string): string | undefined {
  let data: unknown;
  try {
    data = JSON.parse(text);
  } catch {
    return undefined;
  }
  if (!Array.isArray(data)) return undefined;
  for (const item of data) {
    const summary = (item as { summary?: unknown } | null)?.summary;
    if (typeof summary === "string" && summary.trim()) return summary.replace(/\s+/g, " ").trim().slice(0, FEEDBACK_LIMITS.summary);
  }
  return undefined;
}

/** What a thread is answered with when the agent left no answer for it. */
export function defaultReply(pushed: string | null): string {
  return pushed ? `Addressed in ${pushed.slice(0, 7)}.` : "Gustwork looked at this and made no change for it.";
}

/**
 * A reply as it is posted: one that starts with `/gustwork` would read as a command to the code
 * host's webhook wherever Gustwork posts as an ordinary user who may push (a personal token on
 * GitLab), and start another round with the agent's own text as instructions. The command is
 * quoted as code instead, which `parseFixCommand` does not match.
 */
export function plainReply(body: string): string {
  return body.replace(/^(\s*)(\/gustwork\b)/i, "$1`$2`");
}
