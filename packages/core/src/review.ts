import { createHash } from "node:crypto";
import { z } from "zod";
import { IncompleteAnswer, type ReviewThread } from "./ports";
import { fence } from "./untrusted";

/**
 * Structured AI review: reviewers answer in JSON, findings become line comments
 * on the pull request, and hidden markers keep re-runs from posting the same
 * finding twice. Pure functions only; the engine does the I/O.
 */

export type Severity = "blocking" | "should_fix" | "nit";
const RANK: Record<Severity, number> = { blocking: 0, should_fix: 1, nit: 2 };
export const SEVERITY_LABEL: Record<Severity, string> = { blocking: "Blocking", should_fix: "Should fix", nit: "Nit" };
export const SEVERITIES = Object.keys(RANK) as Severity[];
export const isSeverity = (v: unknown): v is Severity => typeof v === "string" && v in RANK;
/** Whether a finding of `severity` is at or above the `min` a workspace posts line comments for. */
export const meetsSeverity = (severity: Severity, min: Severity) => RANK[severity] <= RANK[min];

/** Per-repository review settings, stored on the workspace. */
export interface ReviewConfig {
  /** Reviewer presets to run instead of the blueprint's list. Empty or missing: use the blueprint's. */
  reviewers?: string[];
  /** Post REQUEST_CHANGES when a review has a blocking finding. Off by default: reviews only comment. */
  requestChanges?: boolean;
  /** The lowest severity posted as a line comment; lower findings go in a collapsed part of the summary. Missing: `should_fix`. */
  minSeverity?: Severity;
  /** The most line comments one review posts; the rest are listed in the summary, highest severity first. Missing: 10. */
  maxComments?: number;
}

/** What a review does when the workspace sets nothing: line comments from "should fix" up, ten at most. */
export const REVIEW_DEFAULTS = { minSeverity: "should_fix", maxComments: 10 } as const satisfies ReviewConfig;
/** Hosts reject reviews with very many comments: no setting goes past this. */
export const MAX_REVIEW_COMMENTS = 40;

/** A workspace's threshold and cap with the defaults filled in, whatever the stored settings hold. */
export function reviewLimits(config?: Pick<ReviewConfig, "minSeverity" | "maxComments"> | null): { minSeverity: Severity; maxComments: number } {
  const n = config?.maxComments;
  return {
    minSeverity: isSeverity(config?.minSeverity) ? config.minSeverity : REVIEW_DEFAULTS.minSeverity,
    maxComments: typeof n === "number" && Number.isInteger(n) && n >= 0 ? Math.min(n, MAX_REVIEW_COMMENTS) : REVIEW_DEFAULTS.maxComments,
  };
}

export interface Finding {
  reviewer: string;
  file: string;
  line: number;
  /** Last line of a multi-line finding; `suggestion` then replaces line..endLine. */
  endLine?: number;
  severity: Severity;
  title: string;
  explanation: string;
  /** Replacement code for the commented lines, posted as a GitHub suggestion. */
  suggestion?: string;
}

export interface ReviewerResult {
  reviewer: string;
  summary: string;
  findings: Finding[];
  /**
   * Set when the reviewer gave no answer, or one that can't be read or not entirely: why, as a
   * sentence. What it found is then not known, which is never the same as nothing (gustwork#400).
   * What can't be read is quoted in `summary`.
   */
  unparsed?: string;
}

/** Appended to every reviewer's system prompt. */
export const REVIEW_FORMAT = `Answer with one JSON object in a \`\`\`json code block and nothing else:

{
  "summary": "One or two sentences: your overall verdict.",
  "findings": [
    {
      "file": "path/to/file.ts",
      "line": 42,
      "end_line": 44,
      "severity": "blocking",
      "title": "Short name of the problem",
      "explanation": "What goes wrong and when (input → wrong result).",
      "suggestion": "Replacement code for lines 42-44, exactly as it should read"
    }
  ]
}

- "file" is the path after "b/" in the diff. "line" is a line number in the new version of the file, on a line the diff adds or shows as context.
- "severity" is "blocking" (must be fixed before merging), "should_fix" or "nit".
- "end_line" and "suggestion" are optional. Only give a suggestion when you are sure of the exact replacement; it replaces every line from "line" to "end_line" (or just "line").
- It must be valid JSON: inside a string, write a double quote as \\" and a line break as \\n.
- No findings: return "findings": [] and say so in the summary.`;

const SEVERITY_ALIASES: Record<string, Severity> = {
  blocking: "blocking",
  blocker: "blocking",
  critical: "blocking",
  high: "blocking",
  should_fix: "should_fix",
  shouldfix: "should_fix",
  major: "should_fix",
  medium: "should_fix",
  nit: "nit",
  minor: "nit",
  low: "nit",
};

/** A severity as a model wrote it ("Should fix", "critical", "low"), or undefined when it names none we know. */
export function readSeverity(s: string): Severity | undefined {
  return SEVERITY_ALIASES[s.toLowerCase().trim().replace(/[\s-]+/g, "_").replace(/^should_?fix$/, "should_fix")];
}

const findingSchema = z.object({
  file: z.string().trim().min(1),
  line: z.coerce.number().int().positive(),
  end_line: z.coerce.number().int().positive().optional().nullable(),
  severity: z.string().transform((s, ctx) => {
    const v = readSeverity(s);
    if (!v) ctx.addIssue({ code: "custom", message: `unknown severity ${s}` });
    return v ?? "nit";
  }),
  title: z.string().trim().min(1),
  explanation: z.string().default(""),
  suggestion: z.string().optional().nullable(),
});

/** For `catch` on a reviewer's call: a model that gave no whole answer is a result too, for `parseReviewerOutput`. Any other error stays one. */
export function incompleteAnswer(err: unknown): IncompleteAnswer {
  if (err instanceof IncompleteAnswer) return err;
  throw err;
}

/** The names a reviewer's JSON may use. A repaired answer with any other name was read wrong. */
const REVIEW_KEYS = new Set(["summary", "findings", "file", "line", "end_line", "severity", "title", "explanation", "suggestion"]);

/**
 * Models quote code in their JSON and forget to escape it (`"title": "Returns "0%" for 1"`), which makes
 * the whole answer invalid. This escapes the quotes and line breaks inside strings: a quote ends its
 * string only where JSON could go on after it, with the next name or the end of the object or list.
 * Undefined when that still isn't JSON, or reads as something other than a review.
 */
function repairReviewJson(text: string): unknown {
  let out = "";
  for (let i = 0; i < text.length; i++) {
    if (text[i] !== '"') {
      out += text[i];
      continue;
    }
    const name = /^"[A-Za-z_]+"\s*:/.exec(text.slice(i, i + 64));
    if (name) {
      out += name[0];
      i += name[0].length - 1;
      continue;
    }
    out += '"';
    for (i++; i < text.length; i++) {
      const c = text[i]!;
      if (c === "\\") out += c + (text[++i] ?? "");
      else if (c === "\n") out += "\\n";
      else if (c === "\r") out += "\\r";
      else if (c === "\t") out += "\\t";
      else if (c !== '"') out += c;
      else if (/^"\s*(?:,\s*"[A-Za-z_]+"\s*:|\}\s*(?:[,\]}]|$))/.test(text.slice(i, i + 200))) break;
      else out += '\\"';
    }
    out += '"';
  }
  try {
    let known = true;
    const data: unknown = JSON.parse(out, function (this: unknown, key, value: unknown) {
      if (key && !Array.isArray(this) && !REVIEW_KEYS.has(key)) known = false;
      return value;
    });
    return known ? data : undefined;
  } catch {
    return undefined;
  }
}

/** Reads a reviewer's answer, or why there is none. An answer or a finding that can't be read is quoted, and never counts as nothing found. */
export function parseReviewerOutput(reviewer: string, raw: string | IncompleteAnswer): ReviewerResult {
  if (typeof raw !== "string") return { reviewer, summary: "", findings: [], unparsed: clean(raw.message) };
  const text = raw.trim();
  if (!text) return { reviewer, summary: "", findings: [], unparsed: "The model's answer was empty." };
  const unreadable: ReviewerResult = { reviewer, summary: clean(text), findings: [], unparsed: "Its answer isn't in the format Gustwork reads, so it is quoted as it is." };
  const fenced = /```(?:json)?\s*\n([\s\S]*?)\n```/.exec(text)?.[1];
  const candidate = fenced ?? text.slice(text.indexOf("{"), text.lastIndexOf("}") + 1);
  let data: unknown;
  try {
    data = JSON.parse(candidate);
  } catch {
    data = repairReviewJson(candidate);
  }
  const obj = data as { summary?: unknown; findings?: unknown } | null;
  if (!Array.isArray(obj?.findings)) return unreadable;
  const findings: Finding[] = [];
  const unread: unknown[] = [];
  for (const f of obj.findings) {
    const r = findingSchema.safeParse(f);
    if (!r.success) {
      unread.push(f);
      continue;
    }
    const { file, line, end_line, severity, title, explanation, suggestion } = r.data;
    findings.push({
      reviewer,
      file: clean(file.replace(/^b\//, "")),
      line,
      endLine: end_line && end_line > line ? end_line : undefined,
      severity,
      title: clean(title),
      explanation: clean(explanation.trim()),
      suggestion: suggestion == null ? undefined : clean(suggestion),
    });
  }
  const summary = typeof obj.summary === "string" ? clean(obj.summary.trim()) : "";
  if (!unread.length) return { reviewer, summary, findings };
  const quoted = clean(JSON.stringify(unread, null, 2));
  const fence = fenceFor(quoted);
  return {
    reviewer,
    summary: `${summary}\n\n${fence}json\n${quoted}\n${fence}`.trim(),
    findings,
    unparsed: unread.length === 1 ? "1 of its findings isn't in the format Gustwork reads, so it is quoted as it is." : `${unread.length} of its findings aren't in the format Gustwork reads, so they are quoted as they are.`,
  };
}

/**
 * Model text must not carry Gustwork's hidden markers: a diff could talk a reviewer
 * into printing one, which would hide a real finding from later reviews.
 */
function clean(s: string): string {
  return s.replace(/<!--\s*(gustwork):/gi, "<!-- (quoted) $1:");
}

/** For each file in a unified diff, the new-side lines a review comment may sit on, with their text. */
export function commentableLines(diff: string): Map<string, Map<number, string>> {
  const files = new Map<string, Map<number, string>>();
  let lines: Map<number, string> | undefined;
  let n = 0;
  let inHunk = false;
  // The diff's final newline would otherwise read as one more (empty) context line.
  for (const l of diff.replace(/\n$/, "").split("\n")) {
    if (l.startsWith("diff --git ")) {
      lines = undefined;
      inHunk = false;
      continue;
    }
    if (!inHunk && l.startsWith("+++ ")) {
      const path = l.slice(4).trim();
      lines = path === "/dev/null" ? undefined : new Map();
      if (lines) files.set(path.replace(/^b\//, ""), lines);
      continue;
    }
    const hunk = /^@@ -\d+(?:,\d+)? \+(\d+)(?:,\d+)? @@/.exec(l);
    if (hunk) {
      n = Number(hunk[1]);
      inHunk = true;
      continue;
    }
    if (!inHunk || !lines) continue;
    if (l.startsWith("+") || l.startsWith(" ")) lines.set(n++, l.slice(1));
    else if (l === "") lines.set(n++, "");
  }
  return files;
}

/** One line comment: every finding reviewers made on the same line, merged. */
export interface ReviewComment {
  path: string;
  line: number;
  startLine?: number;
  severity: Severity;
  findings: Finding[];
  fingerprint: string;
  body: string;
}

export interface PlannedReview {
  body: string;
  comments: ReviewComment[];
  /** True when some finding, new or already posted, is blocking. */
  blocking: boolean;
  /** Findings skipped because an earlier review already posted them. */
  alreadyPosted: number;
  /** Nothing new to say and Gustwork has reviewed this pull request before. Never true of an incomplete review: it has to say so. */
  nothingNew: boolean;
}

const MARKER = /<!-- gustwork:finding ([0-9a-f]{16}) -->/g;
/**
 * A finding below the threshold, listed in the collapsed part of a summary. It carries its severity:
 * unlike a line comment nobody sees it on the line, so it must not keep a worse finding there off the pull request.
 */
const QUIET_MARKER = /<!-- gustwork:listed ([0-9a-f]{16}) (blocking|should_fix|nit) -->/g;
export const REVIEW_MARKER = "<!-- gustwork:review -->";
/** In a review that couldn't read every reviewer: the next one that can is posted, also without findings. */
const INCOMPLETE_MARKER = "<!-- gustwork:incomplete -->";

/** How `planReview` posts: the workspace's threshold and cap, and whether the host renders `<details>`. */
export interface ReviewPlanOptions extends Pick<ReviewConfig, "minSeverity" | "maxComments"> {
  /** Put the findings below the threshold in a `<details>` block. Off for a host that shows the tags as text. */
  collapse?: boolean;
}

/** A finding listed in the summary, with the marker that keeps a later review from repeating it. */
interface Listed {
  finding: Finding;
  fingerprint: string;
  /** Listed below the threshold, in the collapsed part: marked with its severity (`QUIET_MARKER`). */
  quiet?: boolean;
}

/** A blocking finding with the fingerprint its comment on the pull request carries: what a fix round works on. */
export interface BlockingFinding extends Finding {
  fingerprint: string;
}

const hash = (s: string) => createHash("sha256").update(s).digest("hex").slice(0, 16);
const norm = (s: string) => s.toLowerCase().replace(/[^a-z0-9]+/g, " ").trim();

/** Fingerprints Gustwork already posted on this pull request, read from earlier comments and reviews. */
export function postedFingerprints(earlier: string[]): Set<string> {
  return new Set(earlier.flatMap((b) => [...b.matchAll(MARKER)].map((m) => m[1]!)));
}

/**
 * Fingerprints an earlier review only listed below the threshold, each with the highest severity
 * listed for it. Such a listing silences a later finding of the same or a lower severity, never a higher one.
 */
export function quietFingerprints(earlier: string[]): Map<string, Severity> {
  const out = new Map<string, Severity>();
  for (const m of earlier.flatMap((b) => [...b.matchAll(QUIET_MARKER)])) {
    const [fingerprint, severity] = [m[1]!, m[2] as Severity];
    const seen = out.get(fingerprint);
    if (!seen || RANK[severity] < RANK[seen]) out.set(fingerprint, severity);
  }
  return out;
}

/**
 * Turns reviewer results into one GitHub review. Findings on the same line are
 * merged across reviewers; findings an earlier run already posted (same file,
 * same code around the line) are skipped; findings outside the diff go in the summary.
 * So do findings below the workspace's severity threshold (collapsed) and the ones past its
 * cap on line comments: each is said once, and marked so a later review does not repeat it.
 * A finding listed below the threshold is marked with its severity, and only keeps back later
 * findings that are no worse: a nit in the collapsed list does not hide a blocking finding on its line.
 * `earlier` is oldest first, as every host gives it.
 */
export function planReview(results: ReviewerResult[], diff: string, earlier: string[] = [], opts: ReviewPlanOptions = {}): PlannedReview {
  const { minSeverity, maxComments } = reviewLimits(opts);
  const lines = commentableLines(diff);
  const posted = postedFingerprints(earlier);
  const quietBefore = quietFingerprints(earlier);
  /** Said before: as a line comment or in the open list, or in the collapsed list at this severity or a higher one. */
  const said = (fingerprint: string, severity: Severity) => {
    const listedAs = quietBefore.get(fingerprint);
    return posted.has(fingerprint) || (listedAs !== undefined && RANK[listedAs] <= RANK[severity]);
  };
  const reviewedBefore = earlier.some((b) => b.includes(REVIEW_MARKER)) || posted.size > 0 || quietBefore.size > 0;
  const all = results.flatMap((r) => r.findings);

  const groups = new Map<string, Finding[]>();
  const outside: Finding[] = [];
  for (const f of all) {
    const fileLines = lines.get(f.file);
    if (!fileLines?.has(f.line)) {
      outside.push(f);
      continue;
    }
    const key = `${f.file}\n${f.line}`;
    groups.set(key, [...(groups.get(key) ?? []), f]);
  }

  const comments: ReviewComment[] = [];
  let alreadyPosted = 0;
  for (const group of groups.values()) {
    const merged = dedupe(group).sort((a, b) => RANK[a.severity] - RANK[b.severity]);
    const fileLines = lines.get(merged[0]!.file)!;
    const fingerprint = lineFingerprint(merged[0]!, fileLines);
    // After a quiet listing, only what is worse than it is still new.
    const findings = merged.filter((f) => !said(fingerprint, f.severity));
    alreadyPosted += merged.length - findings.length;
    const top = findings[0];
    if (!top) continue;
    const end = top.endLine && [...range(top.line, top.endLine)].every((n) => fileLines.has(n)) ? top.endLine : undefined;
    const comment = { path: top.file, line: end ?? top.line, startLine: end ? top.line : undefined, severity: top.severity, findings, fingerprint };
    comments.push({ ...comment, body: commentBody(findings, end !== undefined || !top.endLine, fingerprint) });
  }
  comments.sort((a, b) => RANK[a.severity] - RANK[b.severity] || a.path.localeCompare(b.path) || a.line - b.line);

  const loud = comments.filter((c) => meetsSeverity(c.severity, minSeverity));
  const kept = loud.slice(0, maxComments);
  const listedOf = (cs: ReviewComment[]): Listed[] => cs.flatMap((c) => c.findings.map((finding) => ({ finding, fingerprint: c.fingerprint })));
  const overflow = listedOf(loud.slice(maxComments));
  const outsideNew: Listed[] = [];
  for (const finding of dedupe(outside)) {
    const fingerprint = outsideFingerprint(finding);
    if (said(fingerprint, finding.severity)) alreadyPosted++;
    else outsideNew.push({ finding, fingerprint });
  }
  const quiet = [...listedOf(comments.filter((c) => !meetsSeverity(c.severity, minSeverity))), ...outsideNew.filter((l) => !meetsSeverity(l.finding.severity, minSeverity))].map(
    (l): Listed => ({ ...l, quiet: true }),
  );
  const listed = [...overflow, ...outsideNew.filter((l) => meetsSeverity(l.finding.severity, minSeverity))];

  const blocking = all.some((f) => f.severity === "blocking");
  const wasIncomplete = earlier.filter((b) => b.includes(REVIEW_MARKER)).at(-1)?.includes(INCOMPLETE_MARKER) ?? false;
  const nothingNew = reviewedBefore && !wasIncomplete && !results.some((r) => r.unparsed) && kept.length === 0 && listed.length === 0 && quiet.length === 0;
  const body = summaryBody(results, listed, alreadyPosted, { inline: kept.length, capped: overflow.length > 0 ? maxComments : undefined, quiet, collapse: opts.collapse ?? true });
  return { body, comments: kept, blocking, alreadyPosted, nothingNew };
}

/** The whole review as one Markdown message, for runs that have no pull request to comment on. */
export function renderReviewMessage(results: ReviewerResult[]): string {
  const listed = results.flatMap((r) => r.findings).map((finding) => ({ finding, fingerprint: outsideFingerprint(finding) }));
  return summaryBody(results, listed, 0, { inline: 0 });
}

/** A review with no line comments: every new finding is listed in the body instead. */
export function foldComments(planned: PlannedReview): string {
  if (!planned.comments.length) return planned.body;
  // Keep each comment's marker, so a later review still knows these were posted.
  const items = planned.comments.flatMap((c) => c.findings.map((finding) => listItem({ finding, fingerprint: c.fingerprint })));
  return planned.body.replace(REVIEW_MARKER, `### Line findings\n\n${items.join("\n")}\n\n${REVIEW_MARKER}`);
}

function* range(a: number, b: number) {
  for (let n = a; n <= b; n++) yield n;
}

/** Same problem reported by several reviewers: keep one, credit all of them. */
function dedupe(findings: Finding[]): Finding[] {
  const out = new Map<string, Finding>();
  for (const f of findings) {
    const key = `${f.file}\n${f.line}\n${norm(f.title)}`;
    const seen = out.get(key);
    if (!seen) out.set(key, { ...f });
    else {
      if (!seen.reviewer.split(", ").includes(f.reviewer)) seen.reviewer += `, ${f.reviewer}`;
      if (RANK[f.severity] < RANK[seen.severity]) seen.severity = f.severity;
      // A suggestion replaces the lines it was written for: take its range with it.
      if (seen.suggestion === undefined && f.suggestion !== undefined) {
        seen.suggestion = f.suggestion;
        seen.endLine = f.endLine;
      }
    }
  }
  return [...out.values()];
}

/** A Markdown code fence longer than any backtick run inside `code`, so the code cannot close it. */
function fenceFor(code: string): string {
  const longest = Math.max(2, ...[...code.matchAll(/`+/g)].map((m) => m[0].length));
  return "`".repeat(longest + 1);
}

function commentBody(findings: Finding[], rangeMatches: boolean, fingerprint: string): string {
  let suggested = false;
  const parts = findings.map((f) => {
    const head = `**${SEVERITY_LABEL[f.severity]}** · ${f.title} _(${f.reviewer})_`;
    let text = f.explanation ? `${head}\n\n${f.explanation}` : head;
    if (f.suggestion !== undefined) {
      const fence = fenceFor(f.suggestion);
      // GitHub applies one suggestion per comment, over the comment's lines.
      const kind = !suggested && rangeMatches && f === findings[0] ? "suggestion" : "";
      if (kind) suggested = true;
      text += `\n\n${kind ? "" : "Suggested change:\n\n"}${fence}${kind}\n${f.suggestion.replace(/\n$/, "")}\n${fence}`;
    }
    return text;
  });
  return `${parts.join("\n\n---\n\n")}\n\n<!-- gustwork:finding ${fingerprint} -->`;
}

/** A finding outside the diff has no code around it to recognise it by: its file, line and title stand in. */
const outsideFingerprint = (f: Finding) => hash(`${f.file}\n${f.line}\n${norm(f.title)}`);

/** Of a finding on a line of the diff: the code around the line, not its number, so it survives edits above it. */
const lineFingerprint = (f: Finding, fileLines: ReadonlyMap<number, string>) => hash(`${f.file}\n${[f.line - 1, f.line, f.line + 1].map((n) => fileLines.get(n)?.trim() ?? "").join("\n")}`);

/** The blocking findings of a review of `diff`, each as often as reviewers reported it: how the review itself counts them. */
export function blockingFindings(results: readonly ReviewerResult[], diff: string): BlockingFinding[] {
  const lines = commentableLines(diff);
  return results
    .flatMap((r) => r.findings)
    .filter((f) => f.severity === "blocking")
    .map((f) => {
      const fileLines = lines.get(f.file);
      return { ...f, fingerprint: fileLines?.has(f.line) ? lineFingerprint(f, fileLines) : outsideFingerprint(f) };
    });
}

/** The blocking findings as the agent of a fix round reads them, numbered from 1: the number is what it answers with. The caller fences the result. */
export function renderBlockingFindings(findings: readonly BlockingFinding[]): string {
  return findings
    .map((f, i) => {
      const head = `Finding ${i + 1}, on ${f.file}:${f.line}${f.endLine ? `-${f.endLine}` : ""}, by the ${f.reviewer} reviewer:\n${f.title}`;
      return [head, f.explanation, f.suggestion === undefined ? "" : `Suggested change:\n${f.suggestion}`].filter(Boolean).join("\n");
    })
    .join("\n\n");
}

function listItem({ finding: f, fingerprint, quiet }: Listed): string {
  const explanation = f.explanation ? ` ${f.explanation.replace(/\s*\n\s*/g, " ")}` : "";
  const marker = quiet ? `<!-- gustwork:listed ${fingerprint} ${f.severity} -->` : `<!-- gustwork:finding ${fingerprint} -->`;
  return `- **${SEVERITY_LABEL[f.severity]}** \`${f.file}:${f.line}\` ${f.title}.${explanation} _(${f.reviewer})_ ${marker}`;
}

const bySeverity = (a: Listed, b: Listed) => RANK[a.finding.severity] - RANK[b.finding.severity];

function summaryBody(
  results: ReviewerResult[],
  listed: Listed[],
  alreadyPosted: number,
  o: { inline: number; capped?: number; quiet?: Listed[]; collapse?: boolean },
): string {
  const all = results.flatMap((r) => r.findings);
  const counts = SEVERITIES.map((s) => [s, all.filter((f) => f.severity === s).length] as const)
    .filter(([, n]) => n > 0)
    .map(([s, n]) => `${n} ${SEVERITY_LABEL[s].toLowerCase()}`);
  const out = ["## Gustwork review", ""];
  const incomplete = results.filter((r) => r.unparsed);
  if (incomplete.length) {
    out.push("**Review incomplete.** This is not an approval: run the review again, or look at these changes yourself.", "", ...incomplete.map((r) => `- ${r.reviewer}: ${r.unparsed}`), "");
  }
  const read = results.filter((r) => !r.unparsed || r.findings.length).map((r) => r.reviewer).join(", ");
  if (read) out.push(counts.length ? `**${counts.join(" · ")}** from ${read}.` : `No findings from ${read}.`);
  if (o.inline) out.push(`${o.inline} ${o.inline === 1 ? "finding is" : "findings are"} posted as line comments.`);
  if (o.capped !== undefined) out.push(`Line comments stop at ${o.capped} per review; the rest are listed below.`);
  if (alreadyPosted) out.push(`${alreadyPosted} ${alreadyPosted === 1 ? "finding was" : "findings were"} already posted by an earlier review and ${alreadyPosted === 1 ? "is" : "are"} not repeated.`);
  for (const r of results) {
    if (r.summary) out.push("", `### ${r.reviewer}`, "", r.summary);
  }
  const sorted = [...listed].sort(bySeverity);
  if (sorted.length) out.push("", "### Findings", "", ...sorted.map(listItem));
  const quiet = [...(o.quiet ?? [])].sort(bySeverity);
  if (quiet.length) {
    const title = `${quiet.length} lower-severity ${quiet.length === 1 ? "finding" : "findings"}, not posted as line comments`;
    // The blank lines make the list inside render as Markdown.
    if (o.collapse) out.push("", "<details>", `<summary>${title}</summary>`, "", ...quiet.map(listItem), "", "</details>");
    else out.push("", `### ${title}`, "", ...quiet.map(listItem));
  }
  if (out.at(-1) !== "") out.push("");
  if (incomplete.length) out.push(INCOMPLETE_MARKER);
  out.push(REVIEW_MARKER);
  return out.join("\n");
}

// ── Follow-up on earlier findings ───────────────────────────────────────────

/** In Gustwork's reply to one of its own findings once a later push fixed it: the finding is not asked about again. */
export const FIXED_MARKER = "<!-- gustwork:fixed -->";
/**
 * Beside `FIXED_MARKER` when the host refused to resolve the thread: a later review tries the resolve again
 * (`threadsToResolve`), without asking the model or replying a second time.
 */
export const RESOLVE_PENDING_MARKER = "<!-- gustwork:resolve-pending -->";
/** Earlier findings one re-review asks about, so a long pull request can't fill the prompt. */
export const FOLLOW_UP_LIMITS = { findings: 30, text: 1500, blockingText: 6000 } as const;

/** For each file a diff changes, the line ranges of its hunks (changed lines and the context around them), on either side. */
export function touchedRanges(diff: string): Map<string, [number, number][]> {
  const files = new Map<string, [number, number][]>();
  let paths: string[] = [];
  let inHunk = false;
  for (const l of diff.split("\n")) {
    if (l.startsWith("diff --git ")) {
      paths = [];
      inHunk = false;
      continue;
    }
    const header = inHunk ? null : /^(?:---|\+\+\+) (.+)$/.exec(l);
    if (header) {
      const path = header[1]!.trim();
      if (path !== "/dev/null") paths.push(path.replace(/^[ab]\//, ""));
      continue;
    }
    const hunk = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/.exec(l);
    if (!hunk) continue;
    inHunk = true;
    const range = (start: string, count: string | undefined): [number, number] => [Number(start), Number(start) + Math.max(Number(count ?? 1), 1) - 1];
    for (const path of new Set(paths)) files.set(path, [...(files.get(path) ?? []), range(hunk[1]!, hunk[2]), range(hunk[3]!, hunk[4])]);
  }
  return files;
}

/** A thread Gustwork started as a finding (`reviewThreads` with `own`) that is still open on the host. */
const openFinding = (t: ReviewThread) => !t.resolved && !!t.path && postedFingerprints([t.body]).size > 0;
const saidFixed = (t: ReviewThread) => t.replies.some((r) => r.own && r.body.includes(FIXED_MARKER));

/**
 * Gustwork's own open findings that the commits in `diff` may have fixed: threads it started
 * (`reviewThreads` with `own`), still open, carrying a finding marker, not yet answered as fixed,
 * and in a file the diff changes. The file, not the line: a thread's line is the one it was posted
 * on (GitLab), or missing once the code under it changed (GitHub), and an earlier push may have moved
 * the code since, so no line of this diff can be held against it. Threads whose line does sit in a
 * hunk come first, so the limit cuts the less likely ones. The reviewer decides which are fixed.
 */
export function findingsToFollowUp(threads: readonly ReviewThread[], diff: string): ReviewThread[] {
  const touched = touchedRanges(diff);
  const inHunk = (t: ReviewThread) => t.line !== null && touched.get(t.path!)!.some(([a, b]) => t.line! >= a && t.line! <= b);
  const candidates = threads.filter((t) => openFinding(t) && !saidFixed(t) && touched.has(t.path!));
  return [...candidates.filter(inHunk), ...candidates.filter((t) => !inHunk(t))].slice(0, FOLLOW_UP_LIMITS.findings);
}

/** One finding the follow-up asks about. `thread`: where the answer goes. `fingerprint`: the blocking findings of a fix round it stands for. */
export interface FollowUpItem {
  path: string | null;
  line: number | null;
  body: string;
  thread?: ReviewThread;
  fingerprint?: string;
}

/**
 * What a fix round asks about after its push: each of its blocking findings, whatever file the fix is
 * in, and also one that has no thread (it is outside the diff, or the host refused line comments).
 * Findings on the same line share a thread, which counts as fixed only when everything in it is.
 */
export function roundToFollowUp(findings: readonly BlockingFinding[], threads: readonly ReviewThread[]): FollowUpItem[] {
  return [...new Set(findings.map((f) => f.fingerprint))].map((fingerprint) => {
    const group = findings.filter((f) => f.fingerprint === fingerprint);
    const thread = findingThread(fingerprint, threads);
    // The thread may be an earlier review's about the same line: what this review said there is asked about too.
    const said = group.filter((f) => !thread?.body.includes(f.title)).map((f) => [f.title, f.explanation].filter(Boolean).join("\n"));
    return { path: group[0]!.file, line: group[0]!.line, body: [...new Set([...said, ...(thread ? [thread.body] : [])])].join("\n\n"), fingerprint, ...(thread ? { thread } : {}) };
  });
}

/** The open thread Gustwork started for a finding, if the host has one. */
export const findingThread = (fingerprint: string, threads: readonly ReviewThread[]): ReviewThread | undefined =>
  threads.find((t) => openFinding(t) && !saidFixed(t) && postedFingerprints([t.body]).has(fingerprint));

/**
 * Findings already answered as fixed whose thread the host did not resolve then (`RESOLVE_PENDING_MARKER`):
 * the resolve is tried again. Only while that answer is the last word in the thread: once a person
 * wrote after it, whether the thread closes is theirs to say.
 */
export function threadsToResolve(threads: readonly ReviewThread[]): ReviewThread[] {
  return threads
    .filter((t) => {
      const last = t.replies.at(-1);
      return openFinding(t) && !!last && last.own && last.body.includes(FIXED_MARKER) && last.body.includes(RESOLVE_PENDING_MARKER);
    })
    .slice(0, FOLLOW_UP_LIMITS.findings);
}

/** The system prompt of the follow-up question: one model call for all findings, answered with their numbers. */
export const FOLLOW_UP_SYSTEM = `You follow up on findings from an earlier code review of a pull request. New commits were pushed since. For each finding, decide from the diff of those commits whether the problem it describes is fixed.

Answer with one JSON object in a \`\`\`json code block and nothing else:

{ "fixed": [1, 3] }

- List the number of every finding the new commits fix. A finding is fixed only when the diff shows the problem is gone: the code was corrected or removed.
- Leave a finding out when the diff does not settle it, when the code only moved, or when you are unsure.
- None fixed: return "fixed": [].`;

/** What the follow-up question shows the model: the findings, numbered from 1, and the diff of the new commits. */
export function followUpUser(findings: readonly FollowUpItem[], diff: string): string {
  const list = findings
    .map((t, i) => {
      const text = t.body.replace(/<!--[\s\S]*?-->/g, "").trim();
      // A blocking finding of a fix round decides whether the change stays a draft: it gets more room.
      const max = t.fingerprint ? FOLLOW_UP_LIMITS.blockingText : FOLLOW_UP_LIMITS.text;
      // The line is where the finding was posted; the code may sit elsewhere by now.
      return `Finding ${i + 1}, on ${t.path}${t.line ? ` (line ${t.line} when it was posted)` : ""}:\n${text.length > max ? `${text.slice(0, max)}\n[cut short]` : text}`;
    })
    .join("\n\n");
  return `Findings from the earlier review:\n${fence("findings", list)}\n\nDiff of the commits pushed since:\n${fence("diff", diff)}`;
}

/** The findings (as indexes into the list asked about) the model called fixed. An answer that can't be read fixes nothing. */
export function parseFollowUp(raw: string, count: number): number[] {
  const text = raw.trim();
  const fenced = /```(?:json)?\s*\n([\s\S]*?)\n```/.exec(text)?.[1];
  let data: unknown;
  try {
    data = JSON.parse(fenced ?? text.slice(text.indexOf("{"), text.lastIndexOf("}") + 1));
  } catch {
    return [];
  }
  const fixed = data && typeof data === "object" ? (data as { fixed?: unknown }).fixed : undefined;
  if (!Array.isArray(fixed)) return [];
  const numbers = fixed.map((n) => (typeof n === "number" ? n : typeof n === "string" && /^\d+$/.test(n.trim()) ? Number(n) : NaN));
  return [...new Set(numbers.filter((n) => Number.isInteger(n) && n >= 1 && n <= count).map((n) => n - 1))].sort((a, b) => a - b);
}

/** Gustwork's reply on a finding a later push fixed. Its own words only: nothing the model wrote. */
export function fixedReply(commit?: string, o: { resolvePending?: boolean } = {}): string {
  return `Fixed${commit ? ` in \`${commit.slice(0, 7)}\`` : " by a later push"}.\n\n${FIXED_MARKER}${o.resolvePending ? `\n${RESOLVE_PENDING_MARKER}` : ""}`;
}
