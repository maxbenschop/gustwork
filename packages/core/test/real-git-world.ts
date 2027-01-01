import { execFileSync, spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import {
  FOLLOW_UP_SYSTEM,
  loadBlueprints,
  PullRequestExists,
  QUESTION_FILE,
  REPO_DIR,
  runBlueprint,
  type CiStatus,
  type CodeHostKind,
  type EngineDeps,
  type ExecResult,
  type Forge,
  type ModelAccess,
  type Origin,
  type PullRequestStatus,
  type RunEvent,
  type RunControl,
  type RunInputs,
  type Sandbox,
  type StackItem,
} from "../src/index";

/**
 * What the engine's real-git suite (real-git.test.ts) runs against: a bare repository as `origin`,
 * reached over `file://` so clones and fetches are really shallow, a sandbox that runs every command
 * in a temp directory, and a code host that keeps its pull requests in memory but reads branches
 * from, and serves `refs/pull/<n>/head` out of, that same repository. Only the agent and the
 * reviewers are scripted. No network and no Docker.
 */

const model: ModelAccess = { model: "test-model", protocol: "openai", baseUrl: "http://llm", apiKey: "k" };

/** The shipped blueprints, read from `blueprints/` as they are. */
const shipped = loadBlueprints(fileURLToPath(new URL("../../../blueprints", import.meta.url)));

const gitIn = (cwd: string, ...args: string[]) => execFileSync("git", ["-c", "user.name=Sam", "-c", "user.email=sam@example.com", ...args], { cwd, encoding: "utf8" }).trim();

export const PASSED: CiStatus = { state: "success", failures: "", checks: { passed: 1, total: 1 } };
export const PENDING: CiStatus = { state: "pending", failures: "" };
export const failed = (failures: string): CiStatus => ({ state: "failure", failures, checks: { passed: 0, total: 1 } });

export interface LocalChange {
  number: number;
  url: string;
  head: string;
  base: string;
  title: string;
  body: string;
  draft: boolean;
  state: "open" | "closed" | "merged";
  /** The branch's commit while open; kept as it was once the change merges or closes. */
  headSha: string;
}

/**
 * A code host over the bare repository. Like a real one it has a branch only once it was pushed,
 * allows one open pull request per pair of branches, keeps each pull request's head under
 * `refs/pull/<n>/head` (also after its branch is deleted), and points a pull request at the base
 * of the one below it when that one's branch is deleted after merging.
 */
export class LocalForge implements Forge {
  readonly changes: LocalChange[] = [];
  /** Every review posted: the files its line comments are on. */
  readonly reviews: { pr: number; paths: string[] }[] = [];
  /** The commits CI was asked about, in order. */
  readonly judged: string[] = [];
  /** Every push to an open pull request's branch, with the base it had then: what a workflow with a `branches` filter goes by. */
  readonly pushes: { pr: number; base: string }[] = [];
  /** What CI says about `ref` on the `poll`th time it is asked (from 1). */
  ci: (ref: string, poll: number) => CiStatus | Promise<CiStatus> = () => PASSED;
  /** How many times `findPullRequest` still answers "none" for a pull request that is open: a host whose search lags. */
  searchLag = 0;
  /** A host that refuses workflow files from Gustwork's credential, as GitHub does from an App. */
  refusesWorkflowPushes = false;
  /** Which code host this stands in for: the words in messages. Unset: GitHub. */
  kind?: CodeHostKind;

  constructor(
    private remote: string,
    private url: string,
  ) {}

  private tip(branch: string): string | undefined {
    const r = spawnSync("git", ["rev-parse", "-q", "--verify", `refs/heads/${branch}^{commit}`], { cwd: this.remote, encoding: "utf8" });
    return r.status === 0 ? r.stdout.trim() : undefined;
  }

  /** What a host does on every push: each open pull request's head, and its ref, follow its branch. */
  sync() {
    for (const c of this.changes) {
      if (c.state !== "open") continue;
      const tip = this.tip(c.head);
      if (!tip || tip === c.headSha) continue;
      c.headSha = tip;
      this.pushes.push({ pr: c.number, base: c.base });
      gitIn(this.remote, "update-ref", `refs/pull/${c.number}/head`, tip);
    }
  }

  change(number: number): LocalChange {
    const c = this.changes.find((x) => x.number === number);
    if (!c) throw new Error(`no pull request #${number}`);
    return c;
  }

  /** The open pull requests as "head -> base", in the order they were opened. */
  open(): string[] {
    return this.changes.filter((c) => c.state === "open").map((c) => `${c.head} -> ${c.base}`);
  }

  async gitRemote() {
    return { url: this.url, headers: {} };
  }

  async openPullRequest(o: { repo: string; head: string; base: string; title: string; body: string; draft?: boolean }) {
    const headSha = this.tip(o.head);
    if (!headSha) throw new Error(`422: head ${o.head} is not a branch of ${o.repo}`);
    if (!this.tip(o.base)) throw new Error(`422: base ${o.base} is not a branch of ${o.repo}`);
    if (this.changes.some((c) => c.state === "open" && c.head === o.head && c.base === o.base)) {
      throw new PullRequestExists(o.repo, o.head, `A pull request already exists for ${o.head} into ${o.base}`);
    }
    if (gitIn(this.remote, "rev-list", "--count", `refs/heads/${o.base}..refs/heads/${o.head}`) === "0") {
      throw new Error(`GitHub POST /repos/${o.repo}/pulls failed: 422 {"message":"Validation Failed","errors":[{"resource":"PullRequest","code":"custom","message":"No commits between ${o.base} and ${o.head}"}]}`);
    }
    const number = this.changes.length + 1;
    const change: LocalChange = { number, url: `https://example.com/pr/${number}`, head: o.head, base: o.base, title: o.title, body: o.body, draft: o.draft ?? true, state: "open", headSha };
    this.changes.push(change);
    gitIn(this.remote, "update-ref", `refs/pull/${number}/head`, headSha);
    return { number, url: change.url };
  }

  async ciStatus({ ref }: { repo: string; ref: string }) {
    this.judged.push(ref);
    return this.ci(ref, this.judged.length);
  }

  async postReview({ pr, comments }: { pr: number; comments?: { path: string }[] }) {
    this.change(pr);
    this.reviews.push({ pr, paths: [...new Set((comments ?? []).map((c) => c.path))].sort() });
  }

  async pullRequestStatus({ pr }: { repo: string; pr: number }): Promise<PullRequestStatus> {
    this.sync();
    const c = this.change(pr);
    return { state: c.state, review: { state: "none", by: [] }, additions: 0, deletions: 0, base: c.base, mergeable: c.state === "open" ? "clean" : "unknown", headSha: c.headSha };
  }

  async findPullRequest({ head }: { repo: string; head: string }) {
    if (this.searchLag-- > 0) return undefined;
    const c = this.changes.find((x) => x.state === "open" && x.head === head);
    return c && { number: c.number, url: c.url, base: c.base };
  }

  async updatePullRequestBase({ pr, base }: { repo: string; pr: number; base: string }) {
    if (!this.tip(base)) throw new Error(`422: base ${base} is not a branch`);
    this.change(pr).base = base;
  }

  async setDraft(_: { repo: string; pr: number; draft: boolean }) {}

  async closePullRequest({ pr }: { repo: string; pr: number }) {
    this.sync();
    this.change(pr).state = "closed";
  }

  async deleteBranch({ branch }: { repo: string; branch: string }) {
    if (!this.tip(branch)) return false;
    gitIn(this.remote, "update-ref", "-d", `refs/heads/${branch}`);
    return true;
  }

  async readFiles() {
    return [];
  }

  async requestReviewers({ reviewers }: { reviewers: string[] }) {
    return { requested: reviewers, problems: [] };
  }

  async reviewHistory() {
    return [];
  }

  /** Nobody reviews in this world: the engine's review feedback has its own tests (address-feedback.test.ts). */
  async reviewThreads() {
    return [];
  }

  async replyToReviewThread() {}

  async pullRequest(): Promise<never> {
    throw new Error("not used");
  }
}

/** One time the agent runs: what it was asked, and its hands on the sandbox's clone. */
export interface AgentTurn {
  /** Which time the agent runs in this run, from 1. */
  n: number;
  /** The prompt's template, e.g. "@agents/fix-ci.md". */
  prompt: string;
  /** The sandbox's clone. */
  repo: string;
  write(file: string, content: string): void;
  /** Leaves a question for a person: the run stops as "needs you". */
  ask(question: string): void;
  /** Runs git in the clone, as an agent does. */
  git(...args: string[]): string;
}

/** The scripted agent's turn. What it returns is how its CLI ended: by default exit 0 with the answer "done". */
export type Agent = (turn: AgentTurn) => void | false | Partial<ExecResult>;

export interface RunOptions {
  /**
   * What each reviewer answers when shown `diff`. Default: a finding on line 1 of every file of the
   * diff. Throw for a reviewer outage.
   */
  review?: (diff: string) => string;
  /** Signs the run's commits, as the worker does with a workspace's signing key. */
  signCommit?: EngineDeps["signCommit"];
  /** How the worker steers the run: stopping it, resuming it, keeping its work. */
  control?: RunControl;
  /** Default: a clock that stands still. */
  clock?: EngineDeps["clock"];
  /** Why the run must stop, as the model gateway says once its budget is spent. */
  halt?: EngineDeps["halt"];
  /** Where the sandbox clones from. Default: the remote. */
  origin?: Origin;
  /** What the follow-up on earlier findings answers. Default: none of them is fixed. */
  followUp?: (question: string) => string;
  /** Loads prompts. Default: the reference itself, e.g. "@agents/fix-ci.md". */
  prompts?: EngineDeps["prompts"];
  budgetGate?: EngineDeps["budgetGate"];
}

/** A reviewer's answer with one finding on line 1 of each of `files`. */
export const findingsOn = (files: string[]) =>
  JSON.stringify({ summary: "Looked at it.", findings: files.map((file) => ({ file, line: 1, severity: "should_fix", title: `About ${file}`, explanation: "A note." })) });

/** The files a diff shown to a reviewer changes. */
export const filesIn = (diff: string) => [...new Set([...diff.matchAll(/^\+\+\+ b\/(.+)$/gm)].map((m) => m[1]!))].sort();

/** Each stack step's last state: what the worker stores, and passes to the run that continues or restacks the stack. */
export const stackOf = (events: RunEvent[]): StackItem[] =>
  [...new Map(events.flatMap((e) => (e.type === "stack.item" ? [[e.number, e] as const] : []))).values()].map(({ type: _, ...item }) => item);

const worlds: RealGitWorld[] = [];

/** Removes every world's temp directory. Call from `afterEach`. */
export function cleanUpWorlds() {
  for (const w of worlds.splice(0)) rmSync(w.dir, { recursive: true, force: true });
}

export class RealGitWorld {
  readonly dir = mkdtempSync(join(tmpdir(), "gustwork-real-git-"));
  /** The bare repository that is `origin`. */
  readonly remote = join(this.dir, "remote.git");
  readonly forge: LocalForge;
  private url = pathToFileURL(this.remote).href;
  private clone = join(this.dir, "person");
  private sandboxes = 0;

  /** A remote with one commit on `main`, holding README.md. */
  constructor() {
    worlds.push(this);
    execFileSync("git", ["init", "-q", "--bare", "-b", "main", this.remote]);
    const seed = join(this.dir, "seed");
    execFileSync("git", ["init", "-q", "-b", "main", seed]);
    writeFileSync(join(seed, "README.md"), "demo\n");
    gitIn(seed, "add", "-A");
    gitIn(seed, "commit", "-q", "-m", "init");
    gitIn(seed, "push", "-q", this.remote, "main");
    this.forge = new LocalForge(this.remote, this.url);
  }

  /** Runs git in the remote. */
  git(...args: string[]): string {
    return gitIn(this.remote, ...args);
  }

  /** The subjects of the commits on a remote branch, newest first. */
  log(branch: string): string[] {
    return this.git("log", "--format=%s", `refs/heads/${branch}`).split("\n");
  }

  /** The files a remote branch changes since it left `base`: what its pull request shows. */
  changed(branch: string, base: string): string[] {
    return this.git("diff", "--name-only", `refs/heads/${base}...refs/heads/${branch}`).split("\n").filter(Boolean).sort();
  }

  hasBranch(branch: string): boolean {
    return spawnSync("git", ["rev-parse", "-q", "--verify", `refs/heads/${branch}`], { cwd: this.remote }).status === 0;
  }

  /** Somebody else's clone, up to date with the remote. */
  private person(): string {
    if (!existsSync(this.clone)) execFileSync("git", ["clone", "-q", this.remote, this.clone]);
    gitIn(this.clone, "fetch", "-q", "--prune", "origin");
    return this.clone;
  }

  /** A person commits `files` to `branch` from their own clone and pushes. Resolves with the commit. */
  land(branch: string, files: Record<string, string>, message: string): string {
    const clone = this.person();
    gitIn(clone, "checkout", "-q", "-B", branch, `origin/${branch}`);
    for (const [file, content] of Object.entries(files)) {
      mkdirSync(dirname(join(clone, file)), { recursive: true });
      writeFileSync(join(clone, file), content);
    }
    gitIn(clone, "add", "-A");
    gitIn(clone, "commit", "-q", "-m", message);
    gitIn(clone, "push", "-q", "origin", branch);
    this.forge.sync();
    return gitIn(clone, "rev-parse", "HEAD");
  }

  /**
   * A rule on the host that forbids rewriting any branch (a GitHub ruleset, a GitLab protected-branch
   * wildcard, a Bitbucket branch permission, Azure DevOps without Force push): a pre-receive hook
   * that refuses every push that is not a fast-forward, in `words`, the host's own. Ordinary pushes
   * and new branches still go through. Counts what it refused in `refusedPushes`.
   */
  forbidForcePushes(words: string) {
    const hook = join(this.remote, "hooks", "pre-receive");
    const count = join(this.dir, "refused-pushes");
    const zero = "0".repeat(40);
    writeFileSync(
      hook,
      `#!/bin/sh\nwhile read old new ref; do\n  [ "$old" = "${zero}" ] && continue\n  [ "$new" = "${zero}" ] && continue\n` +
        `  if ! git merge-base --is-ancestor "$old" "$new" 2>/dev/null; then\n    echo x >> '${count}'\n    cat <<'WORDS' >&2\n${words}\nWORDS\n    exit 1\n  fi\ndone\nexit 0\n`,
    );
    chmodSync(hook, 0o755);
  }

  /**
   * A rule that keeps pushes away from some files, as Gustwork's git gateway has for a guest team
   * (gustwork#221): refuses every push that changes something under `dir`, in `words`.
   */
  forbidChangesTo(dir: string, words: string) {
    const hook = join(this.remote, "hooks", "pre-receive");
    writeFileSync(
      hook,
      `#!/bin/sh\nwhile read old new ref; do\n  if [ -n "$(git log --format= --name-only "$new" --not --all -- '${dir}')" ]; then\n    cat <<'WORDS' >&2\n${words}\nWORDS\n    exit 1\n  fi\ndone\nexit 0\n`,
    );
    chmodSync(hook, 0o755);
  }

  /** How many pushes `forbidForcePushes` refused. */
  get refusedPushes(): number {
    const count = join(this.dir, "refused-pushes");
    return existsSync(count) ? readFileSync(count, "utf8").trim().split("\n").length : 0;
  }

  /**
   * Other people's work landing on `main`: `count` commits, each adding `<word>-<i>.txt`. One
   * `git fast-import`, not a few git processes per commit.
   */
  moveBase(count: number, word = "base") {
    const data = (text: string) => `data ${Buffer.byteLength(text)}\n${text}\n`;
    let stream = "";
    for (let i = 1; i <= count; i++) {
      stream += `commit refs/heads/main\ncommitter Sam <sam@example.com> ${1_700_000_000 + i} +0000\n${data(`${word} ${i}`)}`;
      if (i === 1) stream += "from refs/heads/main^0\n";
      stream += `M 100644 inline ${word}-${i}.txt\n${data(`${i}\n`)}\n`;
    }
    execFileSync("git", ["fast-import", "--quiet"], { cwd: this.remote, input: stream });
  }

  /**
   * "Squash and merge" on the code host: the pull request's changes land on its base as one new
   * commit, which has none of the branch's commits as a parent. With `deleteBranch` (most
   * repositories' setting) the branch goes, and pull requests based on it point at its base instead.
   */
  squashMerge(number: number, o: { deleteBranch?: boolean } = {}): string {
    this.forge.sync();
    const c = this.forge.change(number);
    const clone = this.person();
    gitIn(clone, "checkout", "-q", "-B", c.base, `origin/${c.base}`);
    gitIn(clone, "merge", "-q", "--squash", c.headSha);
    gitIn(clone, "commit", "-q", "-m", `${c.title} (#${number})`);
    gitIn(clone, "push", "-q", "origin", c.base);
    c.state = "merged";
    if (o.deleteBranch ?? true) {
      this.git("update-ref", "-d", `refs/heads/${c.head}`);
      for (const above of this.forge.changes) if (above.state === "open" && above.base === c.head) above.base = c.base;
    }
    return gitIn(clone, "rev-parse", "HEAD");
  }

  /**
   * Runs a shipped blueprint in a fresh sandbox against the remote, as a worker does for each run:
   * nothing but the remote and the code host carries over from an earlier run.
   */
  async run(blueprint: string, inputs: Partial<RunInputs>, agent: Agent = () => {}, o: RunOptions = {}) {
    const bp = (await shipped).get(blueprint);
    if (!bp) throw new Error(`no shipped blueprint named ${blueprint}`);
    const dir = join(this.dir, `sandbox-${++this.sandboxes}`);
    mkdirSync(dir);
    const repo = join(dir, "repo");
    const forge = this.forge;
    // Runs every command for real, with the sandbox's repo path pointed at the temp dir.
    const sandbox: Sandbox = {
      id: "local",
      async exec(cmd, x) {
        // The host's refs for pull requests are current whenever git asks for one.
        if (cmd.includes("refs/pull/")) forge.sync();
        const r = spawnSync("sh", ["-c", cmd.replaceAll(REPO_DIR, repo)], {
          cwd: x?.cwd?.replace(REPO_DIR, repo) ?? dir,
          encoding: "utf8",
          input: x?.stdin,
          env: { ...process.env, ...x?.env, GIT_TERMINAL_PROMPT: "0" },
          // This call holds the whole test file, so a command that never ends would hang it rather than fail it.
          timeout: 45_000,
        });
        if (/\bgit push\b/.test(cmd)) forge.sync();
        return { exitCode: r.status ?? 1, stdout: r.stdout, stderr: r.stderr };
      },
      async readFile(path) {
        return readFileSync(path.replace(REPO_DIR, repo), "utf8");
      },
      async writeFile(path, content) {
        writeFileSync(path.replace(REPO_DIR, repo), content);
      },
      async destroy() {},
    };
    const write = (file: string, content: string) => {
      mkdirSync(dirname(join(repo, file)), { recursive: true });
      writeFileSync(join(repo, file), content);
    };
    /** The diff each reviewer was shown. */
    const asked: string[] = [];
    let turns = 0;
    /** The time limit each agent got, in milliseconds. */
    const timeouts: (number | undefined)[] = [];
    const deps: EngineDeps = {
      sandboxes: { create: async () => sandbox },
      harness: {
        name: "scripted-agent",
        async run(_sandbox, call) {
          timeouts.push(call.timeoutMs);
          const ended = agent({ n: ++turns, prompt: call.prompt, repo, write, ask: (question) => write(QUESTION_FILE, `${question}\n`), git: (...args) => gitIn(repo, ...args) });
          return { exitCode: 0, stdout: "done", stderr: "", ...(ended || undefined) };
        },
      },
      origin: () => o.origin ?? { url: this.url },
      forge,
      tools: { open: async () => ({ servers: [], pending: () => [], close: () => {} }) },
      chat: {
        complete: async ({ system, user }) => {
          if (system.startsWith(FOLLOW_UP_SYSTEM)) return o.followUp ? o.followUp(user) : '{"fixed": []}';
          asked.push(user);
          return o.review ? o.review(user) : findingsOn(filesIn(user));
        },
      },
      prompts: o.prompts ?? (async (ref) => ref),
      budgetGate: o.budgetGate,
      clock: o.clock ?? { sleep: async () => {}, now: () => 0 },
      halt: o.halt,
      signCommit: o.signCommit,
    };
    const events: RunEvent[] = [];
    const result = await runBlueprint(bp, { repo: "acme/demo", base: "main", ...inputs }, model, deps, (e) => void events.push(e), o.control);
    return { result, events, asked, repo, stack: stackOf(events), turns, timeouts };
  }
}
