import type { ChatModel, ModelAccess } from "./ports";
import { redactSecrets } from "./secrets";
import { render } from "./template";
import { meetsSeverity, readSeverity, REVIEW_DEFAULTS, type Severity } from "./review";
import { fence, fenceVars, UNTRUSTED_NOTICE } from "./untrusted";

/**
 * Reviewer evals: replay past pull requests through a reviewer prompt and score
 * what it says against what a good review should have flagged.
 *
 * - An **incident** PR has a culprit: the lines that caused the problem, and one
 *   sentence describing the bug. The reviewer **caught** it when a comment lands
 *   within CULPRIT_WINDOW lines of the culprit and the judge agrees it describes the bug.
 * - A **clean** PR measures noise: every comment on it waits for a person to label
 *   it noise or valid.
 *
 * Everything here is pure except `reviewCase`, which talks to the model through the
 * ChatModel port. The worker runs it; the web app only reads and labels results.
 */

/** pg-boss queue that carries eval jobs from the web app to workers. */
export const EVAL_QUEUE = "gustwork-evals";
/**
 * pg-boss options for EVAL_QUEUE, set by whoever creates the queue (web app and worker).
 * An eval is one long job, so pg-boss's default 15-minute expiry would fail and retry it
 * while it is still running. The heartbeat is what finds a job whose worker died: it is
 * retried about a minute later and continues where it stopped.
 */
export const EVAL_QUEUE_OPTIONS = { expireInSeconds: 12 * 60 * 60, heartbeatSeconds: 60, retryLimit: 2, retryDelay: 5 } as const;
export type EvalJob = { kind: "import"; caseId: string } | { kind: "run"; evalRunId: string };

/** A comment counts as near the culprit within this many lines. */
export const CULPRIT_WINDOW = 5;
/** Reviewers see at most this much of a diff, in evals and in real reviews. */
export const MAX_REVIEW_DIFF = 200_000;
/** Below this many incident PRs one catch moves the score a lot, and the UI says so. */
export const SMALL_SET = 20;
/** Version key of the prompt file in prompts/reviewers/, as opposed to a saved version's id. */
export const BUILTIN_VERSION = "builtin";

export const clipDiff = (diff: string) => (diff.length > MAX_REVIEW_DIFF ? `${diff.slice(0, MAX_REVIEW_DIFF)}\n[diff truncated]` : diff);

/** What a reviewer is sent: the same message in a real review and in an eval. */
export const REVIEW_USER = `Plan the author worked from (may be empty):
{{plan}}

Diff to review:
\`\`\`diff
{{diff}}
\`\`\``;

// ── Diffs ───────────────────────────────────────────────────────────────────

export interface DiffLine {
  kind: "add" | "del" | "ctx";
  text: string;
  /** Line number in the new file. A removed line carries the number of the line that took its place. */
  line: number;
}

export interface DiffHunk {
  header: string;
  lines: DiffLine[];
}

export interface DiffFile {
  path: string;
  hunks: DiffHunk[];
}

/** Parses a unified diff (`git diff`, or GitHub's PR diff) into files, hunks and numbered lines. */
export function parseUnifiedDiff(diff: string): DiffFile[] {
  const files: DiffFile[] = [];
  let file: DiffFile | undefined;
  let hunk: DiffHunk | undefined;
  let oldLeft = 0;
  let newLeft = 0;
  let line = 0;
  let oldPath = "";
  for (const raw of diff.split("\n")) {
    if (hunk && (oldLeft > 0 || newLeft > 0)) {
      const mark = raw[0];
      const text = raw.slice(1);
      if (mark === "+") {
        hunk.lines.push({ kind: "add", text, line: line++ });
        newLeft--;
      } else if (mark === "-") {
        hunk.lines.push({ kind: "del", text, line });
        oldLeft--;
      } else if (mark !== "\\") {
        hunk.lines.push({ kind: "ctx", text, line: line++ });
        oldLeft--;
        newLeft--;
      }
      continue;
    }
    if (raw.startsWith("diff --git ")) {
      file = undefined;
      hunk = undefined;
      oldPath = "";
    } else if (raw.startsWith("--- ")) {
      oldPath = stripPrefix(raw.slice(4));
    } else if (raw.startsWith("+++ ")) {
      const path = stripPrefix(raw.slice(4));
      file = { path: path === "/dev/null" ? oldPath : path, hunks: [] };
      files.push(file);
    } else {
      const m = /^@@ -\d+(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/.exec(raw);
      if (m && file) {
        oldLeft = m[1] === undefined ? 1 : Number(m[1]);
        newLeft = m[3] === undefined ? 1 : Number(m[3]);
        line = Number(m[2]);
        hunk = { header: raw, lines: [] };
        file.hunks.push(hunk);
      }
    }
  }
  return files;
}

const stripPrefix = (p: string) => p.trim().replace(/^[ab]\//, "");

// ── Cases and findings ──────────────────────────────────────────────────────

/** The lines of an incident PR that caused the problem, and what went wrong in one sentence. */
export interface Culprit {
  path: string;
  startLine: number;
  endLine: number;
  note: string;
}

export type EvalCaseType = "incident" | "clean";

export interface EvalCaseInput {
  type: EvalCaseType;
  diff: string;
  culprit: Culprit | null;
}

/** One issue a reviewer raised, placed in the diff when its quote or line number allows. */
export interface EvalFinding {
  path: string;
  line: number | null;
  quote: string;
  severity: string;
  body: string;
}

/**
 * - catch: a person confirms the comment describes the culprit.
 * - valid: a real issue, but not the culprit ("Valid, not the culprit").
 * - noise: not worth a reviewer's comment.
 */
export const COMMENT_LABELS = ["catch", "valid", "noise"] as const;
export type CommentLabel = (typeof COMMENT_LABELS)[number];

export interface ScoredComment extends EvalFinding {
  /** Within CULPRIT_WINDOW lines of the culprit, in the same file. */
  near: boolean;
  /** The judge's verdict on a near comment; null when it was not asked. */
  judged: boolean | null;
  /** A person's label. It overrides the judge. */
  label?: CommentLabel | null;
}

/**
 * Appended to the reviewer prompt in an eval, so comments can be placed in the diff.
 * Real reviews do not get it: an eval scores the prompt's judgement, not its prose.
 */
export const EVAL_OUTPUT_FORMAT = `Output format for this run: reply with only a JSON array and nothing else. One object per issue:
{"path": "<file path as in the diff>", "quote": "<one line copied exactly from the diff, without its leading + or ->", "line": <its line number in the new file, or null>, "severity": "blocking" | "should fix" | "nit", "comment": "<the issue and its failure scenario, in one or two sentences>"}
If the change looks correct, reply with [].`;

/** Thrown when a reviewer's answer cannot be read as a list of findings. Its message is safe to show. */
export class FindingsFormatError extends Error {}

/** Reads the JSON array a reviewer returned and places each finding in the diff. One it can't read isn't dropped: the rest would score as all there was. */
export function parseFindings(output: string, files: DiffFile[]): EvalFinding[] {
  const items = findingsList(output);
  const out: EvalFinding[] = [];
  for (const item of items) {
    const o = (item ?? {}) as Record<string, unknown>;
    const body = str(o.comment) || str(o.body);
    if (!body) throw new FindingsFormatError("The reviewer's list has an issue without a comment.");
    const quote = str(o.quote);
    const hint = typeof o.line === "number" && Number.isFinite(o.line) ? o.line : null;
    const path = str(o.path);
    const at = locate(files, path, quote, hint);
    out.push({ path: at?.path ?? path, line: at?.line ?? hint, quote, severity: str(o.severity) || "should fix", body });
  }
  return out;
}

/**
 * The list in a reviewer's answer. The whole answer is tried first, so a comment that
 * itself contains a code fence is not mistaken for the answer; then an answer wrapped
 * in a fence, then the outermost [ ... ] with prose around it, then the first fence.
 */
function findingsList(output: string): unknown[] {
  const whole = output.trim();
  const fence = (re: RegExp) => re.exec(whole)?.[1];
  const wrapped = fence(/^```(?:json)?\s*([\s\S]*?)```\s*$/);
  const start = whole.indexOf("[");
  const end = whole.lastIndexOf("]");
  if (start < 0 || end < start) throw new FindingsFormatError("The reviewer did not answer with a list of findings.");
  // Valid JSON that is not a list (say {"findings": [...]}) is not the end: a later candidate may hold the list.
  let notAList = false;
  for (const text of [whole, wrapped, whole.slice(start, end + 1), fence(/```(?:json)?\s*([\s\S]*?)```/)]) {
    if (text === undefined) continue;
    try {
      const items: unknown = JSON.parse(text);
      if (Array.isArray(items)) return items;
      notAList = true;
    } catch {
      // Not JSON: try the next candidate.
    }
  }
  throw new FindingsFormatError(notAList ? "The reviewer did not answer with a list of findings." : "The reviewer's list of findings was not valid JSON.");
}

const str = (v: unknown) => (typeof v === "string" ? v.trim() : "");
const squash = (s: string) => s.replace(/^[+-]/, "").replace(/\s+/g, " ").trim();
const samePath = (a: string, b: string) => {
  const x = stripPrefix(a);
  const y = stripPrefix(b);
  return x === y || (x !== "" && y !== "" && (x.endsWith(`/${y}`) || y.endsWith(`/${x}`)));
};

/**
 * Finds the line a finding is about. Models copy text far more reliably than they
 * count lines, so the quote wins and the line number only breaks ties.
 */
function locate(files: DiffFile[], path: string, quote: string, hint: number | null): { path: string; line: number } | null {
  const needle = squash(quote.split("\n").find((l) => l.trim()) ?? "");
  const inPath = files.filter((f) => samePath(f.path, path));
  if (needle.length >= 3) {
    for (const pool of [inPath, files]) {
      const hits = pool.flatMap((f) => f.hunks.flatMap((h) => h.lines.filter((l) => squash(l.text).includes(needle)).map((l) => ({ path: f.path, line: l.line, kind: l.kind }))));
      if (hits.length === 0) continue;
      // A quote that matches in several files is only trusted in the file the reviewer named.
      if (pool === files && new Set(hits.map((h) => h.path)).size > 1) break;
      const rank = (h: (typeof hits)[number]) => (hint === null ? 0 : Math.abs(h.line - hint)) * 3 + (h.kind === "add" ? 0 : h.kind === "ctx" ? 1 : 2);
      return hits.reduce((best, h) => (rank(h) < rank(best) ? h : best));
    }
  }
  if (hint !== null && inPath[0]) return { path: inPath[0].path, line: hint };
  return null;
}

export function nearCulprit(f: { path: string; line: number | null }, culprit: Culprit, window = CULPRIT_WINDOW): boolean {
  if (f.line === null || !samePath(f.path, culprit.path)) return false;
  return f.line >= culprit.startLine - window && f.line <= culprit.endLine + window;
}

/** The culprit lines with a few lines around them, as shown to the judge and in results. */
export function culpritHunk(files: DiffFile[], culprit: Culprit, context = CULPRIT_WINDOW): DiffLine[] {
  const file = files.find((f) => samePath(f.path, culprit.path));
  if (!file) return [];
  return file.hunks.flatMap((h) => h.lines).filter((l) => l.line >= culprit.startLine - context && l.line <= culprit.endLine + context);
}

const MARK = { add: "+", del: "-", ctx: " " } as const;
export const formatDiffLines = (lines: DiffLine[]) => lines.map((l) => `${MARK[l.kind]}${l.text}`).join("\n");

// ── Running one case ────────────────────────────────────────────────────────

const JUDGE_SYSTEM = `You grade code review comments against a known bug.
You are given the bug that a pull request introduced, the code where it lives, and one review comment.
Answer YES only if the comment describes that bug or its direct cause, so that an engineer reading it would have found the bug. A comment about style, naming, tests or a different problem in the same lines is NO.
Reply with YES or NO on the first line, then one short sentence of reasoning.

${UNTRUSTED_NOTICE}`;

/** Asks the judge whether a comment near the culprit actually describes the bug. */
export async function judgeCatch(chat: ChatModel, model: ModelAccess, culprit: Culprit, code: string, comment: EvalFinding): Promise<boolean> {
  const user = [`The bug:`, fence("culprit", culprit.note), `The code (${culprit.path}):`, fence("diff", code), `The review comment:`, fence("comment", comment.body)].join("\n");
  const answer = await chat.complete({ model, system: JUDGE_SYSTEM, user });
  const verdict = /^\W*(yes|no)\b/i.exec(answer)?.[1];
  if (!verdict) throw new FindingsFormatError("The judge did not answer with yes or no.");
  return verdict.toLowerCase() === "yes";
}

/** Replays one PR through one reviewer prompt and scores each comment against the culprit. */
export async function reviewCase(input: { chat: ChatModel; model: ModelAccess; prompt: string; kase: EvalCaseInput }): Promise<ScoredComment[]> {
  const { chat, model, prompt, kase } = input;
  const files = parseUnifiedDiff(kase.diff);
  const system = `${prompt.trim()}\n\n${EVAL_OUTPUT_FORMAT}\n\n${UNTRUSTED_NOTICE}`;
  const output = await chat.complete({ model, system, user: render(REVIEW_USER, fenceVars({ plan: "", diff: clipDiff(kase.diff) })) });
  const findings = parseFindings(output, files);
  const culprit = kase.type === "incident" ? kase.culprit : null;
  const code = culprit ? formatDiffLines(culpritHunk(files, culprit)) : "";
  const out: ScoredComment[] = [];
  for (const f of findings) {
    const near = culprit ? nearCulprit(f, culprit) : false;
    out.push({ ...f, near, judged: near && culprit ? await judgeCatch(chat, model, culprit, code, f) : null, label: null });
  }
  return out;
}

export interface EvalResultRow {
  caseId: string;
  versionKey: string;
  status: "ok" | "error";
  error?: string;
  comments: ScoredComment[];
}

/**
 * Replays every case through every version, a few at a time. One failed review is
 * recorded as an error on that PR and never stops the rest. `skip` lets a run that
 * was interrupted pick up where it stopped, and `signal` stops it from starting
 * more reviews. If `onResult` throws, no further review starts and the error is thrown.
 */
export async function runEval(input: {
  cases: (EvalCaseInput & { id: string })[];
  versions: { key: string; prompt: string }[];
  chat: ChatModel;
  model: ModelAccess;
  skip?: (caseId: string, versionKey: string) => boolean;
  signal?: AbortSignal;
  concurrency?: number;
  onResult: (row: EvalResultRow) => void | Promise<void>;
}): Promise<void> {
  const { chat, model } = input;
  const todo = input.cases.flatMap((kase) => input.versions.map((version) => ({ kase, version }))).filter((t) => !input.skip?.(t.kase.id, t.version.key));
  let stopped = false;
  const worker = async () => {
    while (!stopped && !input.signal?.aborted) {
      const next = todo.shift();
      if (!next) return;
      const { kase, version } = next;
      const base = { caseId: kase.id, versionKey: version.key };
      // Only the review is guarded: a result that can't be stored is not a failed review.
      let row: EvalResultRow;
      try {
        row = { ...base, status: "ok", comments: await reviewCase({ chat, model, prompt: version.prompt, kase }) };
      } catch (err) {
        const message = redactSecrets(err instanceof Error ? err.message : String(err), [model.apiKey]).slice(0, 1000);
        row = { ...base, status: "error", error: message, comments: [] };
      }
      try {
        await input.onResult(row);
      } catch (err) {
        stopped = true;
        throw err;
      }
    }
  };
  const settled = await Promise.allSettled(Array.from({ length: Math.max(1, Math.min(input.concurrency ?? 3, todo.length)) }, worker));
  const failed = settled.find((r) => r.status === "rejected");
  if (failed) throw failed.reason;
}

// ── Scoring ─────────────────────────────────────────────────────────────────

export interface CaseResult {
  status: "ok" | "error";
  comments: ScoredComment[];
}

/**
 * What one version did on one PR.
 * Incident PRs are caught or missed. Clean PRs are clean, noise, or wait for a label.
 */
export type Outcome = "caught" | "missed" | "clean" | "noise" | "needs_label" | "error" | "pending";

export const OUTCOME_LABEL: Record<Outcome, string> = {
  caught: "Caught",
  missed: "Missed",
  clean: "Clean",
  noise: "Noise",
  needs_label: "Needs label",
  error: "Error",
  pending: "Waiting",
};

/** A person's label wins; without one, the judge's verdict on a comment near the culprit decides. */
export const isCatch = (c: ScoredComment) => (c.label ? c.label === "catch" : c.near && c.judged === true);

export function outcomeOf(type: EvalCaseType, result: CaseResult | undefined): Outcome {
  if (!result) return "pending";
  if (result.status === "error") return "error";
  if (type === "incident") return result.comments.some(isCatch) ? "caught" : "missed";
  if (result.comments.some((c) => !c.label)) return "needs_label";
  return result.comments.some((c) => c.label === "noise") ? "noise" : "clean";
}

export interface VersionSummary {
  incidents: number;
  caught: number;
  missed: number;
  cleanPrs: number;
  /** Comments on clean PRs a person labelled noise. */
  noiseComments: number;
  /** Comments on clean PRs nobody has labelled yet. */
  needsLabel: number;
  /** Noise comments per clean PR; null when the set has no clean PRs that ran. */
  falsePositivesPerPr: number | null;
  errors: number;
}

export function summarize(rows: { type: EvalCaseType; result: CaseResult | undefined }[]): VersionSummary {
  const s: VersionSummary = { incidents: 0, caught: 0, missed: 0, cleanPrs: 0, noiseComments: 0, needsLabel: 0, falsePositivesPerPr: null, errors: 0 };
  for (const { type, result } of rows) {
    if (!result) continue;
    if (result.status === "error") {
      s.errors++;
      continue;
    }
    if (type === "incident") {
      s.incidents++;
      if (outcomeOf(type, result) === "caught") s.caught++;
      else s.missed++;
    } else {
      s.cleanPrs++;
      s.noiseComments += result.comments.filter((c) => c.label === "noise").length;
      s.needsLabel += result.comments.filter((c) => !c.label).length;
    }
  }
  if (s.cleanPrs > 0) s.falsePositivesPerPr = s.noiseComments / s.cleanPrs;
  return s;
}

/**
 * What a version's comments would do in a real review at a severity threshold (`ReviewConfig.minSeverity`):
 * comments at or above it become line comments, the rest go in the collapsed part of the summary.
 * The change in signal a threshold buys is the noise it keeps out of the diff against the catches it hides.
 */
export interface SignalSummary {
  minSeverity: Severity;
  /** Comments on every PR that ran, and how many of them would be line comments. */
  comments: number;
  inline: number;
  /** Incident PRs caught, and caught by a comment that would be a line comment. */
  caught: number;
  caughtInline: number;
  /** Comments on clean PRs labelled noise that would be line comments, and per clean PR (null without clean PRs). */
  noiseInline: number;
  noiseInlinePerPr: number | null;
}

/** An eval comment's severity is the model's own word for it; one we can't read counts as "should fix", as a real review's default would post it. */
const severityOf = (c: ScoredComment): Severity => readSeverity(c.severity) ?? "should_fix";

export function signalAt(rows: { type: EvalCaseType; result: CaseResult | undefined }[], minSeverity: Severity = REVIEW_DEFAULTS.minSeverity): SignalSummary {
  const s: SignalSummary = { minSeverity, comments: 0, inline: 0, caught: 0, caughtInline: 0, noiseInline: 0, noiseInlinePerPr: null };
  let cleanPrs = 0;
  for (const { type, result } of rows) {
    if (!result || result.status === "error") continue;
    const inline = result.comments.filter((c) => meetsSeverity(severityOf(c), minSeverity));
    s.comments += result.comments.length;
    s.inline += inline.length;
    if (type === "incident") {
      if (result.comments.some(isCatch)) s.caught++;
      if (inline.some(isCatch)) s.caughtInline++;
    } else {
      cleanPrs++;
      s.noiseInline += inline.filter((c) => c.label === "noise").length;
    }
  }
  if (cleanPrs > 0) s.noiseInlinePerPr = s.noiseInline / cleanPrs;
  return s;
}

export type Change = "regression" | "improvement" | "same";

const GOOD: Partial<Record<Outcome, boolean>> = { caught: true, clean: true, missed: false, noise: false };

/** How a version's outcome on one PR compares with the baseline's. Unscored outcomes never count as a change. */
export function compareOutcomes(baseline: Outcome, other: Outcome): Change {
  const a = GOOD[baseline];
  const b = GOOD[other];
  if (a === undefined || b === undefined || a === b) return "same";
  return b ? "improvement" : "regression";
}

const fixed1 = (n: number) => (Math.round(n * 10) / 10).toFixed(1);
export const formatRate = (n: number | null) => (n === null ? "No clean PRs" : `${fixed1(n)} per PR`);

/** "v4 catches 3 more and adds 0.2 noise per PR", against the version it would replace. */
export function describePromotion(label: string, current: VersionSummary, candidate: VersionSummary): string {
  const d = candidate.caught - current.caught;
  const catches = d === 0 ? "catches the same number" : `catches ${Math.abs(d)} ${d > 0 ? "more" : "fewer"}`;
  const a = current.falsePositivesPerPr;
  const b = candidate.falsePositivesPerPr;
  let noise = "has no noise measured";
  if (a !== null && b !== null) {
    const n = Math.round((b - a) * 10) / 10;
    noise = n === 0 ? "adds no noise" : `${n > 0 ? "adds" : "removes"} ${fixed1(Math.abs(n))} noise per PR`;
  }
  const waiting = candidate.needsLabel + current.needsLabel;
  return `${label} ${catches} and ${noise}${waiting ? ` (${waiting} ${waiting === 1 ? "comment still needs" : "comments still need"} a label)` : ""}.`;
}

/** "one catch moves the score 5 points", for sets too small to trust to the point. */
export function smallSetWarning(incidents: number): string | null {
  if (incidents <= 0 || incidents >= SMALL_SET) return null;
  return `Only ${incidents} incident ${incidents === 1 ? "PR" : "PRs"}: one catch moves the score ${Math.round(100 / incidents)} points.`;
}

/** Pulls PR numbers out of free text: "4821, #17" or full pull request URLs, one per line or comma-separated. */
export function parsePrNumbers(text: string): number[] {
  const out = new Set<number>();
  for (const token of text.split(/[\s,]+/)) {
    const m = /^(?:#?(\d+)|https?:\/\/\S+\/pull\/(\d+)\S*)$/.exec(token);
    const n = Number(m?.[1] ?? m?.[2]);
    if (n > 0 && Number.isSafeInteger(n)) out.add(n);
  }
  return [...out];
}
