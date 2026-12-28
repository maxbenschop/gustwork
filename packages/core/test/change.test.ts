import { execFileSync, spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import {
  changeBrief,
  changeNote,
  changeOf,
  checkPushFork,
  codeHostTerms,
  linkedReposBrief,
  loadBlueprints,
  parsePrStack,
  planLegs,
  pushForkOf,
  relatedComment,
  REPO_DIR,
  runBlueprint,
  stepRepo,
  otherRepos,
  stepsIn,
  stepsOfLeg,
  stepsOutside,
  withSteps,
  type EngineDeps,
  type ModelAccess,
  type RelatedChange,
  type RunEvent,
  type RunInputs,
  type Sandbox,
} from "../src/index";

/** gustwork#213: one change across several repositories, and a workspace that pushes to a fork. */

const plan = `# Add a field

## PR stack

### PR 1 — Serve the field
- Repository: acme/api
- api.txt

### PR 2 — Read the field
- **Repository:** \`acme/client\`
- client.txt
`;

describe("the repository a plan step names", () => {
  it("reads a Repository line however it is marked up, and nothing else", () => {
    expect(stepRepo("- Repository: acme/api\n- files")).toBe("acme/api");
    expect(stepRepo("**Repository:** `acme/platform/api`")).toBe("acme/platform/api");
    expect(stepRepo("repository: acme/api")).toBe("acme/api");
    expect(stepRepo("- What changes: the repository: acme/api")).toBeUndefined();
    expect(stepRepo("- Repository: ../../etc")).toBeUndefined();
    expect(stepRepo("- Repository: acme")).toBeUndefined();
    expect(stepRepo("- files only")).toBeUndefined();
  });

  it("splits the stack into one leg per repository, in the plan's order", () => {
    expect(planLegs(parsePrStack(plan), "acme/api", ["acme/client"])).toEqual({ legs: [{ repo: "acme/api", steps: [1] }, { repo: "acme/client", steps: [2] }] });
    // Steps that name no repository are in the plan's own, and names match whatever their case.
    const mixed = [
      { number: 1, body: "- proto" },
      { number: 2, body: "- Repository: ACME/API" },
      { number: 3, body: "- Repository: acme/client" },
      { number: 4, body: "- Repository: acme/client" },
    ];
    expect(planLegs(mixed, "acme/api", ["acme/client"])).toEqual({ legs: [{ repo: "acme/api", steps: [1, 2] }, { repo: "acme/client", steps: [3, 4] }] });
    expect(planLegs([{ number: 1, body: "- a" }], "acme/api", [])).toEqual({ legs: [{ repo: "acme/api", steps: [1] }] });
  });

  it("refuses a repository that isn't linked, and a repository whose steps are split up", () => {
    expect(planLegs(parsePrStack(plan), "acme/api", [])).toEqual({ problem: expect.stringContaining("PR 2 names the repository acme/client, which isn't linked to this workspace") });
    const split = [
      { number: 1, body: "" },
      { number: 2, body: "Repository: acme/client" },
      { number: 3, body: "" },
    ];
    expect(planLegs(split, "acme/api", ["acme/client"])).toEqual({ problem: "The steps in acme/api are split up by PR 2 in acme/client. Keep each repository's steps together in the plan: Gustwork works through one repository at a time." });
    expect(planLegs(split, "acme/api", ["acme/client"], codeHostTerms("gitlab"))).toEqual({ problem: expect.stringContaining("by MR 2 in acme/client") });
  });
});

describe("what a run of a change carries", () => {
  const legs = [
    { workspaceId: "w1", repo: "acme/api", steps: [1], branch: "gustwork/a", branchPrefix: "gustwork/", environmentId: null },
    { workspaceId: "w2", repo: "acme/client", steps: [2], branch: "gustwork/b", branchPrefix: "gustwork/", environmentId: "e1" },
  ];

  it("reads the change from stored inputs, and nothing malformed", () => {
    expect(changeOf({ change: { id: "c", leg: 1, legs, home: "acme/api" } })).toEqual({ id: "c", leg: 1, legs, home: "acme/api" });
    expect(changeOf({ change: { id: "c", leg: 1, legs } })).toBeUndefined();
    expect(changeOf({ plan: "x" })).toBeUndefined();
    expect(changeOf({ change: { id: "c", leg: 2, legs, home: "acme/api" } })).toBeUndefined();
    expect(changeOf({ change: { id: "c", leg: 0, legs: [{ ...legs[0], steps: ["1"] }], home: "acme/api" } })).toBeUndefined();
    expect(changeOf(null)).toBeUndefined();
  });

  it("gives a leg only the new steps of its own repository when the plan grows", () => {
    const added = [
      { number: 3, body: "- more api" },
      { number: 4, body: "- Repository: acme/client" },
    ];
    const change = { id: "c", leg: 0, legs, home: "acme/api" };
    expect(stepsOfLeg(undefined, added)).toEqual(added);
    expect(stepsOfLeg(change, added).map((s) => s.number)).toEqual([3]);
    expect(stepsOfLeg({ ...change, leg: 1 }, added).map((s) => s.number)).toEqual([4]);
    expect(withSteps(change, [3]).legs.map((l) => l.steps)).toEqual([[1, 3], [2]]);
  });

  it("reads a leg's steps from the plan, and names the steps and repositories outside the change", () => {
    const steps = [
      { number: 1, body: "- api" },
      { number: 2, body: "- Repository: acme/client" },
      { number: 3, body: "- Repository: ACME/api" },
      { number: 4, body: "- Repository: acme/client" },
      { number: 5, body: "- Repository: acme/web" },
    ];
    const change = { id: "c", leg: 0, legs, home: "acme/api" };
    expect(stepsIn(change, steps, "acme/client")).toEqual([2, 4]);
    expect(stepsIn(change, steps, "acme/api")).toEqual([1, 3]);
    expect(stepsOutside(change, steps)).toEqual([{ number: 5, body: "- Repository: acme/web", repo: "acme/web" }]);
    expect(otherRepos(steps, "acme/api")).toEqual(["acme/client", "acme/web"]);
    expect(otherRepos(steps.slice(0, 1), "acme/api")).toEqual([]);
  });

  const related: RelatedChange[] = [{ repo: "acme/api", number: 12, url: "https://github.test/acme/api/pull/12", title: "Serve the field" }];

  it("words the links for a pull request, a comment and the agent", () => {
    expect(changeNote(["acme/api", "acme/client"], [])).toBe("Part of one change across acme/api and acme/client.");
    expect(changeNote(["acme/api", "acme/client", "acme/web"], related)).toBe(
      "Part of one change across acme/api, acme/client and acme/web. Related pull requests:\n- [acme/api#12](https://github.test/acme/api/pull/12): Serve the field",
    );
    expect(relatedComment(["acme/api", "acme/client"], related, codeHostTerms("gitlab"))).toBe(
      "Gustwork opened a related merge request for the same change across acme/api and acme/client:\n- [acme/api!12](https://github.test/acme/api/pull/12): Serve the field",
    );
    const brief = changeBrief({ repo: "acme/client", others: ["acme/api"], related: [{ ...related[0]!, branch: "gustwork/a/pr-1" }], origin: (r) => `http://git.gustwork.internal/${r}.git` });
    expect(brief).toContain("You are working in acme/client; implement only the steps for it.");
    expect(brief).toContain("- acme/api: `git clone http://git.gustwork.internal/acme/api.git`");
    expect(brief).toContain("- acme/api#12, branch `gustwork/a/pr-1`");
    // Gustwork's own words, so never a title: those are whatever a model wrote.
    expect(brief).not.toContain("Serve the field");
    expect(changeBrief({ repo: "acme/client", others: [], related: [], origin: (r) => r })).toBe("");
    expect(linkedReposBrief("acme/api", ["acme/client"])).toContain('"Repository: owner/name"');
    expect(linkedReposBrief("acme/api", [])).toBe("");
  });

  it("takes a fork that names another repository, and says why a typed one can't be saved", () => {
    expect(pushForkOf({ repo: "acme/api", pushFork: " gustwork-bot/api " })).toBe("gustwork-bot/api");
    expect(pushForkOf({ repo: "acme/api", pushFork: "ACME/api" })).toBeUndefined();
    expect(pushForkOf({ repo: "acme/api", pushFork: null })).toBeUndefined();
    expect(pushForkOf({ repo: "acme/api", pushFork: "../x" })).toBeUndefined();
    expect(checkPushFork("acme/api", "")).toBeNull();
    expect(checkPushFork("acme/api", "gustwork-bot/api")).toBeNull();
    expect(checkPushFork("acme/api", "https://github.com/gustwork-bot/api")).toBe("Name the fork as the code host does: owner/name.");
    expect(checkPushFork("acme/api", "acme/api")).toContain("this workspace's own repository");
  });
});

// ── The shipped implement-stack blueprint against real git ───────────────────

const model: ModelAccess = { model: "test-model", protocol: "openai", baseUrl: "http://llm", apiKey: "k" };
const blueprints = fileURLToPath(new URL("../../../blueprints", import.meta.url));
const git = (cwd: string, ...args: string[]) => execFileSync("git", args, { cwd, encoding: "utf8" }).trim();

const dirs: string[] = [];
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

interface Opened {
  repo: string;
  number: number;
  url: string;
  head: string;
  headRepo?: string;
  base: string;
  body: string;
}

/** A code host with bare repositories on disk and its pull requests in memory, shared by every run against it. */
function host(repos: string[]) {
  const root = mkdtempSync(join(tmpdir(), "gustwork-change-"));
  dirs.push(root);
  const seed = join(root, "seed");
  execFileSync("git", ["init", "-q", "-b", "main", seed]);
  writeFileSync(join(seed, "README.md"), "demo\n");
  git(seed, "add", "-A");
  git(seed, "-c", "user.name=t", "-c", "user.email=t@t", "commit", "-q", "-m", "init");
  const remote = (repo: string) => join(root, `${repo}.git`);
  for (const repo of repos) {
    execFileSync("git", ["init", "-q", "--bare", "-b", "main", remote(repo)]);
    git(seed, "push", "-q", remote(repo), "main");
  }
  const opened: Opened[] = [];
  const heads = (repo: string) => git(remote(repo), "for-each-ref", "--format=%(refname:short)", "refs/heads").split("\n").filter(Boolean).sort();

  /** Runs the shipped stack blueprint once, in a sandbox of its own, as the worker would for one run. */
  async function run(inputs: RunInputs, prompts: string[] = []) {
    const dir = mkdtempSync(join(tmpdir(), "gustwork-change-run-"));
    dirs.push(dir);
    const repo = join(dir, "repo");
    const sandbox: Sandbox = {
      id: "local",
      async exec(cmd, o) {
        const r = spawnSync("sh", ["-c", cmd.replaceAll(REPO_DIR, repo)], { cwd: o?.cwd?.replace(REPO_DIR, repo) ?? dir, encoding: "utf8", input: o?.stdin, env: { ...process.env, ...o?.env, GIT_TERMINAL_PROMPT: "0" } });
        return { exitCode: r.status ?? 1, stdout: r.stdout, stderr: r.stderr };
      },
      readFile: async (path) => readFileSync(path.replace(REPO_DIR, repo), "utf8"),
      writeFile: async (path, content) => writeFileSync(path.replace(REPO_DIR, repo), content),
      async destroy() {},
    };
    let agentRuns = 0;
    const deps: EngineDeps = {
      sandboxes: { create: async () => sandbox },
      harness: {
        name: "fake-agent",
        async run(_sandbox, o) {
          prompts.push(o.prompt);
          writeFileSync(join(repo, `${inputs.repo.replace("/", "-")}-${++agentRuns}-${Date.now()}.txt`), "change\n");
          return { exitCode: 0, stdout: "done", stderr: "" };
        },
      },
      origin: (name) => ({ url: remote(name) }),
      forge: {
        forks: true,
        reviewThreads: async () => [],
        replyToReviewThread: async () => {},
        gitRemote: async (name) => ({ url: remote(name), headers: {} }),
        openPullRequest: async (o) => {
          // As a host does: the head must be a branch of the repository it is said to be in.
          if (!heads(o.headRepo ?? o.repo).includes(o.head)) throw new Error(`422: ${o.head} is not a branch of ${o.headRepo ?? o.repo}`);
          // As every code host does: the base is a branch of the repository the pull request is opened in.
          if (!heads(o.repo).includes(o.base)) throw new Error(`422: ${o.base} is not a branch of ${o.repo}`);
          const number = opened.filter((p) => p.repo === o.repo).length + 1;
          const pr = { repo: o.repo, number, url: `https://example.com/${o.repo}/pull/${number}`, head: o.head, ...(o.headRepo ? { headRepo: o.headRepo } : {}), base: o.base, body: o.body };
          opened.push(pr);
          return { number, url: pr.url };
        },
        ciStatus: async () => ({ state: "success", failures: "", checks: { passed: 1, total: 1 } }),
        postReview: async () => {},
        pullRequestStatus: async () => ({ state: "open", review: { state: "none", by: [] }, additions: 0, deletions: 0, base: "main", mergeable: "clean", headSha: "x" }),
        findPullRequest: async ({ repo: name, head, headRepo }) => opened.find((p) => p.repo === name && p.head === head && p.headRepo === headRepo),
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
      chat: { complete: async () => JSON.stringify({ summary: "Fine.", findings: [] }) },
      prompts: async (ref) => (ref === "@agents/implement-pr.md" ? "PR {{pr_number}}: {{pr_title}}\n{{change}}" : ref),
      clock: { sleep: async () => {}, now: () => 0 },
    };
    const events: RunEvent[] = [];
    const bp = (await loadBlueprints(blueprints)).get("implement-stack")!;
    const result = await runBlueprint(bp, inputs, model, deps, (e) => void events.push(e));
    return { result, events };
  }
  return { run, opened, heads, remote };
}

describe("a plan with a step in each of two repositories", () => {
  it("opens one pull request in each, and the second names the first", async () => {
    const { run, opened, heads } = host(["acme/api", "acme/client"]);
    const changeRepos = ["acme/api", "acme/client"];

    const first = await run({ repo: "acme/api", base: "main", branch: "gustwork/add-a-field-aaaaaa", plan, steps: [1], changeRepos, related: [] });
    expect(first.result.error).toBeUndefined();
    expect(first.result.status).toBe("succeeded");
    expect(opened.map((p) => [p.repo, p.head, p.base])).toEqual([["acme/api", "gustwork/add-a-field-aaaaaa/pr-1", "main"]]);
    expect(opened[0]!.body).toContain("Part 1 of 1 of a plan implemented by Gustwork.");
    expect(opened[0]!.body).toContain("Part of one change across acme/api and acme/client.");
    // The first leg never touched the other repository.
    expect(heads("acme/client")).toEqual(["main"]);

    // The worker starts the second leg with what the first one opened (startNextLeg, relatedPullRequests).
    const related = opened.map(({ repo, number, url }) => ({ repo, number, url, title: "Serve the field" }));
    const prompts: string[] = [];
    const brief = changeBrief({ repo: "acme/client", others: ["acme/api"], related, origin: (r) => `http://git.gustwork.internal/${r}.git` });
    const second = await run({ repo: "acme/client", base: "main", branch: "gustwork/add-a-field-bbbbbb", plan, steps: [2], changeRepos, related, change: brief }, prompts);
    expect(second.result.error).toBeUndefined();
    expect(second.result.status).toBe("succeeded");
    expect(opened.map((p) => [p.repo, p.number, p.head])).toEqual([
      ["acme/api", 1, "gustwork/add-a-field-aaaaaa/pr-1"],
      ["acme/client", 1, "gustwork/add-a-field-bbbbbb/pr-2"],
    ]);
    expect(opened[1]!.body).toContain("Related pull requests:\n- [acme/api#1](https://example.com/acme/api/pull/1): Serve the field");
    // Each repository holds its own step's branch and nothing of the other's.
    expect(heads("acme/api")).toEqual(["gustwork/add-a-field-aaaaaa/pr-1", "main"]);
    expect(heads("acme/client")).toEqual(["gustwork/add-a-field-bbbbbb/pr-2", "main"]);
    // The agent worked on its own step only, and was told where the rest of the change is.
    expect(prompts).toHaveLength(1);
    expect(prompts[0]).toContain("PR 2:");
    expect(prompts[0]).toContain("Read the field");
    expect(prompts[0]).not.toContain("Serve the field");
    expect(prompts[0]).toContain("You are working in acme/client");
    const stack = second.events.filter((e): e is Extract<RunEvent, { type: "stack.item" }> => e.type === "stack.item");
    expect(new Set(stack.map((s) => s.number))).toEqual(new Set([2]));
    expect(stack.at(-1)).toMatchObject({ position: 1, total: 1, state: "in_review" });
  }, 120_000);

  it("closes the session's issue from the last repository's last pull request only", async () => {
    const { run, opened } = host(["acme/api", "acme/client"]);
    const changeRepos = ["acme/api", "acme/client"];
    const issue = { tracker: "github" as const, repo: "acme/api", number: 12, url: "https://github.com/acme/api/issues/12" };
    // The worker sets `closesIssue` from the leg: false on every leg but the change's last.
    const first = await run({ repo: "acme/api", base: "main", branch: "gustwork/a", plan, steps: [1], changeRepos, related: [], issue, closesIssue: false });
    expect(first.result.error).toBeUndefined();
    // The only pull request of its leg, and still not the one that finishes the work.
    expect(opened[0]!.body).toContain("Part of #12");
    expect(opened[0]!.body).not.toMatch(/Fixes/);
    const second = await run({ repo: "acme/client", base: "main", branch: "gustwork/b", plan, steps: [2], changeRepos, related: [], issue, closesIssue: true });
    expect(second.result.error).toBeUndefined();
    expect(opened[1]!.body).toContain("Fixes acme/api#12");
  }, 120_000);

  it("fails a run whose steps the plan no longer has", async () => {
    const { run } = host(["acme/api"]);
    const { result } = await run({ repo: "acme/api", base: "main", branch: "gustwork/x", plan, steps: [7] });
    expect(result.status).toBe("failed");
    expect(result.error).toContain("the plan has none of this run's steps (7)");
  }, 120_000);
});

describe("a workspace that pushes to a fork", () => {
  const one = "# Plan\n\n## PR stack\n\n### PR 1: First\n- a\n";
  const stack = `${one}\n### PR 2: Second\n- b\n`;

  it("pushes the branch to the fork and opens the pull request in the repository, from the fork", async () => {
    const { run, opened, heads } = host(["acme/api", "gustwork-bot/api"]);
    const { result, events } = await run({ repo: "acme/api", headRepo: "gustwork-bot/api", base: "main", branch: "gustwork/forked-abc123", plan: one });
    expect(result.error).toBeUndefined();
    expect(result.status).toBe("succeeded");
    // The repository itself got nothing: no branch, no push.
    expect(heads("acme/api")).toEqual(["main"]);
    expect(heads("gustwork-bot/api")).toEqual(["gustwork/forked-abc123/pr-1", "main"]);
    expect(opened.map((p) => [p.repo, p.headRepo, p.head, p.base])).toEqual([["acme/api", "gustwork-bot/api", "gustwork/forked-abc123/pr-1", "main"]]);
    expect(events).toContainEqual(expect.objectContaining({ type: "log", message: "Branches are pushed to the fork gustwork-bot/api; pull requests are opened in acme/api" }));
  }, 120_000);

  it("stops a stack of several steps before any work: step 2 would merge into a branch only the fork has", async () => {
    const { run, opened, heads } = host(["acme/api", "gustwork-bot/api"]);
    const { result } = await run({ repo: "acme/api", headRepo: "gustwork-bot/api", base: "main", branch: "gustwork/forked-abc123", plan: stack });
    expect(result.status).toBe("needs_human");
    expect(result.error).toContain("a stack of pull requests can't be opened from a fork");
    expect(opened).toEqual([]);
    expect(heads("gustwork-bot/api")).toEqual(["main"]);
  }, 120_000);

  it("continues from the fork's branch, in a fresh sandbox", async () => {
    const { run, opened, heads, remote } = host(["acme/api", "gustwork-bot/api"]);
    const inputs: RunInputs = { repo: "acme/api", headRepo: "gustwork-bot/api", base: "main", branch: "gustwork/forked-abc123", plan: one };
    const first = await run(inputs);
    const before = git(remote("gustwork-bot/api"), "rev-parse", "gustwork/forked-abc123/pr-1");
    // Retried: the step is done again on the branch the fork already has, and the pull request is reused.
    const again = await run(inputs);
    expect(first.result.status).toBe("succeeded");
    expect(again.result.error).toBeUndefined();
    expect(again.result.status).toBe("succeeded");
    expect(opened).toHaveLength(1);
    expect(heads("acme/api")).toEqual(["main"]);
    // The second run built on what the fork had: the earlier commit is still under the branch's tip.
    expect(spawnSync("git", ["merge-base", "--is-ancestor", before, "gustwork/forked-abc123/pr-1"], { cwd: remote("gustwork-bot/api") }).status).toBe(0);
  }, 120_000);
});
