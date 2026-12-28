/** One file of a unified diff, as far as placing review comments and counting lines needs. */
export interface DiffFile {
  /** Null for an added file. */
  oldPath: string | null;
  /** Null for a deleted file. */
  newPath: string | null;
  /** New-side line numbers the diff shows, each marked added or unchanged (context). */
  lines: Map<number, "added" | "context">;
  additions: number;
  deletions: number;
}

const unquote = (p: string) => (p.startsWith('"') && p.endsWith('"') ? p.slice(1, -1).replace(/\\(.)/g, "$1") : p);
/** Git's own prefixes are `a/` and `b/`; Data Center writes `src://` and `dst://`. */
const PREFIX = { old: /^(?:a\/|src:\/\/)/, new: /^(?:b\/|dst:\/\/)/ };
const side = (p: string, prefix: RegExp) => {
  const path = unquote(p.trim());
  if (path === "/dev/null") return null;
  return path.replace(prefix, "");
};

/**
 * A Data Center diff with git's own path prefixes: Data Center prints `src://` and `dst://`
 * where git prints `a/` and `b/`, and everything downstream (the conformance suite, the
 * engine, the model reading a review) expects git's. Only file headers change, never a hunk's
 * lines.
 */
export function gitPrefixes(diff: string): string {
  let inHunk = false;
  return diff
    .split("\n")
    .map((line) => {
      if (line.startsWith("diff --git ")) {
        inHunk = false;
        return line.replace(/^diff --git ("?)src:\/\//, "diff --git $1a/").replace(/ ("?)dst:\/\/(?!.* "?dst:\/\/)/, " $1b/");
      }
      if (line.startsWith("@@ ")) inHunk = true;
      if (inHunk) return line;
      return line.replace(/^--- ("?)src:\/\//, "--- $1a/").replace(/^\+\+\+ ("?)dst:\/\//, "+++ $1b/");
    })
    .join("\n");
}

/**
 * Reads a unified diff as git prints it (Bitbucket's diff endpoints serve it so, Data Center with
 * `src://` and `dst://` for git's `a/` and `b/`): every file,
 * the new-side lines its hunks show, and how many lines it adds and removes. Both Bitbucket
 * editions place a line comment only on a line the diff shows, so that is what is checked
 * before anything is posted.
 */
export function parseUnifiedDiff(diff: string): DiffFile[] {
  const files: DiffFile[] = [];
  let file: DiffFile | undefined;
  let newLine = 0;
  let inHunk = false;
  for (const line of diff.split("\n")) {
    if (line.startsWith("diff --git ")) {
      const m = /^diff --git "?(?:a\/|src:\/\/)(.+?)"? "?(?:b\/|dst:\/\/)(.+?)"?$/.exec(line);
      file = { oldPath: m ? m[1]! : null, newPath: m ? m[2]! : null, lines: new Map(), additions: 0, deletions: 0 };
      files.push(file);
      inHunk = false;
      continue;
    }
    if (!file) continue;
    if (!inHunk && line.startsWith("--- ")) {
      file.oldPath = side(line.slice(4), PREFIX.old);
      continue;
    }
    if (!inHunk && line.startsWith("+++ ")) {
      file.newPath = side(line.slice(4), PREFIX.new);
      continue;
    }
    const header = /^@@ -\d+(?:,\d+)? \+(\d+)(?:,\d+)? @@/.exec(line);
    if (header) {
      newLine = Number(header[1]);
      inHunk = true;
    } else if (!inHunk) {
      continue;
    } else if (line.startsWith("+")) {
      file.lines.set(newLine++, "added");
      file.additions++;
    } else if (line.startsWith("-")) {
      file.deletions++;
    } else if (line.startsWith(" ")) {
      file.lines.set(newLine++, "context");
    }
    // "\ No newline at end of file" and the empty string after the last newline are not lines.
  }
  return files;
}

/**
 * Where each comment goes, or an error naming the first one the diff doesn't show. Checked for
 * all of them before any is posted, so a review is never left half posted.
 */
export function placeComments<C extends { path: string; line: number; startLine?: number }>(files: DiffFile[], comments: C[]): (C & { kind: "added" | "context"; oldPath: string | null })[] {
  return comments.map((c) => {
    const file = files.find((f) => f.newPath === c.path);
    if (!file) throw new Error(`${c.path} is not part of the diff`);
    const kind = file.lines.get(c.line);
    if (!kind) throw new Error(`${c.path}:${c.line} is not part of the diff`);
    return { ...c, kind, oldPath: file.oldPath };
  });
}
