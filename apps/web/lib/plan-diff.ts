/**
 * Rendered diff between two plan versions (Markdown). Pure and synchronous so it can run on the
 * server and be tested without a browser.
 *
 * The plan splits into sections at "## " headings (plus an untitled intro). Sections are matched by
 * heading, so a moved section reads as "Moved" plus word changes rather than a delete and an add.
 * Inside a section, blocks (paragraphs, list items, headings, code blocks, tables, quotes) are
 * aligned, and a changed block is diffed by word; code blocks diff by line and tables by cell.
 */

export type BlockKind = "heading" | "paragraph" | "item" | "code" | "table" | "quote" | "rule";

export interface Block {
  kind: BlockKind;
  /** Markdown for this block, dedented so it renders on its own. */
  source: string;
  /** Text without Markdown syntax: what the word diff compares. */
  text: string;
  /** Heading level, or list nesting depth. */
  depth: number;
  /** List marker ("-", "1.") for items. */
  marker?: string;
}

export type Piece = { op: "same" | "ins" | "del"; text: string };
export type RowOp = { op: "same" | "ins" | "del"; cells: string[] } | { op: "change"; cells: Piece[][] };

export type Detail = { kind: "words"; pieces: Piece[] } | { kind: "lines"; lines: Piece[] } | { kind: "table"; rows: RowOp[] };

export type BlockOp =
  | { op: "same"; block: Block }
  | { op: "ins" | "del"; block: Block; n?: number }
  | { op: "change"; old: Block; new: Block; detail: Detail; n?: number };

export interface SectionDiff {
  /** Heading of the newer version (or the older one when the section was removed); "" for the intro. */
  title: string;
  status: "same" | "changed" | "added" | "removed";
  /** Set when the section moved: the heading it used to follow, or "" when it used to come first. */
  movedFrom?: string;
  /** Word diff of a renamed heading. */
  titlePieces?: Piece[];
  oldSource: string;
  newSource: string;
  ops: BlockOp[];
  /** Change number for section-level changes: added, removed, moved, or any change in a rewrite. */
  n?: number;
}

export interface PlanDiff {
  sections: SectionDiff[];
  /** Number of navigable changes ("Change 2 of 11"). */
  changes: number;
  additions: number;
  removals: number;
  sectionsChanged: number;
  /** Share of words added or removed, 0..1. */
  changeRatio: number;
  /** Over 60% rewritten: show section-level marks instead of word changes. */
  rewritten: boolean;
}

/* ------------------------------------------------------------------ parsing */

const ITEM = /^(\s*)([-*+]|\d+[.)])\s+(.*)$/;
const HEADING = /^(#{1,6})\s+(.*?)\s*#*\s*$/;
const FENCE = /^\s*(```|~~~)/;
const RULE = /^\s*([-*_])(\s*\1){2,}\s*$/;

/** Markdown inline syntax removed, so formatting-only edits don't show as word changes. */
export function plain(md: string): string {
  return md
    .replace(/!\[([^\]]*)\]\([^)]*\)/g, "$1")
    .replace(/\[([^\]]*)\]\([^)]*\)/g, "$1")
    .replace(/(\*\*|__)(.+?)\1/g, "$2")
    .replace(/(^|[\s(])[*_]([^*_\s][^*_]*?)[*_](?=[\s).,;:!?]|$)/g, "$1$2")
    .replace(/`([^`]*)`/g, "$1")
    .replace(/<[^>]+>/g, "")
    .replace(/[ \t]+/g, " ")
    .trim();
}

export function parseBlocks(md: string): Block[] {
  const lines = md.split("\n");
  const blocks: Block[] = [];
  let i = 0;
  const isStart = (l: string) => HEADING.test(l) || FENCE.test(l) || ITEM.test(l) || l.trimStart().startsWith("|") || l.trimStart().startsWith(">") || RULE.test(l);
  while (i < lines.length) {
    const line = lines[i]!;
    if (!line.trim()) {
      i++;
      continue;
    }
    const fence = FENCE.exec(line);
    if (fence) {
      const body: string[] = [line.trimStart()];
      i++;
      while (i < lines.length && !lines[i]!.trimStart().startsWith(fence[1]!)) body.push(lines[i++]!);
      if (i < lines.length) body.push(lines[i++]!.trimStart());
      const inner = body.slice(1, body.at(-1)!.startsWith(fence[1]!) && body.length > 1 ? -1 : undefined);
      blocks.push({ kind: "code", source: body.join("\n"), text: inner.join("\n"), depth: 0 });
      continue;
    }
    const h = HEADING.exec(line);
    if (h) {
      blocks.push({ kind: "heading", source: line.trim(), text: plain(h[2]!), depth: h[1]!.length });
      i++;
      continue;
    }
    if (RULE.test(line)) {
      blocks.push({ kind: "rule", source: "---", text: "", depth: 0 });
      i++;
      continue;
    }
    if (line.trimStart().startsWith("|")) {
      const rows: string[] = [];
      while (i < lines.length && lines[i]!.trimStart().startsWith("|")) rows.push(lines[i++]!.trim());
      blocks.push({ kind: "table", source: rows.join("\n"), text: rows.join("\n"), depth: 0 });
      continue;
    }
    if (line.trimStart().startsWith(">")) {
      const rows: string[] = [];
      while (i < lines.length && lines[i]!.trimStart().startsWith(">")) rows.push(lines[i++]!.trim());
      blocks.push({ kind: "quote", source: rows.join("\n"), text: plain(rows.map((r) => r.replace(/^>\s?/, "")).join(" ")), depth: 0 });
      continue;
    }
    const item = ITEM.exec(line);
    if (item) {
      const indent = item[1]!.replace(/\t/g, "  ").length;
      const body = [item[3]!];
      i++;
      // Continuation lines: indented text that doesn't start a new block.
      while (i < lines.length && lines[i]!.trim() && !isStart(lines[i]!) && /^\s/.test(lines[i]!)) body.push(lines[i++]!.trim());
      const text = body.join(" ");
      blocks.push({ kind: "item", source: `${item[2]} ${text}`, text: plain(text), depth: Math.floor(indent / 2), marker: item[2]! });
      continue;
    }
    const para: string[] = [];
    while (i < lines.length && lines[i]!.trim() && (para.length === 0 || !isStart(lines[i]!))) para.push(lines[i++]!.trim());
    blocks.push({ kind: "paragraph", source: para.join("\n"), text: plain(para.join(" ")), depth: 0 });
  }
  return blocks;
}

/** The intro before the first "## " heading, then one section per "## " heading. Matches PlanDoc. */
export function parseSections(md: string): { title: string; source: string }[] {
  const out: { title: string; body: string[] }[] = [{ title: "", body: [] }];
  let fenced = false;
  for (const line of md.replace(/\r\n/g, "\n").split("\n")) {
    if (FENCE.test(line)) fenced = !fenced;
    const m = !fenced && /^##\s+(.+?)\s*#*\s*$/.exec(line);
    if (m) out.push({ title: m[1]!.trim(), body: [] });
    else out.at(-1)!.body.push(line);
  }
  return out.map((s) => ({ title: s.title, source: s.body.join("\n").trim() })).filter((s, i) => i > 0 || s.source);
}

/* ------------------------------------------------------------------ sequence diff */

type Op<T> = { op: "same"; a: T; b: T } | { op: "del"; a: T } | { op: "ins"; b: T };

/** Above this many cells the quadratic table is skipped and the middle becomes one replacement. */
const MAX_CELLS = 1_500_000;

/** Longest-common-subsequence diff, with common prefix and suffix trimmed first. */
export function diffSeq<T>(a: T[], b: T[], eq: (x: T, y: T) => boolean = Object.is): Op<T>[] {
  let start = 0;
  while (start < a.length && start < b.length && eq(a[start]!, b[start]!)) start++;
  let endA = a.length;
  let endB = b.length;
  while (endA > start && endB > start && eq(a[endA - 1]!, b[endB - 1]!)) {
    endA--;
    endB--;
  }
  const head: Op<T>[] = a.slice(0, start).map((x, i) => ({ op: "same", a: x, b: b[i]! }));
  const tail: Op<T>[] = a.slice(endA).map((x, i) => ({ op: "same", a: x, b: b[endB + i]! }));
  const ma = a.slice(start, endA);
  const mb = b.slice(start, endB);
  let mid: Op<T>[];
  if (!ma.length || !mb.length || ma.length * mb.length > MAX_CELLS) {
    mid = [...ma.map((x): Op<T> => ({ op: "del", a: x })), ...mb.map((y): Op<T> => ({ op: "ins", b: y }))];
  } else {
    const n = ma.length;
    const m = mb.length;
    const w = m + 1;
    const len = new Uint32Array((n + 1) * w);
    for (let i = n - 1; i >= 0; i--)
      for (let j = m - 1; j >= 0; j--) len[i * w + j] = eq(ma[i]!, mb[j]!) ? len[(i + 1) * w + j + 1]! + 1 : Math.max(len[(i + 1) * w + j]!, len[i * w + j + 1]!);
    mid = [];
    let i = 0;
    let j = 0;
    while (i < n && j < m) {
      if (eq(ma[i]!, mb[j]!)) mid.push({ op: "same", a: ma[i++]!, b: mb[j++]! });
      else if (len[(i + 1) * w + j]! >= len[i * w + j + 1]!) mid.push({ op: "del", a: ma[i++]! });
      else mid.push({ op: "ins", b: mb[j++]! });
    }
    while (i < n) mid.push({ op: "del", a: ma[i++]! });
    while (j < m) mid.push({ op: "ins", b: mb[j++]! });
  }
  return [...head, ...mid, ...tail];
}

const TOKEN = /[\p{L}\p{N}_'’-]+|\s+|[^\s\p{L}\p{N}_'’-]/gu;
const tokens = (s: string) => s.match(TOKEN) ?? [];
const words = (s: string) => s.match(/[\p{L}\p{N}_'’-]+/gu)?.length ?? 0;

/** Word-level diff. Whitespace between two changes joins them, so a rewritten phrase reads as one change. */
export function diffWords(a: string, b: string): Piece[] {
  const ops = diffSeq(tokens(a), tokens(b));
  const out: Piece[] = [];
  const push = (op: Piece["op"], text: string) => {
    // Keep deletions before insertions within a run of changes.
    const last = out.at(-1);
    if (last?.op === op) last.text += text;
    else if (op === "del" && last?.op === "ins" && out.at(-2)?.op === "del") out.at(-2)!.text += text;
    else out.push({ op, text });
  };
  for (let k = 0; k < ops.length; k++) {
    const o = ops[k]!;
    if (o.op === "same") {
      const prev = ops[k - 1];
      const next = ops[k + 1];
      if (/^\s+$/.test(o.a) && prev && next && prev.op !== "same" && next.op !== "same") {
        push("del", o.a);
        push("ins", o.b);
      } else push("same", o.a);
    } else push(o.op, o.op === "del" ? o.a : o.b);
  }
  return out;
}

const lineDiff = (a: string, b: string): Piece[] =>
  diffSeq(a.split("\n"), b.split("\n")).map((o) => (o.op === "same" ? { op: "same", text: o.a } : o.op === "del" ? { op: "del", text: o.a } : { op: "ins", text: o.b }));

const cells = (row: string) =>
  row
    .replace(/^\s*\|/, "")
    .replace(/\|\s*$/, "")
    .split("|")
    .map((c) => plain(c.trim()));

function tableDiff(a: string, b: string): RowOp[] {
  const ops = diffSeq(a.split("\n"), b.split("\n"));
  const out: RowOp[] = [];
  for (let k = 0; k < ops.length; k++) {
    const o = ops[k]!;
    const next = ops[k + 1];
    if (o.op === "del" && next?.op === "ins" && cells(o.a).length === cells(next.b).length) {
      const ca = cells(o.a);
      const cb = cells(next.b);
      out.push({ op: "change", cells: ca.map((c, i) => diffWords(c, cb[i]!)) });
      k++;
    } else if (o.op === "same") out.push({ op: "same", cells: cells(o.a) });
    else out.push({ op: o.op, cells: cells(o.op === "del" ? o.a : o.b) });
  }
  return out.filter((r) => r.op === "change" || !r.cells.every((c) => /^:?-+:?$/.test(c)));
}

/** Dice coefficient over word sets: how much two passages share. */
export function similarity(a: string, b: string): number {
  const wa = new Set(a.toLowerCase().match(/[\p{L}\p{N}_'’-]+/gu) ?? []);
  const wb = new Set(b.toLowerCase().match(/[\p{L}\p{N}_'’-]+/gu) ?? []);
  if (!wa.size && !wb.size) return 1;
  let shared = 0;
  for (const w of wa) if (wb.has(w)) shared++;
  return (2 * shared) / (wa.size + wb.size);
}

const sameBlock = (x: Block, y: Block) => x.kind === y.kind && x.depth === y.depth && x.text === y.text;

function detail(a: Block, b: Block): Detail {
  if (a.kind === "code") return { kind: "lines", lines: lineDiff(a.text, b.text) };
  if (a.kind === "table") return { kind: "table", rows: tableDiff(a.text, b.text) };
  return { kind: "words", pieces: diffWords(a.text, b.text) };
}

/** Block diff of one section: aligned blocks, and similar removed/added blocks paired into word diffs. */
export function diffBlocks(a: Block[], b: Block[]): BlockOp[] {
  const ops = diffSeq(a, b, sameBlock);
  const out: BlockOp[] = [];
  let k = 0;
  while (k < ops.length) {
    const o = ops[k]!;
    if (o.op === "same") {
      // Same words, maybe different formatting: show the newer Markdown.
      out.push({ op: "same", block: o.b });
      k++;
      continue;
    }
    const dels: Block[] = [];
    const ins: Block[] = [];
    while (k < ops.length && ops[k]!.op !== "same") {
      const h = ops[k++]!;
      if (h.op === "del") dels.push(h.a);
      else if (h.op === "ins") ins.push(h.b);
    }
    // Pair in order: each removed block with the most similar later added block of the same kind.
    const pairs: [number, number][] = [];
    let from = 0;
    for (let d = 0; d < dels.length; d++) {
      let best = -1;
      let score = 0.4;
      for (let j = from; j < ins.length; j++) {
        const sim = ins[j]!.kind === dels[d]!.kind ? similarity(dels[d]!.text, ins[j]!.text) : 0;
        if (sim > score || (best < 0 && sim >= score)) [best, score] = [j, sim];
      }
      if (best >= 0) {
        pairs.push([d, best]);
        from = best + 1;
      }
    }
    let d = 0;
    let j = 0;
    for (const [pd, pj] of [...pairs, [dels.length, ins.length] as [number, number]]) {
      while (d < pd) out.push({ op: "del", block: dels[d++]! });
      while (j < pj) out.push({ op: "ins", block: ins[j++]! });
      if (pd < dels.length) {
        out.push({ op: "change", old: dels[pd]!, new: ins[pj]!, detail: detail(dels[pd]!, ins[pj]!) });
        d++;
        j++;
      }
    }
  }
  return out;
}

/* ------------------------------------------------------------------ plan diff */

const keyOf = (title: string) => plain(title).toLowerCase();

/**
 * Indices (into `xs`) of the heaviest increasing subsequence: the sections that stay in order.
 * Weights break ties, so an untouched section stays put and the edited one reads as moved.
 */
function keptInOrder(xs: number[], weight: number[]): Set<number> {
  const best = xs.map((_, i) => weight[i]!);
  const prev = xs.map(() => -1);
  for (let i = 0; i < xs.length; i++)
    for (let j = 0; j < i; j++)
      if (xs[j]! < xs[i]! && best[j]! + weight[i]! > best[i]!) {
        best[i] = best[j]! + weight[i]!;
        prev[i] = j;
      }
  const keep = new Set<number>();
  let at = best.reduce((m, b, i) => (b > (best[m] ?? -1) ? i : m), -1);
  for (; at >= 0; at = prev[at]!) keep.add(at);
  return keep;
}

export function diffPlans(before: string, after: string): PlanDiff {
  const A = parseSections(before);
  const B = parseSections(after);

  // Match sections by heading (the nth "Risks" with the nth "Risks"), then renamed ones by content.
  const match = new Array<number>(B.length).fill(-1);
  const taken = new Set<number>();
  const seen = new Map<string, number>();
  const slots = new Map<string, number[]>();
  A.forEach((s, i) => slots.set(keyOf(s.title), [...(slots.get(keyOf(s.title)) ?? []), i]));
  B.forEach((s, j) => {
    const key = keyOf(s.title);
    const nth = seen.get(key) ?? 0;
    seen.set(key, nth + 1);
    const i = slots.get(key)?.[nth];
    if (i !== undefined) {
      match[j] = i;
      taken.add(i);
    }
  });
  B.forEach((s, j) => {
    if (match[j] !== -1 || !s.title) return;
    let best = -1;
    let score = 0.5;
    A.forEach((o, i) => {
      if (taken.has(i) || !o.title) return;
      const sim = similarity(o.source, s.source);
      if (sim >= score) [best, score] = [i, sim];
    });
    if (best >= 0) {
      match[j] = best;
      taken.add(best);
    }
  });

  // A matched section moved if it falls outside the longest run kept in the same order.
  const matched = B.map((_, j) => j).filter((j) => match[j]! >= 0);
  const inOrder = keptInOrder(
    matched.map((j) => match[j]!),
    matched.map((j) => (A[match[j]!]!.source === B[j]!.source ? 3 : 2)),
  );
  const moved = new Set(matched.filter((_, k) => !inOrder.has(k)));

  const sections: SectionDiff[] = [];
  const emitted = new Set<number>();
  const removed = (i: number): SectionDiff => {
    emitted.add(i);
    return { title: A[i]!.title, status: "removed", oldSource: A[i]!.source, newSource: "", ops: parseBlocks(A[i]!.source).map((block) => ({ op: "del", block })) };
  };
  B.forEach((s, j) => {
    const i = match[j]!;
    if (i >= 0 && !moved.has(j)) for (let r = 0; r < i; r++) if (!taken.has(r) && !emitted.has(r)) sections.push(removed(r));
    if (i < 0) {
      sections.push({ title: s.title, status: "added", oldSource: "", newSource: s.source, ops: parseBlocks(s.source).map((block) => ({ op: "ins", block })) });
      return;
    }
    const o = A[i]!;
    const ops = diffBlocks(parseBlocks(o.source), parseBlocks(s.source));
    const renamed = keyOf(o.title) !== keyOf(s.title);
    const changed = renamed || moved.has(j) || ops.some((x) => x.op !== "same");
    sections.push({
      title: s.title,
      status: changed ? "changed" : "same",
      oldSource: o.source,
      newSource: s.source,
      ops,
      ...(renamed ? { titlePieces: diffWords(plain(o.title), plain(s.title)) } : {}),
      ...(moved.has(j) ? { movedFrom: i > 0 ? A[i - 1]!.title : "" } : {}),
    });
  });
  A.forEach((_, i) => !taken.has(i) && !emitted.has(i) && sections.push(removed(i)));

  // Totals.
  let additions = 0;
  let removals = 0;
  let changedWords = 0;
  const totalWords = words(before) + words(after);
  for (const s of sections) {
    if (s.status === "added" || s.status === "removed") {
      if (s.status === "added") additions++;
      else removals++;
      changedWords += words(s.oldSource + " " + s.newSource);
      continue;
    }
    for (const p of s.titlePieces ?? []) if (p.op === "ins") additions++;
    for (const p of s.titlePieces ?? []) if (p.op === "del") removals++;
    for (const op of s.ops) {
      if (op.op === "ins") additions++;
      if (op.op === "del") removals++;
      if (op.op === "ins" || op.op === "del") changedWords += words(op.block.text);
      if (op.op !== "change") continue;
      const pieces: Piece[] =
        op.detail.kind === "words" ? op.detail.pieces : op.detail.kind === "lines" ? op.detail.lines : op.detail.rows.flatMap((r) => (r.op === "change" ? r.cells.flat() : r.op === "same" ? [] : [{ op: r.op, text: r.cells.join(" ") }]));
      for (const p of pieces) {
        if (p.op === "ins") additions++;
        if (p.op === "del") removals++;
        if (p.op !== "same") changedWords += words(p.text);
      }
    }
  }
  const changeRatio = totalWords ? Math.min(1, changedWords / totalWords) : 0;
  const rewritten = changeRatio > 0.6 && words(before) >= 40;

  // Number the changes in reading order.
  let n = 0;
  for (const s of sections) {
    if (s.status === "same") continue;
    if (rewritten || s.status !== "changed" || s.movedFrom !== undefined || s.titlePieces) s.n = ++n;
    if (rewritten || s.status !== "changed") continue;
    for (const op of s.ops) if (op.op !== "same") op.n = ++n;
  }

  return { sections, changes: n, additions, removals, sectionsChanged: sections.filter((s) => s.status !== "same").length, changeRatio, rewritten };
}

/**
 * The change that touched a quoted passage of the older version, for linking review notes to the
 * edit that addressed them. Returns the change number, or null.
 */
export function changeFor(diff: PlanDiff, quote: string): number | null {
  const needle = plain(quote).replace(/\s+/g, "").toLowerCase();
  if (!needle) return null;
  const has = (s: string) => plain(s).replace(/\s+/g, "").toLowerCase().includes(needle);
  for (const s of diff.sections) {
    if (s.status === "same") continue;
    if (s.status === "removed" || diff.rewritten) {
      if (has(s.oldSource)) return s.n ?? null;
      continue;
    }
    for (const op of s.ops) {
      if (op.op === "del" && has(op.block.source)) return op.n ?? null;
      if (op.op === "change" && has(op.old.source)) return op.n ?? null;
    }
  }
  return null;
}
