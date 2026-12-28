import { createHash } from "node:crypto";

/**
 * How a workspace's repository is cloned (gustwork#206): for monorepos, where a full clone
 * downloads every file of every directory although a run touches one service.
 */
export interface CloneOptions {
  /**
   * Clone without file contents (`--filter=blob:none`): git downloads a file the first time
   * something reads it. On unless false; a host whose git server refuses the filter turns it off.
   */
  partial?: boolean;
  /**
   * The directories this workspace covers, from the repository root. Set: only they, the files
   * in the root and `.gustwork/` are checked out (a sparse-checkout cone). Empty: everything.
   */
  paths?: readonly string[];
  /**
   * The repositories this workspace's runs may also fetch, read-only, for submodules
   * (gustwork#208, ./submodules.ts). A submodule in any other repository stays empty.
   */
  submodules?: readonly string[];
}

/**
 * git config for every clone and fetch: a transfer that stands still for 30 minutes is given up,
 * so a connection that has gone silent can't hold a run. The whole transfer has no limit, because a
 * large repository on a slow line needs hours. The time covers what a code host may take to put a
 * pack together: the five bytes it sends every five seconds meanwhile (git's `uploadpack.keepAlive`)
 * are too few to count as progress.
 */
export const GIT_IDLE_LIMIT: Readonly<Record<string, string>> = { "http.lowSpeedLimit": "1", "http.lowSpeedTime": "1800" };

export const MAX_WORKSPACE_PATHS = 50;
export const MAX_WORKSPACE_PATH_LENGTH = 200;

/** Why `path` cannot be a workspace directory, or null. `path` is as `cleanPath` left it. */
export function pathProblem(path: string): string | null {
  if (!path) return "Enter a directory, like services/payments";
  if (path.length > MAX_WORKSPACE_PATH_LENGTH) return `A directory is at most ${MAX_WORKSPACE_PATH_LENGTH} characters`;
  if (path.startsWith("/") || /^[A-Za-z]:/.test(path)) return `"${path}" must be relative to the repository root, like services/payments`;
  if (path.startsWith("-")) return `"${path}" cannot start with a dash`;
  // Cone mode takes directories, not patterns; quotes and control characters have no place in a prompt or a shell line.
  if (/[\\*?[\]!#"'`$\x00-\x1f\x7f]/.test(path)) return `"${path}" must be a plain directory: no wildcards, quotes or backslashes`;
  const segments = path.split("/");
  if (segments.some((s) => s === "" || s === "." || s === "..")) return `"${path}" cannot contain empty, "." or ".." parts`;
  if (segments[0] === ".git") return `"${path}" is git's own directory`;
  return null;
}

const cleanPath = (p: string) => p.trim().replace(/^(\.\/)+/, "").replace(/\/+$/, "");

/** Whether `path` is `dir` or inside it. */
export const pathWithin = (path: string, dir: string) => path === dir || path.startsWith(`${dir}/`);

/**
 * A workspace's directories from what a person typed (one per line or comma): trimmed, without
 * duplicates or a directory that another one already contains, sorted. Throws the first problem.
 */
export function parseWorkspacePaths(input: string | readonly string[]): string[] {
  const raw = (typeof input === "string" ? input.split(/[\n,]/) : [...input]).map(cleanPath).filter(Boolean);
  for (const p of raw) {
    const problem = pathProblem(p);
    if (problem) throw new Error(problem);
  }
  const unique = [...new Set(raw)].sort();
  const paths = unique.filter((p) => !unique.some((other) => other !== p && pathWithin(p, other)));
  if (paths.length > MAX_WORKSPACE_PATHS) throw new Error(`A workspace covers at most ${MAX_WORKSPACE_PATHS} directories`);
  return paths;
}

/** Paths that were stored: anything that would not pass `parseWorkspacePaths` is dropped rather than run in a shell. */
export const safeWorkspacePaths = (paths: readonly string[] | null | undefined): string[] => (paths ?? []).map(cleanPath).filter((p) => pathProblem(p) === null);

/** Always checked out next to a workspace's directories: local checks, the setup script and repo blueprints live there. */
export const ALWAYS_CHECKED_OUT = [".gustwork"];

/** Of `files`, the ones outside the workspace's directories. Files in the repository root and under `.gustwork/` are inside. */
export function outsidePaths(files: readonly string[], paths: readonly string[]): string[] {
  if (!paths.length) return [];
  const dirs = [...paths, ...ALWAYS_CHECKED_OUT];
  return files.filter((f) => f.includes("/") && !dirs.some((d) => pathWithin(f, d)));
}

/** Whether two directories overlap: the same one, or one inside the other. */
export const pathsOverlap = (a: string, b: string) => pathWithin(a, b) || pathWithin(b, a);

/**
 * Distinguishes clones that cannot stand in for each other, for pool and snapshot keys:
 * "" for the default (partial, whole repository), so keys from before stay as they were.
 */
export function cloneKey(o: CloneOptions = {}): string {
  const paths = [...(o.paths ?? [])].sort();
  const submodules = [...(o.submodules ?? [])].map((r) => r.toLowerCase()).sort();
  return [o.partial === false ? "full" : "", paths.length ? `paths=${paths.join(",")}` : "", submodules.length ? `submodules=${submodules.join(",")}` : ""].filter(Boolean).join("|");
}

/** The same, short and safe in an image name: "" for the default. `snapshotName` sets it off from the base branch. */
export function cloneTag(o: CloneOptions = {}): string {
  const paths = [...(o.paths ?? [])].sort();
  const submodules = [...(o.submodules ?? [])].map((r) => r.toLowerCase()).sort();
  const tag = (letter: string, items: string[]) => (items.length ? `${letter}${createHash("sha256").update(items.join("\n")).digest("hex").slice(0, 10)}` : "");
  return [o.partial === false ? "full" : "", tag("p", paths), tag("s", submodules)].filter(Boolean).join("-");
}

/**
 * Told to every coding agent of a workspace with directories, after its prompt. Files elsewhere are read from `HEAD`,
 * the commit that is checked out: a run that continues a branch or addresses review feedback is on a branch that
 * already differs from the base, and the base's copy of a file would be the one from before those changes.
 */
export function workspacePathsSection(paths: readonly string[]): string {
  if (!paths.length) return "";
  const list = paths.map((p) => `- \`${p}/\``).join("\n");
  return (
    `\n\n## This workspace's directories\n\n` +
    `This workspace covers part of a larger repository:\n\n${list}\n\n` +
    `Only these directories, the files in the repository root and \`.gustwork/\` are checked out. The rest of the repository is not on disk, ` +
    `so \`ls\`, \`grep\` and \`find\` do not see it. To read a file elsewhere use \`git show HEAD:<path>\`, and \`git ls-tree HEAD <dir>/\` to list a directory: that is the file as it is on the branch you are working on; ` +
    `code search, when you have it, covers the whole repository. Do not change the sparse checkout.\n\n` +
    `Keep your changes inside these directories. When the task cannot be done without a change elsewhere, make only that change and say which files and why: ` +
    `changes outside the workspace's directories are flagged in the run log for the people who own that code.`
  );
}
