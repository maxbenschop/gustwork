/*
 * Azure DevOps' REST API says which files a pull request changes, but not how: no line
 * counts and no unified diff. Gustwork reads both versions of each file and diffs them here.
 */

type Op = { kind: " " | "-" | "+"; text: string };

/** Above this many lines on both sides together, a file is shown as replaced whole rather than diffed line by line. */
const MAX_DIFF_LINES = 50_000;

const splitLines = (text: string | undefined) => (text === undefined || text === "" ? [] : text.replace(/\n$/, "").split("\n"));

/** The shortest edit script from `a` to `b` (Myers' O(ND) algorithm), as kept, removed and added lines in order. */
export function lineDiff(a: string[], b: string[]): Op[] {
  // Common lines at both ends cost nothing to set aside, and are most of a typical change.
  let start = 0;
  while (start < a.length && start < b.length && a[start] === b[start]) start++;
  let endA = a.length;
  let endB = b.length;
  while (endA > start && endB > start && a[endA - 1] === b[endB - 1]) endA--, endB--;
  const head: Op[] = a.slice(0, start).map((text) => ({ kind: " ", text }));
  const tail: Op[] = a.slice(endA).map((text) => ({ kind: " ", text }));
  const x = a.slice(start, endA);
  const y = b.slice(start, endB);
  const removedAll = (): Op[] => [...x.map((text) => ({ kind: "-" as const, text })), ...y.map((text) => ({ kind: "+" as const, text }))];
  if (x.length + y.length > MAX_DIFF_LINES || x.length === 0 || y.length === 0) return [...head, ...removedAll(), ...tail];

  const n = x.length;
  const m = y.length;
  const max = n + m;
  const offset = max;
  const v = new Int32Array(2 * max + 2);
  const trace: Int32Array[] = [];
  outer: for (let d = 0; d <= max; d++) {
    trace.push(v.slice());
    for (let k = -d; k <= d; k += 2) {
      let i = k === -d || (k !== d && v[offset + k - 1]! < v[offset + k + 1]!) ? v[offset + k + 1]! : v[offset + k - 1]! + 1;
      let j = i - k;
      while (i < n && j < m && x[i] === y[j]) i++, j++;
      v[offset + k] = i;
      if (i >= n && j >= m) break outer;
    }
  }
  // Walk the trace back from the end.
  const ops: Op[] = [];
  let i = n;
  let j = m;
  for (let d = trace.length - 1; d > 0; d--) {
    const vd = trace[d]!;
    const k = i - j;
    const prevK = k === -d || (k !== d && vd[offset + k - 1]! < vd[offset + k + 1]!) ? k + 1 : k - 1;
    const prevI = vd[offset + prevK]!;
    const prevJ = prevI - prevK;
    while (i > prevI && j > prevJ) ops.push({ kind: " ", text: x[--i]! }), j--;
    if (i === prevI) ops.push({ kind: "+", text: y[--j]! });
    else ops.push({ kind: "-", text: x[--i]! });
  }
  while (i > 0 && j > 0) ops.push({ kind: " ", text: x[--i]! }), j--;
  ops.reverse();
  return [...head, ...ops, ...tail];
}

export interface FileDiff {
  path: string;
  additions: number;
  deletions: number;
  /** The file's section of a unified diff, from "diff --git"; empty when nothing changed. */
  text: string;
}

/** Context lines around each change, as `git diff` shows. */
const CONTEXT = 3;

/**
 * One file's diff, as `git diff` prints it: `before` undefined for an added file, `after` for a
 * deleted one. A file with a NUL byte is binary, and only said to differ.
 */
export function fileDiff(path: string, before: string | undefined, after: string | undefined, oldPath = path): FileDiff {
  const status = before === undefined ? "added" : after === undefined ? "removed" : "modified";
  const header = [
    `diff --git a/${oldPath} b/${path}`,
    ...(status === "added" ? ["new file mode 100644"] : status === "removed" ? ["deleted file mode 100644"] : []),
    ...(oldPath !== path ? [`rename from ${oldPath}`, `rename to ${path}`] : []),
  ];
  const minus = status === "added" ? "/dev/null" : `a/${oldPath}`;
  const plus = status === "removed" ? "/dev/null" : `b/${path}`;
  if ((before ?? "").includes("\0") || (after ?? "").includes("\0")) {
    return before === after ? { path, additions: 0, deletions: 0, text: "" } : { path, additions: 0, deletions: 0, text: `${[...header, `Binary files ${minus} and ${plus} differ`].join("\n")}\n` };
  }
  const ops = lineDiff(splitLines(before), splitLines(after));
  const additions = ops.filter((o) => o.kind === "+").length;
  const deletions = ops.filter((o) => o.kind === "-").length;
  if (!additions && !deletions) return { path, additions, deletions, text: oldPath !== path ? `${header.join("\n")}\n` : "" };

  // Group changes into hunks with up to CONTEXT unchanged lines around them.
  const hunks: string[] = [];
  let idx = 0;
  const oldNo: number[] = [];
  const newNo: number[] = [];
  for (let o = 1, n = 1; idx < ops.length; idx++) {
    oldNo.push(o);
    newNo.push(n);
    if (ops[idx]!.kind !== "+") o++;
    if (ops[idx]!.kind !== "-") n++;
  }
  const changed = ops.map((o, k) => (o.kind === " " ? -1 : k)).filter((k) => k >= 0);
  let h = 0;
  while (h < changed.length) {
    let first = Math.max(0, changed[h]! - CONTEXT);
    let last = Math.min(ops.length - 1, changed[h]! + CONTEXT);
    while (h + 1 < changed.length && changed[h + 1]! - CONTEXT <= last + 1) last = Math.min(ops.length - 1, changed[++h]! + CONTEXT);
    h++;
    const slice = ops.slice(first, last + 1);
    const oldCount = slice.filter((o) => o.kind !== "+").length;
    const newCount = slice.filter((o) => o.kind !== "-").length;
    const oldStart = oldCount ? oldNo[first]! : oldNo[first]! - 1;
    const newStart = newCount ? newNo[first]! : newNo[first]! - 1;
    const range = (start: number, count: number) => (count === 1 ? `${start}` : `${start},${count}`);
    hunks.push(`@@ -${range(oldStart, oldCount)} +${range(newStart, newCount)} @@\n${slice.map((o) => `${o.kind}${o.text}`).join("\n")}\n`);
    first = last + 1;
  }
  return { path, additions, deletions, text: `${[...header, `--- ${minus}`, `+++ ${plus}`].join("\n")}\n${hunks.join("")}` };
}
