import { redactSecrets } from "@gustwork/core";

export type StartMode = "plan" | "implement";

/** The reaction that starts a session, and the one that hands off straight to implementation. */
export const START_REACTION = "gustwork";
export const SHIP_REACTION = "gustwork-ship";
export const isShipReaction = (r: string | undefined) => r === SHIP_REACTION;

export interface ParsedRequest {
  /** The request with Gustwork's mention and the inline options removed. */
  prompt: string;
  /** `workspace=<name>`: overrides the channel's workspace. */
  workspace?: string;
  /** `implement`: hand off straight to implementation instead of planning first. */
  implement: boolean;
}

/**
 * Reads `@Gustwork <request>` with its inline options:
 * `@Gustwork workspace=platform implement fix the flaky refund test`.
 * Options count only before the request text starts, so "please implement X" stays a request.
 */
export function parseRequest(text: string, botUserId?: string): ParsedRequest {
  let rest = text;
  if (botUserId) rest = rest.split(`<@${botUserId}>`).join(" ");
  rest = rest.replace(/^\s*<@[A-Z0-9]+>\s*/, " ").trim();
  let workspace: string | undefined;
  let implement = false;
  for (;;) {
    const m = /^(workspace=("[^"]+"|\S+)|implement)(\s+|$)/i.exec(rest);
    if (!m) break;
    if (m[1]!.toLowerCase() === "implement") implement = true;
    else workspace = m[2]!.replace(/^"|"$/g, "");
    rest = rest.slice(m[0].length);
  }
  return { prompt: rest.trim(), workspace, implement };
}

/** Which mode a start uses: the reaction or inline option wins, otherwise the channel's default. */
export function startMode(opts: { implement?: boolean; reaction?: string; channelDefault?: StartMode }): StartMode {
  if (opts.implement || isShipReaction(opts.reaction)) return "implement";
  return opts.channelDefault ?? "plan";
}

export interface ThreadMessage {
  user?: string;
  bot_id?: string;
  text?: string;
  ts: string;
}

/** Card numbers (13-19 digits, optionally spaced or dashed) that pass the Luhn check. */
const CARD = /\b(?:\d[ -]?){12,18}\d\b/g;
const EMAIL = /\b[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}\b/g;

function luhn(digits: string): boolean {
  let sum = 0;
  for (let i = 0; i < digits.length; i++) {
    let d = Number(digits[digits.length - 1 - i]);
    if (i % 2 === 1) d = d * 2 > 9 ? d * 2 - 9 : d * 2;
    sum += d;
  }
  return sum % 10 === 0;
}

/** Removes secrets and customer data (card numbers, email addresses) from Slack text. */
export function redactThreadText(text: string): { text: string; redacted: boolean } {
  let out = redactSecrets(text);
  out = out.replace(CARD, (m) => (luhn(m.replace(/\D/g, "")) ? "[REDACTED CARD]" : m));
  // Slack wraps addresses as <mailto:a@b.c|a@b.c>; drop the wrapper with the address.
  out = out.replace(/<mailto:[^>]+>/g, "[REDACTED EMAIL]").replace(EMAIL, "[REDACTED EMAIL]");
  return { text: out, redacted: out !== text };
}

/**
 * Turns a Slack thread into context for the agent: one line per message, oldest first,
 * Gustwork's own messages left out, secrets and customer data redacted.
 */
export function threadContext(messages: readonly ThreadMessage[], opts: { botUserId?: string; botId?: string; maxChars?: number } = {}): { text: string; redacted: boolean } {
  const lines: string[] = [];
  let redacted = false;
  for (const m of messages) {
    if (!m.text?.trim()) continue;
    if ((opts.botId && m.bot_id === opts.botId) || (opts.botUserId && m.user === opts.botUserId)) continue;
    const r = redactThreadText(m.text.replace(/<@([A-Z0-9]+)>/g, "@$1"));
    redacted ||= r.redacted;
    lines.push(`${m.user ? `@${m.user}` : "bot"}: ${r.text}`);
  }
  const max = opts.maxChars ?? 12_000;
  let text = lines.join("\n");
  // Keep the newest messages when a long thread doesn't fit.
  if (text.length > max) text = `(earlier messages left out)\n${text.slice(text.length - max)}`;
  return { text, redacted };
}

/** A session title from the request: the first line, at most 80 characters. */
export function titleFrom(prompt: string): string {
  const line = prompt.split("\n").find((l) => l.trim())?.trim() ?? "Request from Slack";
  return line.length > 80 ? `${line.slice(0, 79)}…` : line;
}
