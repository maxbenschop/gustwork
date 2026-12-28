import { createHash } from "node:crypto";

/** Where one line of a file's new version sits in a diff. */
export interface DiffLine {
  /** The line's number in the old version, for an unchanged line; null for an added one. */
  oldLine: number | null;
  /** GitLab's id for the line: sha1(path)_<old position>_<new line>. */
  lineCode: string;
}

/**
 * Maps the new-side line numbers a diff shows (added and context lines) to where they sit.
 * `hunks` is a file's diff as GitLab's API returns it: "@@ -a,b +c,d @@" headers and the
 * lines under them. GitLab accepts a comment only on a line the diff shows, and needs the
 * old line number as well for an unchanged one.
 */
export function diffLines(path: string, hunks: string): Map<number, DiffLine> {
  const file = createHash("sha1").update(path).digest("hex");
  const out = new Map<number, DiffLine>();
  let oldLine = 0;
  let newLine = 0;
  let inHunk = false;
  for (const line of hunks.split("\n")) {
    const header = /^@@ -(\d+)(?:,\d+)? \+(\d+)(?:,\d+)? @@/.exec(line);
    if (header) {
      oldLine = Number(header[1]);
      newLine = Number(header[2]);
      inHunk = true;
    } else if (!inHunk) {
      continue;
    } else if (line.startsWith("+")) {
      out.set(newLine, { oldLine: null, lineCode: `${file}_${oldLine}_${newLine}` });
      newLine++;
    } else if (line.startsWith("-")) {
      oldLine++;
    } else if (line.startsWith(" ")) {
      out.set(newLine, { oldLine, lineCode: `${file}_${oldLine}_${newLine}` });
      oldLine++;
      newLine++;
    }
    // "\ No newline at end of file" and the empty string after the last newline are not lines.
  }
  return out;
}
