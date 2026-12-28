import { createHash } from "node:crypto";
import { gzipSync } from "node:zlib";

/**
 * A code host in memory: repositories, branches, commits, changes (pull or merge
 * requests), reviews and CI results. Each forge package puts its host's REST API in
 * front of this (a `fetch` stand-in), so the conformance suite can run every adapter
 * against the same world without a network.
 */

export interface FakeCommit {
  sha: string;
  parent?: string;
  files: Map<string, string>;
  message: string;
  at: Date;
}

export interface FakeCheck {
  id: number;
  name: string;
  state: "running" | "passed" | "failed";
  log: string;
  startedAt: Date;
  finishedAt: Date | null;
}

/** A commit status from CI outside the host's own checks (GitHub's commit status API). */
export interface FakeStatus {
  context: string;
  state: "pending" | "success" | "failure" | "error";
  description: string;
}

export interface FakeReview {
  by: string;
  bot: boolean;
  state: "approved" | "changes_requested" | "commented";
  sha: string;
  at: Date;
  body: string;
}

export interface FakeComment {
  id: number;
  by: string;
  body: string;
  path?: string;
  line?: number;
  startLine?: number;
  /** The comment that started the thread this one answers. Left out on a thread's first comment. */
  replyTo?: number;
  /** On a thread's first comment: somebody resolved the thread. */
  resolved?: boolean;
  /** On a thread's first comment: a later push changed the code under it, so the host no longer knows its current line. */
  outdated?: boolean;
}

export interface FakeChange {
  number: number;
  title: string;
  body: string;
  head: string;
  /** The repository `head` is a branch of, when that is a fork and not the change's own repository. */
  headRepo?: string;
  base: string;
  draft: boolean;
  state: "open" | "closed" | "merged";
  /** The head commit: the branch's while open, frozen when it closes or merges. */
  headSha: string;
  mergeSha?: string;
  mergedAt?: Date;
  closedAt?: Date;
  reviews: FakeReview[];
  comments: FakeComment[];
  labels: string[];
  /** People (and, where the host has them, "org/team" teams) asked to review. */
  reviewers: string[];
}

export class FakeRepo {
  branches = new Map<string, string>();
  commits = new Map<string, FakeCommit>();
  changes: FakeChange[] = [];
  checks = new Map<string, FakeCheck[]>();
  statuses = new Map<string, FakeStatus[]>();
  /** The names of the checks a branch requires before a change merges into it (branch protection, required builds, policies). */
  required = new Map<string, string[]>();
  /** The repository this one was forked from (`FakeHost.fork`). */
  forkOf?: FakeRepo;
  private seq = 0;

  constructor(
    readonly host: FakeHost,
    readonly path: string,
    readonly defaultBranch: string,
  ) {}

  /** Commits `files` (null deletes) onto `branch`, creating it from `from` (default: the default branch) when new. */
  commit(branch: string, files: Record<string, string | null>, message = "change", from?: string): string {
    const parent = this.branches.get(branch) ?? this.branches.get(from ?? this.defaultBranch);
    const tree = new Map(parent ? this.commits.get(parent)!.files : []);
    for (const [path, content] of Object.entries(files)) {
      if (content === null) tree.delete(path);
      else tree.set(path, content);
    }
    const at = this.host.tick();
    const sha = createHash("sha1").update(`${this.path}\0${parent ?? ""}\0${++this.seq}\0${message}`).digest("hex");
    this.commits.set(sha, { sha, parent, files: tree, message, at });
    this.branches.set(branch, sha);
    // Open changes follow their head branch: this repository's own, and the ones another repository holds from it as a fork.
    for (const repo of this.host.repos.values()) {
      for (const c of repo.changes) {
        if (c.state !== "open" || c.head !== branch || repo.source(c) !== this) continue;
        if (repo !== this) repo.take(this, sha);
        c.headSha = sha;
      }
    }
    return sha;
  }

  /** The repository a change's head branch is in: a fork, or this one. */
  source(change: Pick<FakeChange, "headRepo">): FakeRepo | undefined {
    return change.headRepo ? this.host.find(change.headRepo) : this;
  }

  /** Copies `sha` and its history from `from` (a fork), as a host shares a fork's objects with the repository it was forked from. */
  take(from: FakeRepo, sha: string) {
    for (let c = from.commits.get(sha); c && !this.commits.has(c.sha); c = c.parent ? from.commits.get(c.parent) : undefined) this.commits.set(c.sha, c);
  }

  /** A branch name or a commit sha, as a commit. */
  resolve(ref: string): FakeCommit | undefined {
    return this.commits.get(this.branches.get(ref) ?? ref);
  }

  /** Commits from `ref` back to the root, newest first. */
  history(ref: string): FakeCommit[] {
    const out: FakeCommit[] = [];
    for (let c = this.resolve(ref); c; c = c.parent ? this.commits.get(c.parent) : undefined) out.push(c);
    return out;
  }

  change(number: number): FakeChange | undefined {
    return this.changes.find((c) => c.number === number);
  }

  /** The open change from `head` into `base`: every host allows one, and refuses a second in its own words. */
  duplicate(head: string, base: string, headRepo?: string): FakeChange | undefined {
    const from = headRepo ? this.host.find(headRepo) : this;
    return this.changes.find((c) => c.state === "open" && c.head === head && c.base === base && this.source(c) === from);
  }

  /** `headRepo`: the fork `head` is a branch of. A fork of another repository is refused, as a host would. */
  open(input: { title: string; body: string; head: string; headRepo?: string; base: string; draft: boolean }): FakeChange {
    const from = this.source(input);
    if (!from || (from !== this && from.forkOf !== this)) throw new Error(`${input.headRepo} is not a fork of ${this.path}`);
    const headSha = from.branches.get(input.head);
    if (!headSha) throw new Error(`no branch ${input.head}`);
    if (!this.branches.has(input.base)) throw new Error(`no branch ${input.base}`);
    if (from !== this) this.take(from, headSha);
    const { headRepo: _headRepo, ...rest } = input;
    const change: FakeChange = { ...rest, ...(from !== this ? { headRepo: from.path } : {}), number: this.changes.length + 1, state: "open", headSha, reviews: [], comments: [], labels: [], reviewers: [] };
    this.changes.push(change);
    return change;
  }

  close(change: FakeChange) {
    change.state = "closed";
    change.closedAt = this.host.tick();
  }

  /** Opens a closed change again: it follows its branch once more. */
  reopen(change: FakeChange) {
    if (change.state !== "closed") throw new Error(`change ${change.number} is ${change.state}, not closed`);
    change.state = "open";
    change.closedAt = undefined;
    change.headSha = this.source(change)?.branches.get(change.head) ?? change.headSha;
  }

  /** Merges with a merge commit on the base branch that holds the head's files. */
  merge(change: FakeChange): string {
    const head = this.commits.get(change.headSha)!;
    const sha = this.commit(change.base, Object.fromEntries(head.files), `Merge ${change.head}`);
    change.state = "merged";
    change.mergeSha = sha;
    change.mergedAt = change.closedAt = this.host.tick();
    return sha;
  }

  setCheck(sha: string, name: string, state: FakeCheck["state"], log = "") {
    const list = this.checks.get(sha) ?? [];
    const now = this.host.tick();
    const existing = list.find((c) => c.name === name);
    if (existing) Object.assign(existing, { state, log, finishedAt: state === "running" ? null : now });
    else list.push({ id: this.host.nextId(), name, state, log, startedAt: now, finishedAt: state === "running" ? null : now });
    this.checks.set(sha, list);
  }

  /** Sets the latest status of `context` on `sha`. */
  setStatus(sha: string, context: string, state: FakeStatus["state"], description = "") {
    const list = (this.statuses.get(sha) ?? []).filter((s) => s.context !== context);
    list.push({ context, state, description });
    this.statuses.set(sha, list);
  }

  /** The commit a change's diff starts from: the newest commit its head shares with its base. */
  mergeBase(change: FakeChange): FakeCommit | undefined {
    // After a merge the base holds the head too; the diff is still what the change brought.
    const baseTip = change.mergeSha ? this.commits.get(change.mergeSha)!.parent : this.branches.get(change.base);
    const onBase = new Set(baseTip ? this.history(baseTip).map((c) => c.sha) : []);
    return this.history(change.headSha).find((c) => onBase.has(c.sha));
  }

  /**
   * Files the change and its base both changed since they parted, to different contents: what a
   * host reports as a merge conflict. Whole files, not lines: enough for a stand-in.
   */
  conflicts(change: FakeChange): string[] {
    if (change.state !== "open") return [];
    const from = this.mergeBase(change)?.files ?? new Map<string, string>();
    const base = this.resolve(change.base)?.files ?? new Map<string, string>();
    const head = this.commits.get(change.headSha)!.files;
    return [...new Set([...base.keys(), ...head.keys()])].sort().filter((p) => base.get(p) !== head.get(p) && from.get(p) !== base.get(p) && from.get(p) !== head.get(p));
  }

  /** The change's files, as a host's "files changed" tab would list them. */
  diff(change: FakeChange): FileDiff[] {
    const base = this.mergeBase(change)?.files ?? new Map<string, string>();
    const head = this.commits.get(change.headSha)!.files;
    const paths = [...new Set([...base.keys(), ...head.keys()])].sort();
    return paths.filter((p) => base.get(p) !== head.get(p)).map((path) => fileDiff(path, base.get(path), head.get(path)));
  }
}

export class FakeHost {
  repos = new Map<string, FakeRepo>();
  /** The account Gustwork posts as. */
  readonly me = "gustwork-bot";
  /** The people with an account on the host: only they can be asked to review. */
  users = ["priya", "sam"];
  /** Teams of the organization, as "org/team", for hosts that take a team as a reviewer. */
  teams = ["acme/backend"];
  private clock = Date.parse("2026-11-01T09:00:00Z");
  private ids = 1000;

  /** A repository with one commit on its default branch. */
  repo(path: string, files: Record<string, string>, defaultBranch = "main"): FakeRepo {
    const repo = new FakeRepo(this, path, defaultBranch);
    repo.commit(defaultBranch, files, "Initial commit");
    this.repos.set(path.toLowerCase(), repo);
    return repo;
  }

  find(path: string): FakeRepo | undefined {
    return this.repos.get(path.toLowerCase());
  }

  /** A fork of `source` at `path`: its branches and commits as they are now, and no changes of its own. */
  fork(source: string, path: string): FakeRepo {
    const from = this.find(source);
    if (!from) throw new Error(`no repository ${source}`);
    const fork = new FakeRepo(this, path, from.defaultBranch);
    for (const [sha, c] of from.commits) fork.commits.set(sha, c);
    for (const [branch, sha] of from.branches) fork.branches.set(branch, sha);
    fork.forkOf = from;
    this.repos.set(path.toLowerCase(), fork);
    return fork;
  }

  /** Time moves a minute with everything that happens, so orderings are unambiguous. */
  tick(): Date {
    this.clock += 60_000;
    return new Date(this.clock);
  }

  nextId(): number {
    return ++this.ids;
  }
}

export interface FileDiff {
  path: string;
  status: "added" | "removed" | "modified";
  additions: number;
  deletions: number;
  /** Hunks only ("@@ … @@" and the lines under them), as GitLab's API returns a file's diff. */
  hunks: string;
  /** The whole file section of a unified diff, from "diff --git". */
  unified: string;
}

const lines = (text: string | undefined) => (text === undefined || text === "" ? [] : text.replace(/\n$/, "").split("\n"));

/** One hunk covering the whole file: enough for a host stand-in, and every line keeps its real number. */
export function fileDiff(path: string, before: string | undefined, after: string | undefined): FileDiff {
  const a = lines(before);
  const b = lines(after);
  // Longest common subsequence, then walk it to emit context, removals and additions in order.
  const lcs = Array.from({ length: a.length + 1 }, () => new Array<number>(b.length + 1).fill(0));
  for (let i = a.length - 1; i >= 0; i--) for (let j = b.length - 1; j >= 0; j--) lcs[i]![j] = a[i] === b[j] ? lcs[i + 1]![j + 1]! + 1 : Math.max(lcs[i + 1]![j]!, lcs[i]![j + 1]!);
  const body: string[] = [];
  let additions = 0;
  let deletions = 0;
  for (let i = 0, j = 0; i < a.length || j < b.length; ) {
    if (i < a.length && j < b.length && a[i] === b[j]) {
      body.push(` ${a[i]}`);
      i++;
      j++;
    } else if (j < b.length && (i === a.length || lcs[i]![j + 1]! >= lcs[i + 1]![j]!)) {
      body.push(`+${b[j++]}`);
      additions++;
    } else {
      body.push(`-${a[i++]}`);
      deletions++;
    }
  }
  const range = (n: number) => (n === 0 ? "0,0" : `1,${n}`);
  const hunks = `@@ -${range(a.length)} +${range(b.length)} @@\n${body.join("\n")}\n`;
  const status = before === undefined ? "added" : after === undefined ? "removed" : "modified";
  const header = [
    `diff --git a/${path} b/${path}`,
    ...(status === "added" ? ["new file mode 100644"] : status === "removed" ? ["deleted file mode 100644"] : []),
    `--- ${status === "added" ? "/dev/null" : `a/${path}`}`,
    `+++ ${status === "removed" ? "/dev/null" : `b/${path}`}`,
  ].join("\n");
  return { path, status, additions, deletions, hunks, unified: `${header}\n${hunks}` };
}

/** A gzipped tar of `files` under `prefix/`, as hosts serve a repository at a commit. */
export function tarGz(prefix: string, files: Map<string, string>): Uint8Array {
  const blocks: Buffer[] = [];
  const header = (name: string, size: number, type: "0" | "5") => {
    const h = Buffer.alloc(512);
    h.write(name, 0, 100, "utf8");
    h.write(type === "5" ? "0000755\0" : "0000644\0", 100, 8, "ascii");
    h.write("0000000\0", 108, 8, "ascii");
    h.write("0000000\0", 116, 8, "ascii");
    h.write(`${size.toString(8).padStart(11, "0")}\0`, 124, 12, "ascii");
    h.write("00000000000\0", 136, 12, "ascii");
    h.write("        ", 148, 8, "ascii");
    h.write(type, 156, 1, "ascii");
    h.write("ustar\0", 257, 6, "ascii");
    h.write("00", 263, 2, "ascii");
    let sum = 0;
    for (const b of h) sum += b;
    h.write(`${sum.toString(8).padStart(6, "0")}\0 `, 148, 8, "ascii");
    return h;
  };
  blocks.push(header(`${prefix}/`, 0, "5"));
  for (const [path, content] of files) {
    const data = Buffer.from(content, "utf8");
    blocks.push(header(`${prefix}/${path}`, data.length, "0"), data, Buffer.alloc((512 - (data.length % 512)) % 512));
  }
  blocks.push(Buffer.alloc(1024));
  return gzipSync(Buffer.concat(blocks));
}
