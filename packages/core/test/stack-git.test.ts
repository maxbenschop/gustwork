import { execFileSync, spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import { loadBlueprints, REPO_DIR, runBlueprint, type EngineDeps, type ModelAccess, type RunEvent, type Sandbox } from "../src/index";

/**
 * The shipped implement-stack blueprint against real git: a bare repository stands in for the
 * remote, a temp dir for the sandbox's clone. Only the forge, the agent and the reviewers are fakes.
 */

const model: ModelAccess = { model: "test-model", protocol: "openai", baseUrl: "http://llm", apiKey: "k" };
const blueprints = fileURLToPath(new URL("../../../blueprints", import.meta.url));
const git = (cwd: string, ...args: string[]) => execFileSync("git", args, { cwd, encoding: "utf8" }).trim();

const plan = `# Plan

## PR stack

### PR 1: Add the first file
- one.txt

### PR 2: Add the second file
- two.txt

### PR 3: Add the third file
- three.txt
`;

/** Every reviewer flags line 1 of each file the agent may have written; only lines in the reviewed diff may become line comments. */
const findings = JSON.stringify({
  summary: "Looked at it.",
  findings: [1, 2, 3].map((n) => ({ file: `file-${n}.txt`, line: 1, severity: "should_fix", title: `About file ${n}`, explanation: "A note." })),
});

const dirs: string[] = [];
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

/** Open PRs on the fake forge, by head branch: they outlive a sandbox, like the remote does. */
type Prs = Map<string, { number: number; url: string; base: string }>;

/** A fresh sandbox; pass an earlier one's remote and PRs to run again against them. */
function setup(existing?: { remote: string; prs: Prs }, o: { failReview?: (diff: string) => boolean } = {}) {
  const dir = mkdtempSync(join(tmpdir(), "gustwork-stack-"));
  dirs.push(dir);
  const remote = existing?.remote ?? join(dir, "remote.git");
  const prs: Prs = existing?.prs ?? new Map();
  const seed = join(dir, "seed");
  const repo = join(dir, "repo");
  if (!existing) {
    execFileSync("git", ["init", "-q", "--bare", "-b", "main", remote]);
    execFileSync("git", ["init", "-q", "-b", "main", seed]);
    writeFileSync(join(seed, "README.md"), "demo\n");
    git(seed, "add", "-A");
    git(seed, "-c", "user.name=t", "-c", "user.email=t@t", "commit", "-q", "-m", "init");
    git(seed, "push", "-q", remote, "main");
  }

  // Runs every command for real, with the sandbox's repo path pointed at the temp dir.
  const sandbox: Sandbox = {
    id: "local",
    async exec(cmd, o) {
      const r = spawnSync("sh", ["-c", cmd.replaceAll(REPO_DIR, repo)], {
        cwd: o?.cwd?.replace(REPO_DIR, repo) ?? dir,
        encoding: "utf8",
        input: o?.stdin,
        env: { ...process.env, ...o?.env, GIT_TERMINAL_PROMPT: "0" },
      });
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

  const opened: { head: string; base: string }[] = [];
  /** What each posted review said, by PR number: the files of its line comments. */
  const reviews: { pr: number; paths: string[] }[] = [];
  /** The diff each reviewer was shown. */
  const asked: string[] = [];
  let agentRuns = 0;
  const deps: EngineDeps = {
    sandboxes: { create: async () => sandbox },
    harness: {
      name: "fake-agent",
      async run() {
        agentRuns++;
        writeFileSync(join(repo, `file-${agentRuns}.txt`), `change ${agentRuns} in ${dir}\n`);
        return { exitCode: 0, stdout: "done", stderr: "" };
      },
    },
    origin: () => ({ url: remote }),
    forge: {
      reviewThreads: async () => [],
      replyToReviewThread: async () => {},
      gitRemote: async () => ({ url: remote, headers: {} }),
      openPullRequest: async (o) => {
        opened.push({ head: o.head, base: o.base });
        const pr = { number: prs.size + 1, url: `https://example.com/pr/${prs.size + 1}`, base: o.base };
        prs.set(o.head, pr);
        return pr;
      },
      ciStatus: async () => ({ state: "success", failures: "", checks: { passed: 1, total: 1 } }),
      postReview: async ({ pr, comments }) => void reviews.push({ pr, paths: [...new Set((comments ?? []).map((c) => c.path))].sort() }),
      pullRequestStatus: async () => ({ state: "open", review: { state: "none", by: [] }, additions: 0, deletions: 0, base: "main", mergeable: "clean", headSha: "x" }),
      findPullRequest: async ({ head }) => prs.get(head),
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
        if (o.failReview?.(user)) throw new Error("reviewer unavailable");
        return findings;
      },
    },
    prompts: async (ref) => ref,
    clock: { sleep: async () => {}, now: () => 0 },
  };
  return { remote, prs, deps, opened, reviews, asked };
}

describe("implement-stack against a real git remote", () => {
  it("opens and reviews each PR against the one below it", async () => {
    const bp = (await loadBlueprints(blueprints)).get("implement-stack")!;
    const { remote, deps, opened, reviews, asked } = setup();
    const res = await runBlueprint(bp, { repo: "acme/demo", base: "main", branch: "gustwork/my-plan-abc123", plan }, model, deps, () => {});

    expect(res.error).toBeUndefined();
    expect(res.status).toBe("succeeded");
    expect(opened).toEqual([
      { head: "gustwork/my-plan-abc123/pr-1", base: "main" },
      { head: "gustwork/my-plan-abc123/pr-2", base: "gustwork/my-plan-abc123/pr-1" },
      { head: "gustwork/my-plan-abc123/pr-3", base: "gustwork/my-plan-abc123/pr-2" },
    ]);
    // PR 3 holds the commits of the PRs below it and its own on top.
    expect(git(remote, "log", "--format=%s", "gustwork/my-plan-abc123/pr-3")).toBe(
      "gustwork: PR 3 Add the third file\ngustwork: PR 2 Add the second file\ngustwork: PR 1 Add the first file\ninit",
    );
    // Each PR is reviewed on its own changes only: the reviewers see one file, and line comments land only there.
    expect(reviews).toEqual([
      { pr: 1, paths: ["file-1.txt"] },
      { pr: 2, paths: ["file-2.txt"] },
      { pr: 3, paths: ["file-3.txt"] },
    ]);
    const shown = (n: number) => asked.filter((u) => u.includes(`file-${n}.txt`));
    for (const n of [1, 2, 3]) expect(shown(n)).toHaveLength(3); // three reviewers, one PR each
  });

  it("still opens PR 1 when an older blueprint also creates a branch named after the run", async () => {
    const shipped = (await loadBlueprints(blueprints)).get("implement-stack")!;
    const bp = { ...shipped, steps: shipped.steps.map((s) => (s.kind === "clone" ? { ...s, createBranch: true } : s)) };
    const { deps, opened } = setup();
    const res = await runBlueprint(bp, { repo: "acme/demo", base: "main", branch: "gustwork/old", plan }, model, deps, () => {});
    expect(res.error ?? "").not.toContain("cannot lock ref");
    expect(opened[0]).toEqual({ head: "gustwork/old/pr-1", base: "main" });
  });

  it("continues a stack on the branches the last run pushed", async () => {
    const bp = (await loadBlueprints(blueprints)).get("implement-stack")!;
    const run = { repo: "acme/demo", base: "main", branch: "gustwork/again", plan };
    // The first run fails at PR 2's review, as a reviewer outage would.
    const first = setup(undefined, { failReview: (diff) => diff.includes("file-2.txt") });
    const events: RunEvent[] = [];
    await runBlueprint(bp, run, model, first.deps, (e) => void events.push(e));
    // What the worker passes on "Retry step": each PR's last state.
    const stack = [...new Map(events.flatMap((e) => (e.type === "stack.item" ? [[e.number, e] as const] : []))).values()].map(({ type: _, ...item }) => item);
    expect(stack.map((x) => x.state)).toEqual(["in_review", "failed", "waiting"]);

    const again = setup(first);
    const res = await runBlueprint(bp, { ...run, stack }, model, again.deps, () => {});
    expect(res.error).toBeUndefined();
    expect(res.status).toBe("succeeded");
    // PR 1 is kept; PR 2 is worked on again, on top of the branch it already has, and PR 3 goes on top.
    expect(again.opened).toEqual([{ head: "gustwork/again/pr-3", base: "gustwork/again/pr-2" }]);
    expect(git(first.remote, "log", "--format=%s", "gustwork/again/pr-3")).toBe(
      "gustwork: PR 3 Add the third file\ngustwork: PR 2 Add the second file\ngustwork: PR 2 Add the second file\ngustwork: PR 1 Add the first file\ninit",
    );
    // PR 2 is reviewed against PR 1's branch: only its own commits, never PR 1's file.
    expect(again.reviews.map((r) => r.pr)).toEqual([2, 3]);
  });
});
