import { execFileSync, spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import { loadBlueprints, MERGEABLE_EVERY_POLLS, REPO_DIR, runBlueprint, type EngineDeps, type Mergeable, type ModelAccess, type RunEvent, type Sandbox } from "../src/index";

/**
 * The shipped implement-plan blueprint against real git, with the base moving while CI is pending
 * (#177). A bare repository stands in for the remote; the forge answers "conflicting" the way a
 * code host does once the base has a commit the pull request doesn't merge with, and reports no
 * CI result until the branch's head changes: a conflicting pull request gets no CI on GitHub.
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
 * A run whose agent writes `app.txt` and `notes.txt`. On the first CI poll somebody lands `theirs`
 * on main, and from then on the code host says `mergeable` about the pull request until its head moves.
 */
function setup(o: {
  theirs: Record<string, string>;
  mergeable: Mergeable;
  seed?: Record<string, string>;
  /** True for a command the remote doesn't answer, given how often CI was polled so far. */
  unreachable?: (cmd: string, polls: number) => boolean;
  /** Lands on main at this CI poll: the base moving a second time. */
  later?: { atPoll: number; files: Record<string, string> };
  /** The host goes on saying `mergeable` about every head, not just the agent's commit. */
  slowHost?: boolean;
}) {
  const dir = mkdtempSync(join(tmpdir(), "gustwork-base-"));
  dirs.push(dir);
  const remote = join(dir, "remote.git");
  const seed = join(dir, "seed");
  const repo = join(dir, "repo");
  const person = join(dir, "person");
  execFileSync("git", ["init", "-q", "--bare", "-b", "main", remote]);
  execFileSync("git", ["init", "-q", "-b", "main", seed]);
  writeFileSync(join(seed, "README.md"), "demo\n");
  for (const [file, content] of Object.entries(o.seed ?? {})) writeFileSync(join(seed, file), content);
  git(seed, "add", "-A");
  git(seed, "commit", "-q", "-m", "init");
  git(seed, "push", "-q", remote, "main");

  // Runs every command for real, with the sandbox's repo path pointed at the temp dir.
  const sandbox: Sandbox = {
    id: "local",
    async exec(cmd, x) {
      if (o.unreachable?.(cmd, polls)) return { exitCode: 128, stdout: "", stderr: "fatal: unable to access the remote: Could not resolve host" };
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

  let polls = 0;
  let asked = 0;
  let agentRuns = 0;
  /** The agent's commit: what CI never reports on, as on a pull request that conflicts. */
  let first = "";
  /** The commits CI was asked about. */
  const judged: string[] = [];
  let now = 0;
  const deps: EngineDeps = {
    sandboxes: { create: async () => sandbox },
    harness: {
      name: "fake-agent",
      async run() {
        agentRuns++;
        writeFileSync(join(repo, "app.txt"), "one\ntwo\nthree\n");
        writeFileSync(join(repo, "notes.txt"), "from the agent\n");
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
        if (++polls === 1) {
          first = ref;
          // Somebody else's pull request merges into main while CI is still to start.
          execFileSync("git", ["clone", "-q", remote, person]);
          for (const [file, content] of Object.entries(o.theirs)) writeFileSync(join(person, file), content);
          git(person, "add", "-A");
          git(person, "commit", "-q", "-m", "Land something else");
          git(person, "push", "-q", "origin", "main");
        }
        if (o.later && polls === o.later.atPoll) {
          git(person, "pull", "-q", "origin", "main");
          for (const [file, content] of Object.entries(o.later.files)) writeFileSync(join(person, file), content);
          git(person, "add", "-A");
          git(person, "commit", "-q", "-m", "Land one more");
          git(person, "push", "-q", "origin", "main");
        }
        if (o.later && polls <= o.later.atPoll + MERGEABLE_EVERY_POLLS) return { state: "pending", failures: "" };
        return ref === first ? { state: "pending", failures: "" } : { state: "success", failures: "", checks: { passed: 1, total: 1 } };
      },
      postReview: async () => {},
      pullRequestStatus: async () => {
        asked++;
        const head = git(remote, "rev-parse", branch);
        // The host has seen the base move by the second time it is asked.
        return { state: "open", review: { state: "none", by: [] }, additions: 0, deletions: 0, base: "main", mergeable: asked > 1 && (o.slowHost || head === first) ? o.mergeable : "clean", headSha: head };
      },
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
    // Each wait between polls takes as long as it says, so the CI timeout is real.
    clock: { sleep: async (ms) => void (now += ms), now: () => now },
  };
  return { remote, repo, deps, judged, polls: () => polls, agentRuns: () => agentRuns };
}

const run = async (deps: EngineDeps) => {
  const bp = (await loadBlueprints(blueprints)).get("implement-plan")!;
  const events: RunEvent[] = [];
  const res = await runBlueprint(bp, { repo: "acme/demo", base: "main", branch, plan: "# Plan\n\nAdd app.txt." }, model, deps, (e) => void events.push(e));
  return { res, events };
};

describe("the base moves while CI is pending", () => {
  it("stops as needs-you within a few polls, naming the files, when the pull request conflicts", async () => {
    const { remote, repo, deps, polls } = setup({ theirs: { "app.txt": "something else\n", "notes.txt": "from Sam\n", "other.txt": "fine\n" }, mergeable: "conflicting" });
    const { res } = await run(deps);
    expect(res.status).toBe("needs_human");
    expect(res.error).toContain("This PR conflicts with `main`: 2 files were changed on both sides");
    expect(res.error).toContain("Conflicting files:\n- app.txt\n- notes.txt");
    expect(res.error).not.toContain("other.txt");
    expect(res.error).not.toContain("CI did not finish");
    // Found on the second look at the pull request, not at the 45-minute timeout.
    expect(polls()).toBeLessThanOrEqual(MERGEABLE_EVERY_POLLS + 2);
    // Nothing was pushed, and no merge is left open in the clone.
    expect(git(remote, "log", "--format=%s", branch)).toBe("gustwork: implement plan\ninit");
    expect(git(repo, "log", "-1", "--format=%s")).toBe("gustwork: implement plan");
    expect(git(repo, "status", "--porcelain", "--untracked-files=no")).toBe("");
  });

  it("merges the base in and pushes when it merges without conflicts here, and CI judges the merge", async () => {
    // The host calls it a conflict; git, with the repository's own merge rules, doesn't: both sides appended to a union-merged file.
    const { remote, deps, judged, agentRuns } = setup({
      seed: { ".gitattributes": "notes.txt merge=union\n", "notes.txt": "start\n" },
      theirs: { "notes.txt": "start\nfrom Sam\n", "other.txt": "fine\n" },
      mergeable: "conflicting",
    });
    const { res, events } = await run(deps);
    expect(res.error).toBeUndefined();
    expect(res.status).toBe("succeeded");
    expect(git(remote, "log", "--first-parent", "--format=%s", branch)).toBe(`gustwork: merge main into ${branch}\ngustwork: implement plan\ninit`);
    // main's commit is in the branch now, and both sides' lines are kept.
    expect(git(remote, "merge-base", "--is-ancestor", "main", branch)).toBe("");
    expect(git(remote, "show", `${branch}:other.txt`)).toBe("fine");
    expect(git(remote, "show", `${branch}:notes.txt`)).toContain("from Sam");
    expect(git(remote, "show", `${branch}:app.txt`)).toBe("one\ntwo\nthree");
    // CI passed on the merge commit, the one that was pushed.
    expect(judged.at(-1)).toBe(git(remote, "rev-parse", branch));
    expect(events.some((e) => e.type === "log" && e.message.includes("Merged main into") && e.message.includes("CI starts again"))).toBe(true);
    // The agent wasn't asked to fix anything.
    expect(agentRuns()).toBe(1);
  });

  it("tries again at the next check when the base couldn't be fetched, instead of waiting out the CI timeout", async () => {
    let failed = 0;
    const { deps, polls } = setup({
      theirs: { "app.txt": "something else\n" },
      mergeable: "conflicting",
      unreachable: (cmd, n) => n > 0 && cmd.includes("git fetch") && cmd.includes("refs/remotes/origin/main") && failed++ === 0,
    });
    const { res, events } = await run(deps);
    expect(failed).toBeGreaterThan(1);
    expect(events.some((e) => e.type === "log" && e.message.includes("main couldn't be fetched"))).toBe(true);
    expect(res.status).toBe("needs_human");
    expect(res.error).toContain("Conflicting files:\n- app.txt");
    expect(res.error).not.toContain("CI did not finish");
    // One check later than without the failed fetch.
    expect(polls()).toBeLessThanOrEqual(2 * MERGEABLE_EVERY_POLLS + 2);
  });

  it("keeps the run going when the git remote doesn't answer during the conflict check", async () => {
    let failed = 0;
    const { deps, polls } = setup({
      theirs: { "app.txt": "something else\n" },
      mergeable: "conflicting",
      unreachable: (cmd, n) => n > 0 && cmd.includes("git ls-remote") && failed++ === 0,
    });
    const { res, events } = await run(deps);
    expect(failed).toBeGreaterThan(1);
    expect(events.some((e) => e.type === "log" && e.message.includes("couldn't be read from the remote"))).toBe(true);
    // Not a failed run: the conflict is still found, at the next check.
    expect(res.status).toBe("needs_human");
    expect(res.error).toContain("Conflicting files:\n- app.txt");
    expect(polls()).toBeLessThanOrEqual(2 * MERGEABLE_EVERY_POLLS + 2);
  });

  it("finds a conflict with a base that moved again after its merge was pushed", async () => {
    // First move: merges cleanly here (union-merged notes), and is pushed. Second move: a real conflict with app.txt.
    const { remote, deps } = setup({
      seed: { ".gitattributes": "notes.txt merge=union\n", "notes.txt": "start\n" },
      theirs: { "notes.txt": "start\nfrom Sam\n" },
      mergeable: "conflicting",
      slowHost: true,
      later: { atPoll: MERGEABLE_EVERY_POLLS + 3, files: { "app.txt": "something else\n" } },
    });
    const { res } = await run(deps);
    expect(res.status).toBe("needs_human");
    expect(res.error).toContain("Conflicting files:\n- app.txt");
    expect(res.error).not.toContain("CI did not finish");
    // The first merge stays pushed; the second was not.
    expect(git(remote, "log", "--first-parent", "--format=%s", branch)).toBe(`gustwork: merge main into ${branch}\ngustwork: implement plan\ninit`);
  });

  it("leaves a pull request alone that the host doesn't call conflicting, however far the base moved", async () => {
    const { remote, deps } = setup({ theirs: { "other.txt": "fine\n" }, mergeable: "unknown" });
    const { res } = await run(deps);
    expect(res.status).toBe("needs_human");
    expect(res.error).toContain("CI did not finish within");
    expect(git(remote, "log", "--format=%s", branch)).toBe("gustwork: implement plan\ninit");
  });
});
