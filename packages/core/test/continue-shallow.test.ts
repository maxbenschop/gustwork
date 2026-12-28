import { execFileSync, spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import { loadBlueprints, QUESTION_FILE, REPO_DIR, runBlueprint, type EngineDeps, type ModelAccess, type RunEvent, type Sandbox } from "../src/index";

/**
 * A run that continues a branch after the base moved on by more commits than the shallow clone
 * holds (#174). A bare repository stands in for the remote, reached over `file://` so that clones
 * and fetches are really shallow (git ignores `--depth` for a plain path). Only the forge, the
 * agent and the reviewers are fakes.
 */

const model: ModelAccess = { model: "test-model", protocol: "openai", baseUrl: "http://llm", apiKey: "k" };
const blueprints = fileURLToPath(new URL("../../../blueprints", import.meta.url));
const git = (cwd: string, ...args: string[]) => execFileSync("git", ["-c", "user.name=Sam", "-c", "user.email=sam@example.com", ...args], { cwd, encoding: "utf8" }).trim();

const dirs: string[] = [];
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

const tmp = () => {
  const dir = mkdtempSync(join(tmpdir(), "gustwork-shallow-"));
  dirs.push(dir);
  return dir;
};

/** A bare remote with one commit on `main`. */
function remoteRepo() {
  const dir = tmp();
  const remote = join(dir, "remote.git");
  const seed = join(dir, "seed");
  execFileSync("git", ["init", "-q", "--bare", "-b", "main", remote]);
  execFileSync("git", ["init", "-q", "-b", "main", seed]);
  writeFileSync(join(seed, "README.md"), "demo\n");
  git(seed, "add", "-A");
  git(seed, "commit", "-q", "-m", "init");
  git(seed, "push", "-q", remote, "main");
  return { remote, seed };
}

/**
 * `count` commits on `branch` in `repo`, each adding `<word>-<i>.txt`; the branch starts at `main` when it is new.
 * One `git fast-import` instead of a few git processes per commit: these tests need well over a hundred commits,
 * and that many spawns took them past their timeout when the whole repo's tests ran at once.
 */
function commits(repo: string, branch: string, count: number, word: string) {
  const data = (text: string) => `data ${Buffer.byteLength(text)}\n${text}\n`;
  const exists = spawnSync("git", ["rev-parse", "-q", "--verify", `refs/heads/${branch}`], { cwd: repo }).status === 0;
  let stream = "";
  for (let i = 1; i <= count; i++) {
    stream += `commit refs/heads/${branch}\ncommitter Sam <sam@example.com> ${1_700_000_000 + i} +0000\n${data(`${word} ${i}`)}`;
    if (i === 1) stream += `from refs/heads/${exists ? branch : "main"}^0\n`;
    stream += `M 100644 inline ${word}-${i}.txt\n${data(`${i}\n`)}\n`;
  }
  execFileSync("git", ["fast-import", "--quiet"], { cwd: repo, input: stream });
}

/** Other people's work landing on `main`: `count` commits, each with its own file. */
function moveBase({ remote, seed }: { remote: string; seed: string }, count: number, word = "base") {
  commits(seed, "main", count, word);
  git(seed, "push", "-q", remote, "main");
}

/** Two full engine runs against real git each: well under this alone, but slow when every package's tests run at once. */
const TIMEOUT = 60_000;

/** A fresh sandbox against `remote`. `agent` is what the agent does in the clone each time it runs. */
function setup(remote: string, agent: (repo: string, run: number) => void, o: { failReview?: boolean; beforeDeepen?: () => void } = {}) {
  const dir = tmp();
  const repo = join(dir, "repo");
  const url = pathToFileURL(remote).href;
  // Runs every command for real, with the sandbox's repo path pointed at the temp dir.
  /** Where `origin/main` pointed in the sandbox right after each fetch for more history. */
  const baseAfterDeepen: string[] = [];
  const sandbox: Sandbox = {
    id: "local",
    async exec(cmd, x) {
      const deepens = cmd.includes("--deepen=") || cmd.includes("--unshallow");
      if (deepens) o.beforeDeepen?.();
      const r = spawnSync("sh", ["-c", cmd.replaceAll(REPO_DIR, repo)], {
        cwd: x?.cwd?.replace(REPO_DIR, repo) ?? dir,
        encoding: "utf8",
        input: x?.stdin,
        env: { ...process.env, ...x?.env, GIT_TERMINAL_PROMPT: "0" },
      });
      if (deepens) baseAfterDeepen.push(git(repo, "rev-parse", "origin/main"));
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
  /** The diff each reviewer was shown. */
  const asked: string[] = [];
  let agentRuns = 0;
  let prs = 0;
  const deps: EngineDeps = {
    sandboxes: { create: async () => sandbox },
    harness: {
      name: "fake-agent",
      async run() {
        agent(repo, ++agentRuns);
        return { exitCode: 0, stdout: "done", stderr: "" };
      },
    },
    origin: () => ({ url }),
    forge: {
      reviewThreads: async () => [],
      replyToReviewThread: async () => {},
      gitRemote: async () => ({ url, headers: {} }),
      openPullRequest: async () => ({ number: ++prs, url: `https://example.com/pr/${prs}` }),
      ciStatus: async () => ({ state: "success", failures: "", checks: { passed: 1, total: 1 } }),
      postReview: async () => {},
      pullRequestStatus: async () => ({ state: "open", review: { state: "none", by: [] }, additions: 0, deletions: 0, base: "main", mergeable: "clean", headSha: "x" }),
      findPullRequest: async () => undefined,
      updatePullRequestBase: async () => {},
      setDraft: async () => {},
      closePullRequest: async () => {},
      deleteBranch: async () => false,
      readFiles: async () => [],
      requestReviewers: async ({ reviewers }) => ({ requested: reviewers, problems: [] }),
      reviewHistory: async () => [],
      pullRequest: async () => {
        throw new Error("not used");
      },
    },
    tools: { open: async () => ({ servers: [], pending: () => [], close: () => {} }) },
    chat: {
      complete: async ({ user }) => {
        asked.push(user);
        if (o.failReview) throw new Error("reviewer unavailable");
        return JSON.stringify({ summary: "Looked at it.", findings: [] });
      },
    },
    prompts: async (ref) => ref,
    clock: { sleep: async () => {}, now: () => 0 },
  };
  return { repo, deps, asked, baseAfterDeepen };
}

const facts = (events: RunEvent[]) => events.flatMap((e) => (e.type === "pr.facts" ? [e] : []));
const deepened = (events: RunEvent[]) => events.some((e) => e.type === "log" && e.message.includes("Fetched more history"));

describe("continuing a branch after the base moved past the shallow clone's depth", () => {
  it("reviews the PR of a run continued after 60 base commits", async () => {
    const bp = (await loadBlueprints(blueprints)).get("implement-plan")!;
    const inputs = { repo: "acme/demo", base: "main", branch: "gustwork/my-plan-abc123", plan: "# Plan\n\nAdd app.txt." };
    const origin = remoteRepo();

    // Run 1 pushes its work and stops on a question.
    const first = setup(origin.remote, (repo) => {
      writeFileSync(join(repo, "app.txt"), "one\n");
      mkdirSync(join(repo, ".gustwork"), { recursive: true });
      writeFileSync(join(repo, QUESTION_FILE), "Which colour?\n");
    });
    const one = await runBlueprint(bp, inputs, model, first.deps, () => {});
    expect(one.status).toBe("needs_human");
    expect(git(origin.remote, "log", "--format=%s", inputs.branch)).toBe("gustwork: work in progress before question\ninit");

    moveBase(origin, 60);
    const cloned = git(origin.remote, "rev-parse", "main");

    // Run 2 continues the branch in a fresh sandbox. Someone pushes to main between its clone and its fetch for more history.
    const again = setup(origin.remote, (repo) => writeFileSync(join(repo, "more.txt"), "two\nthree\n"), {
      beforeDeepen: () => moveBase(origin, 1, "base-late"),
    });
    const events: RunEvent[] = [];
    const two = await runBlueprint(bp, inputs, model, again.deps, (e) => void events.push(e));
    expect(two.error).toBeUndefined();
    expect(two.status).toBe("succeeded");
    expect(deepened(events)).toBe(true);
    // The review inbox gets the PR's own size and files, none of the base's.
    expect(facts(events)).toMatchObject([{ additions: 3, deletions: 0, files: ["app.txt", "more.txt"] }]);
    // Each reviewer saw the branch's two files and nothing that landed on main meanwhile.
    expect(again.asked).toHaveLength(3);
    for (const diff of again.asked) {
      expect(diff).toContain("app.txt");
      expect(diff).toContain("more.txt");
      expect(diff).not.toContain("base-");
    }
    // Fetching more history did not move the base under the run: it still compared against the one it cloned,
    // though main had moved on the remote by then.
    expect(again.baseAfterDeepen.length).toBeGreaterThan(0);
    expect(new Set(again.baseAfterDeepen)).toEqual(new Set([cloned]));
    expect(git(origin.remote, "rev-parse", "main")).not.toBe(cloned);
  }, TIMEOUT);

  it("finds the merge base of a branch with more commits of its own than the fetch's depth", async () => {
    const bp = (await loadBlueprints(blueprints)).get("implement-plan")!;
    const inputs = { repo: "acme/demo", base: "main", branch: "gustwork/long-branch", plan: "# Plan\n\nAdd app.txt." };
    const origin = remoteRepo();
    // A person worked on the branch for a while: 70 commits, more than the 50 a continued run fetches.
    commits(origin.seed, inputs.branch, 70, "work");
    git(origin.seed, "push", "-q", origin.remote, inputs.branch);
    moveBase(origin, 60);

    const { deps, asked } = setup(origin.remote, (repo) => writeFileSync(join(repo, "app.txt"), "one\n"));
    const events: RunEvent[] = [];
    const res = await runBlueprint(bp, inputs, model, deps, (e) => void events.push(e));
    expect(res.error).toBeUndefined();
    expect(res.status).toBe("succeeded");
    // The PR is the branch's 70 files and the run's one.
    expect(facts(events)).toMatchObject([{ additions: 71 }]);
    expect(facts(events)[0]!.files).toHaveLength(71);
    expect(facts(events)[0]!.files).toContain("app.txt");
    expect(asked[0]).not.toContain("base-");
  }, TIMEOUT);

  it("reviews a stack's first PR when its step is retried after 60 base commits", async () => {
    const bp = (await loadBlueprints(blueprints)).get("implement-stack")!;
    const plan = "# Plan\n\n## PR stack\n\n### PR 1: Add the first file\n- one.txt\n";
    const inputs = { repo: "acme/demo", base: "main", branch: "gustwork/stack-abc123", plan };
    const origin = remoteRepo();

    // Run 1 fails at the review, as a reviewer outage would.
    const first = setup(origin.remote, (repo) => writeFileSync(join(repo, "one.txt"), "one\n"), { failReview: true });
    const before: RunEvent[] = [];
    await runBlueprint(bp, inputs, model, first.deps, (e) => void before.push(e));
    // What the worker passes on "Retry step": each PR's last state.
    const stack = [...new Map(before.flatMap((e) => (e.type === "stack.item" ? [[e.number, e] as const] : []))).values()].map(({ type: _, ...item }) => item);
    expect(stack.map((x) => x.state)).toEqual(["failed"]);

    moveBase(origin, 60);

    const again = setup(origin.remote, (repo) => writeFileSync(join(repo, "two.txt"), "two\n"));
    const events: RunEvent[] = [];
    const res = await runBlueprint(bp, { ...inputs, stack }, model, again.deps, (e) => void events.push(e));
    expect(res.error).toBeUndefined();
    expect(res.status).toBe("succeeded");
    expect(deepened(events)).toBe(true);
    expect(facts(events)).toMatchObject([{ additions: 2, deletions: 0, files: ["one.txt", "two.txt"] }]);
    for (const diff of again.asked) expect(diff).not.toContain("base-");
  }, TIMEOUT);
});
