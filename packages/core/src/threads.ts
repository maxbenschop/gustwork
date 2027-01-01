/**
 * Comment threads on plans: re-anchoring threads onto a new plan version, @mentions,
 * and the review notes sent to the planning agent. Pure functions with no Node
 * imports, so the web client can use them too (`@gustwork/core/threads`).
 */

/**
 * The text a passage is matched on: rendered words without whitespace or markdown
 * punctuation. Quotes come from the rendered plan (a DOM selection) and plans are
 * markdown, so both sides go through this before comparing.
 */
export function matchKey(text: string): string {
  return text
    // The line under a table's header ("| --- | :-: |") draws nothing, so a quote that spans it doesn't have it.
    .replace(/^(?=.*\|)(?=.*--)[ \t|:-]+$/gm, "")
    .replace(/^[ \t]*(?:[-*+]|\d+[.)])[ \t]+/gm, "")
    .replace(/\]\([^)]*\)/g, "]")
    .replace(/[\s*_`#>~|[\]\\]/g, "")
    .toLowerCase();
}

/** One line of markdown as readable text, for a re-anchored quote. */
export function plainLine(line: string): string {
  return line
    .replace(/^[ \t]*#{1,6}[ \t]+/, "")
    .replace(/^[ \t]*(?:[-*+]|\d+[.)])[ \t]+/, "")
    .replace(/\[([^\]]*)\]\([^)]*\)/g, "$1")
    .replace(/[*`]/g, "")
    .trim();
}

interface Section {
  title: string;
  lines: string[];
}

/** Splits a plan into "## " sections; the text before the first one has the title "". */
export function planSections(md: string): Section[] {
  const out: Section[] = [{ title: "", lines: [] }];
  for (const line of md.split("\n")) {
    const m = /^##\s+(.+)$/.exec(line);
    if (m) out.push({ title: plainLine(m[1]!).toLowerCase(), lines: [line] });
    else out.at(-1)!.lines.push(line);
  }
  return out;
}

const count = (hay: string, needle: string) => {
  let n = 0;
  for (let i = hay.indexOf(needle); i >= 0; i = hay.indexOf(needle, i + 1)) n++;
  return n;
};

const words = (text: string) => new Set(text.toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? []);

/**
 * - `anchored`: the passage is still there, in the same section. Nothing to tell anyone.
 * - `moved`: found elsewhere, found more than once, or only a close match in the same section.
 * - `outdated`: gone. The thread stays on the version it was written on.
 */
export type AnchorStatus = "anchored" | "moved" | "outdated";

export interface Reanchor {
  status: AnchorStatus;
  /** The passage to highlight in the new version; the old quote when outdated. */
  quote: string;
  /** For "moved": why, in a few words the author sees. */
  note?: string;
}

/** How many of the quote's words a line must contain to count as the same passage, rewritten. */
const CLOSE_MATCH = 0.6;

/**
 * Finds where a quoted passage of `before` lives in `after`: exact match in the same section moves
 * silently, a match elsewhere or a close match in the same section is "Moved",
 * and no match is "Outdated".
 */
export function reanchor(before: string, after: string, quote: string): Reanchor {
  const key = matchKey(quote);
  if (!key) return { status: "outdated", quote };
  const home = planSections(before).find((s) => matchKey(s.lines.join("\n")).includes(key))?.title;
  // A selection across a "## " heading belongs to no single section: match the whole document.
  if (home === undefined) {
    const n = count(matchKey(after), key);
    if (n === 1) return { status: "anchored", quote };
    if (n > 1) return { status: "moved", quote, note: "The passage appears in more than one place." };
    return { status: "outdated", quote };
  }
  const next = planSections(after);
  const hits = next.map((s) => ({ title: s.title, n: count(matchKey(s.lines.join("\n")), key) }));
  const total = hits.reduce((a, h) => a + h.n, 0);
  const inHome = hits.find((h) => h.title === home)?.n ?? 0;

  if (inHome === 1) return { status: "anchored", quote };
  if (inHome > 1) return { status: "moved", quote, note: "The passage appears more than once in this section." };
  if (total === 1) return { status: "moved", quote, note: "The passage moved to another section." };
  if (total > 1) return { status: "moved", quote, note: "The passage appears in more than one place." };

  // A rewritten passage: the line in the same section that keeps most of the quote's words.
  const section = next.find((s) => s.title === home);
  if (!section) return { status: "outdated", quote };
  const want = words(quote);
  if (want.size === 0) return { status: "outdated", quote };
  let best: { line: string; score: number } | null = null;
  for (const line of section.lines) {
    const text = plainLine(line);
    if (!text) continue;
    const have = words(text);
    let shared = 0;
    for (const w of want) if (have.has(w)) shared++;
    const score = shared / want.size;
    if (score >= CLOSE_MATCH && (!best || score > best.score)) best = { line: text, score };
  }
  return best ? { status: "moved", quote: best.line, note: "The passage was rewritten." } : { status: "outdated", quote };
}

// ── Mentions ────────────────────────────────────────────────────────────────

export interface Person {
  id: string;
  name: string;
}

const escape = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/** Splits a comment into plain text and "@Name" mentions of known people, longest names first. */
export function mentionParts(body: string, people: readonly Person[]): { text: string; person?: Person }[] {
  const sorted = [...people].filter((p) => p.name.trim()).sort((a, b) => b.name.length - a.name.length);
  if (!sorted.length) return [{ text: body }];
  const re = new RegExp(`@(${sorted.map((p) => escape(p.name)).join("|")})(?![\\p{L}\\p{N}])`, "giu");
  const out: { text: string; person?: Person }[] = [];
  let last = 0;
  for (const m of body.matchAll(re)) {
    const person = sorted.find((p) => p.name.toLowerCase() === m[1]!.toLowerCase())!;
    if (m.index > last) out.push({ text: body.slice(last, m.index) });
    out.push({ text: m[0], person });
    last = m.index + m[0].length;
  }
  if (last < body.length) out.push({ text: body.slice(last) });
  return out;
}

/** The people a comment mentions, once each. */
export function mentionedPeople(body: string, people: readonly Person[]): Person[] {
  const seen = new Map<string, Person>();
  for (const part of mentionParts(body, people)) if (part.person) seen.set(part.person.id, part.person);
  return [...seen.values()];
}

/**
 * Who a new comment notifies: everyone it mentions, and on a reply the thread's author.
 * Never the writer, and never anyone outside `canSee` (the people who may open the
 * workspace), because a notification shows the plan's title and an excerpt.
 */
export function notificationRecipients(input: {
  writer: string;
  mentioned: readonly string[];
  /** Set for a reply: the thread's author, who hears about replies. */
  threadAuthor?: string | null;
  canSee: ReadonlySet<string>;
}): { userId: string; reason: "mentioned" | "replied" }[] {
  const out = new Map<string, "mentioned" | "replied">();
  for (const id of input.mentioned) if (id !== input.writer && input.canSee.has(id)) out.set(id, "mentioned");
  const author = input.threadAuthor;
  if (author && author !== input.writer && input.canSee.has(author) && !out.has(author)) out.set(author, "replied");
  return [...out].map(([userId, reason]) => ({ userId, reason }));
}

/** The "@query" being typed just before the caret, or null. */
export function mentionQuery(text: string, caret: number): { start: number; query: string } | null {
  const m = /(^|\s)@([\p{L}\p{N}][\p{L}\p{N} .'-]{0,40})?$/u.exec(text.slice(0, caret));
  if (!m) return null;
  const query = m[2] ?? "";
  // Two spaces in a row or a trailing space after a finished word ends the mention.
  if (/\s{2}/.test(query)) return null;
  return { start: caret - query.length - 1, query };
}

// ── Revision prompt ─────────────────────────────────────────────────────────

export interface ThreadForRevision {
  kind: "comment" | "strike";
  quote: string;
  comments: { author: string; body: string }[];
}

/** Every open thread, with its replies, as review notes for the planning agent. */
export function revisionNotes(threads: readonly ThreadForRevision[]): string {
  if (!threads.length) return "- (no comments; tighten and improve the plan)";
  return threads
    .map((t) => {
      const head = t.kind === "strike" ? `- Remove or rewrite: "${t.quote}"` : `- On "${t.quote}":`;
      const said = t.comments.filter((c) => c.body.trim()).map((c) => `  - ${c.author}: ${c.body.trim().replace(/\n+/g, " ")}`);
      return [head, ...said].join("\n");
    })
    .join("\n");
}
