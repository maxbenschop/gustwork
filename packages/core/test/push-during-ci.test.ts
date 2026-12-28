import { execFileSync, spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import { loadBlueprints, REPO_DIR, runBlueprint, type EngineDeps, type ModelAccess, type RunEvent, type Sandbox } from "../src/index";

/**
 * The shipped implement-plan blueprint against real git, with a person pushing to the agent's
 * branch from another clone while CI runs (#173). A bare repository stands in for the remote;
 * only the forge, the agent and the reviewers are fakes.
 */

const model: ModelAccess = { model: "test-model", protocol: "openai", baseUrl: "http://llm", apiKey: "k" };
const blueprints = fileURLToPath(new URL("../../../blueprints", import.meta.url));
const git = (cwd: string, ...args: string[]) => execFileSync("git", ["-c", "user.name=Sam", "-c", "user.email=sam@example.com", ...args], { cwd, encoding: "utf8" }).trim();
const branch = "gustwork/my-plan-abc123";

const dirs: string[] = [];
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

/**
 * A run whose first CI poll fails, right after a person pushed `theirs` to the branch.
 * The agent writes `app.txt` first, then `fix` when asked to fix CI.
 */
function setup(o: { theirs: { file: string; content: string }; fix: { file: string; content: string }; cancelled?: boolean }) {
  const dir = mkdtempSync(join(tmpdir(), "gustwork-push-"));
  dirs.push(dir);
  const remote = join(dir, "remote.git");
  const seed = join(dir, "seed");
  const repo = join(dir, "repo");
  const person = join(dir, "person");
  execFileSync("git", ["init", "-q", "--bare", "-b", "main", remote]);
  execFileSync("git", ["init", "-q", "-b", "main", seed]);
  writeFileSync(join(seed, "README.md"), "demo\n");
  git(seed, "add", "-A");
  git(seed, "commit", "-q", "-m", "init");
  git(seed, "push", "-q", remote, "main");

  // Runs every command for real, with the sandbox's repo path pointed at the temp dir.
  const sandbox: Sandbox = {
    id: "local",
    async exec(cmd, x) {
      const r = spawnSync("sh", ["-c", cmd.replaceAll(REPO_DIR, repo)], {
        cwd: x?.cwd?.replace(REPO_DIR, repo) ?? dir,
        encoding: "utf8",
        input: x?.stdin,
        env: { ...process.env, ...x?.env, GIT_TERMINAL_PROMPT: "0" },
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

  let agentRuns = 0;
  let polls = 0;
  /** The commits CI was asked about. */
  const judged: string[] = [];
  const deps: EngineDeps = {
    sandboxes: { create: async () => sandbox },
    harness: {
      name: "fake-agent",
      async run() {
        const w = ++agentRuns === 1 ? { file: "app.txt", content: "one\ntwo\nthree\n" } : o.fix;
        writeFileSync(join(repo, w.file), w.content);
        return { exitCode: 0, stdout: "done", stderr: "" };
      },
    },
    origin: () => ({ url: remote }),
    forge: {
      reviewThreads: async () => [],
      replyToReviewThread: async () => {},
      gitRemote: async () => ({ url: remote, headers: {} }),
      openPullRequest: async () => ({ number: 1, url: "https://example.com/pr/1" }),
      ciStatus: async ({ ref }) => {
        judged.push(ref);
        if (++polls > 1) return { state: "success", failures: "", checks: { passed: 1, total: 1 } };
        // "Apply suggestion" on the code host, while CI runs on the agent's commit.
        execFileSync("git", ["clone", "-q", "--branch", branch, remote, person]);
        writeFileSync(join(person, o.theirs.file), o.theirs.content);
        git(person, "add", "-A");
        git(person, "commit", "-q", "-m", "Apply suggestion");
        git(person, "push", "-q", "origin", branch);
        return { state: "failure", failures: "test: expected four lines", checks: { passed: 0, total: 1 }, ...(o.cancelled ? { cancelled: true } : {}) };
      },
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
    chat: { complete: async () => JSON.stringify({ summary: "Looked at it.", findings: [] }) },
    prompts: async (ref) => ref,
    clock: { sleep: async () => {}, now: () => 0 },
  };
  return { remote, repo, deps, judged, agentRuns: () => agentRuns };
}

const run = async (deps: EngineDeps) => {
  const bp = (await loadBlueprints(blueprints)).get("implement-plan")!;
  const events: RunEvent[] = [];
  const res = await runBlueprint(bp, { repo: "acme/demo", base: "main", branch, plan: "# Plan\n\nAdd app.txt." }, model, deps, (e) => void events.push(e));
  return { res, events };
};

describe("a push to the agent's branch while CI runs", () => {
  it("keeps the person's commit and lands the CI fix on top of it", async () => {
    const { remote, deps, judged } = setup({ theirs: { file: "notes.txt", content: "from Sam\n" }, fix: { file: "app.txt", content: "one\ntwo\nthree\nfour\n" } });
    const { res, events } = await run(deps);
    expect(res.error).toBeUndefined();
    expect(res.status).toBe("succeeded");
    expect(git(remote, "log", "--format=%s", branch)).toBe("gustwork: fix CI (round 1)\nApply suggestion\ngustwork: implement plan\ninit");
    expect(git(remote, "show", `${branch}:notes.txt`)).toBe("from Sam");
    expect(git(remote, "show", `${branch}:app.txt`)).toBe("one\ntwo\nthree\nfour");
    // The second CI round judges the commit that was pushed, the one on top of the person's.
    expect(judged[1]).toBe(git(remote, "rev-parse", branch));
    expect(events.some((e) => e.type === "log" && e.message.includes("Someone pushed to") && e.message.includes("Apply suggestion"))).toBe(true);
  });

  it("judges the person's commit when their push cancelled CI on the run's own, without asking for a fix", async () => {
    const { remote, deps, judged, agentRuns } = setup({ theirs: { file: "notes.txt", content: "from Sam\n" }, fix: { file: "app.txt", content: "not asked for\n" }, cancelled: true });
    const { res, events } = await run(deps);
    expect(res.status).toBe("succeeded");
    expect(agentRuns()).toBe(1);
    expect(git(remote, "log", "--format=%s", branch)).toBe("Apply suggestion\ngustwork: implement plan\ninit");
    expect(judged).toEqual([git(remote, "rev-parse", `${branch}~1`), git(remote, "rev-parse", branch)]);
    expect(events.some((e) => e.type === "log" && e.message.includes("was cancelled because"))).toBe(true);
  });

  it("stops as needs-you when the fix does not apply on top of the person's commit", async () => {
    const { remote, repo, deps } = setup({ theirs: { file: "app.txt", content: "one\ntwo\nthree, says Sam\n" }, fix: { file: "app.txt", content: "one\ntwo\nthree and four\n" } });
    const { res } = await run(deps);
    expect(res.status).toBe("needs_human");
    expect(res.error).toContain(`Someone pushed to the branch ${branch}`);
    expect(res.error).toContain("Apply suggestion (Sam)");
    // The person's commit is still the branch's tip, and the agent's fix is still in the clone, with no rebase left open.
    expect(git(remote, "log", "--format=%s", branch)).toBe("Apply suggestion\ngustwork: implement plan\ninit");
    expect(git(repo, "log", "-1", "--format=%s")).toBe("gustwork: fix CI (round 1)");
    expect(git(repo, "status", "--porcelain", "--untracked-files=no")).toBe("");
  });
});
