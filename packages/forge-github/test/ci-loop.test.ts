import { parseBlueprint, runBlueprint, type Blueprint, type CiSettings, type EngineDeps, type ModelAccess, type RunEvent, type RunInputs, type Sandbox } from "@gustwork/core";
import { FakeHost, SEED_FILES } from "@gustwork/forge-conformance";
import { describe, expect, it } from "vitest";
import { GitHubForge, TokenAuth } from "../src/index";
import { fakeGitHub, type FakeWorkflowRun } from "./fake-github";

/**
 * The engine's CI loop against the GitHub stand-in (gustwork#210): a run whose pull request has a
 * failing optional check passes on its required ones, and a check that never finishes doesn't hold it.
 * Only the sandbox and the agent are scripted; pull requests, checks and branch rules are the stand-in's.
 */
const model: ModelAccess = { model: "test-model", protocol: "openai", baseUrl: "http://llm", apiKey: "k" };
const blueprint = parseBlueprint(`
name: ci-only
use: implement
steps:
  - { id: sandbox, kind: provision }
  - { id: pr, kind: open_pr, title: "Add the export" }
  - { id: ci, kind: ci_loop, maxRounds: 2, pollSeconds: 30, timeoutMinutes: 10 }
`);

function world(o: { ciConfig?: boolean; blueprint?: Blueprint; inputs?: Partial<RunInputs> } = {}) {
  const host = new FakeHost();
  /** What GitHub Actions says about the pull request's commit, when it's more than one workflow per check. */
  const workflowRuns = new Map<string, FakeWorkflowRun[]>();
  const repo = host.repo("acme/api", { ...SEED_FILES });
  const branch = "gustwork/run-1";
  const sha = repo.commit(branch, { "src/export.ts": "export const rows = [];\n" }, "Add the export");
  let now = 0;
  const prompts: string[] = [];
  /** What happens on the host while the run sleeps between polls, one entry per sleep. */
  const meanwhile: (() => void)[] = [];
  const sandbox: Sandbox = {
    id: "sb-1",
    exec: async (cmd) => ({
      exitCode: 0,
      stdout: cmd === "git rev-parse HEAD" ? sha : o.ciConfig && cmd.startsWith("git ls-files -- ") ? ".github/workflows/ci.yml\n" : cmd.startsWith("git diff ") ? "+export const rows = [];\n" : "",
      stderr: "",
    }),
    readFile: async (path) => {
      throw new Error(`no file ${path}`);
    },
    writeFile: async () => {},
    destroy: async () => {},
  };
  const deps: EngineDeps = {
    sandboxes: { create: async () => sandbox },
    harness: { name: "fake-agent", run: async (_sb, input) => (prompts.push(input.prompt), { exitCode: 0, stdout: "", stderr: "" }) },
    forge: new GitHubForge(new TokenAuth("ghs_fake"), { fetch: fakeGitHub(host, { workflowRuns }) }),
    origin: (r) => ({ url: `http://git.test/${r}.git`, gitConfig: {} }),
    chat: { complete: async () => '```json\n{ "summary": "Looks fine", "findings": [] }\n```' },
    prompts: async (ref) => `${ref} {{ci_failures}}`,
    clock: {
      sleep: async (ms) => {
        now += ms;
        meanwhile.shift()?.();
      },
      now: () => now,
    },
  };
  const run = async (ci?: CiSettings) => {
    const events: RunEvent[] = [];
    const result = await runBlueprint(o.blueprint ?? blueprint, { repo: "acme/api", base: repo.defaultBranch, branch, plan: "PR 1: add the export", ...o.inputs, ...(ci ? { ci } : {}) }, model, deps, (e) => void events.push(e));
    return { result, events, logs: events.flatMap((e) => (e.type === "log" ? [e.message] : [])), ciResults: events.filter((e): e is Extract<RunEvent, { type: "ci.result" }> => e.type === "ci.result") };
  };
  return { repo, sha, prompts, meanwhile, run, now: () => now, workflows: (...runs: FakeWorkflowRun[]) => void workflowRuns.set(sha, runs) };
}

describe("the CI loop on GitHub (stand-in)", () => {
  it("succeeds on the required build while an optional coverage check fails, and logs coverage as ignored", async () => {
    const w = world();
    w.repo.required.set(w.repo.defaultBranch, ["build"]);
    w.repo.setCheck(w.sha, "coverage", "failed", "coverage fell to 71%");
    // The required check starts after the first poll and passes after the second.
    w.meanwhile.push(
      () => w.repo.setCheck(w.sha, "build", "running"),
      () => w.repo.setCheck(w.sha, "build", "passed"),
    );
    const { result, logs, ciResults } = await w.run();
    expect(result.error).toBeUndefined();
    expect(result.status).toBe("succeeded");
    expect(logs).toContain("CI round 1: success");
    expect(logs).toContain("Left out of CI round 1: coverage failed (not required)");
    expect(ciResults).toMatchObject([{ outcome: "passed", fixesUsed: 0, ignored: [{ name: "coverage", state: "failed", why: "optional" }] }]);
    // Nobody was asked to fix coverage.
    expect(w.prompts).toEqual([]);
  });

  it("isn't held by an optional check that never finishes", async () => {
    const w = world();
    w.repo.required.set(w.repo.defaultBranch, ["build"]);
    w.repo.setCheck(w.sha, "build", "passed");
    w.repo.setCheck(w.sha, "deploy/approval", "running");
    const { result, logs } = await w.run();
    expect(result.status).toBe("succeeded");
    expect(logs).toContain("Left out of CI round 1: deploy/approval still running (not required)");
    // The first poll decided it: no waiting out the timeout.
    expect(w.now()).toBe(0);
  });

  it("goes on after ten minutes when the only required check never reports, and doesn't wait out the timeout", async () => {
    // A workflow with a paths filter that doesn't run for this change; the repository does have CI config.
    const w = world({ ciConfig: true });
    w.repo.required.set(w.repo.defaultBranch, ["build"]);
    w.repo.setCheck(w.sha, "coverage", "passed");
    const { result, logs, ciResults } = await w.run();
    expect(result.error).toBeUndefined();
    expect(result.status).toBe("succeeded");
    expect(w.now()).toBe(10 * 60_000);
    expect(logs.find((m) => m.includes("Going on without"))).toMatch(/requires the check build, but nothing reported for it .* within 10 minutes of other checks reporting\. Going on without it, by every check that did report/);
    expect(logs).toContain("Left out of CI round 1: build never reported (required)");
    expect(ciResults).toMatchObject([{ outcome: "passed", ignored: [{ name: "build", state: "pending", why: "missing" }] }]);
    expect(w.prompts).toEqual([]);
  });

  for (const ciConfig of [true, false]) {
    it(`ends the wait as not checked when the required check never reports and the only check that did is on the ignore list (${ciConfig ? "with" : "without"} a CI config file)`, async () => {
      // A required workflow that doesn't run for this change, and a preview deploy on the ignore list.
      const w = world({ ciConfig });
      w.repo.required.set(w.repo.defaultBranch, ["build"]);
      w.repo.setCheck(w.sha, "preview", "passed");
      const { result, logs, ciResults } = await w.run({ wait: true, maxFixes: null, ignoreChecks: ["preview"] });
      expect(result.error).toBeUndefined();
      expect(result.status).toBe("succeeded");
      // The ten minutes for `build`, and not a poll more: the CI timeout (also ten minutes) is never reached.
      expect(w.now()).toBe(10 * 60_000);
      expect(logs.some((m) => m.includes("requires the check build, but nothing reported for it"))).toBe(true);
      expect(logs.find((m) => m.startsWith("Every check that reported"))).toMatch(/is on the ignore list \(preview\): nothing is left to judge CI by\. Moving on; the PR is marked not checked by CI/);
      expect(logs).toContain("Left out of CI round 1: build never reported (required)");
      expect(ciResults).toMatchObject([{ outcome: "only_ignored", ignored: [{ name: "build", state: "pending", why: "missing" }] }]);
      expect(w.prompts).toEqual([]);
    });
  }

  it("judges by the optional checks when the branch's only required check is on the ignore list", async () => {
    // A required gate that waits on a person, on the ignore list as the docs suggest.
    const w = world({ ciConfig: true });
    w.repo.required.set(w.repo.defaultBranch, ["approval"]);
    w.repo.setCheck(w.sha, "approval", "running");
    w.repo.setCheck(w.sha, "coverage", "passed");
    const { result, logs, ciResults } = await w.run({ wait: true, maxFixes: null, ignoreChecks: ["approval"] });
    expect(result.status).toBe("succeeded");
    expect(w.now()).toBe(0);
    expect(logs).toContain("Left out of CI round 1: approval still running (on the ignore list)");
    expect(ciResults).toMatchObject([{ outcome: "passed", ignored: [{ name: "approval", state: "pending", why: "ignored" }] }]);
  });

  it("gives a check that counts ten minutes when only ignored checks report, then ends the wait as not checked", async () => {
    const w = world({ ciConfig: true });
    w.repo.setCheck(w.sha, "preview", "running");
    const { result, logs, ciResults } = await w.run({ wait: true, maxFixes: null, ignoreChecks: ["preview"] });
    expect(result.status).toBe("succeeded");
    expect(w.now()).toBe(10 * 60_000);
    expect(logs.find((m) => m.startsWith("Every check that reported"))).toMatch(/is on the ignore list \(preview\), and no other check turned up within 10 minutes/);
    expect(ciResults).toMatchObject([{ outcome: "only_ignored", ignored: [{ name: "preview", state: "pending", why: "ignored" }] }]);
  });

  it("without required checks on the branch, the same run is sent to fix coverage: every check counts", async () => {
    const w = world();
    w.repo.setCheck(w.sha, "build", "passed");
    w.repo.setCheck(w.sha, "coverage", "failed", "coverage fell to 71%");
    const { result } = await w.run();
    expect(result.status).toBe("needs_human");
    expect(w.prompts).toHaveLength(1);
    expect(w.prompts[0]).toContain("coverage fell to 71%");
  });

  it("goes by the workspace's ignore list where the branch requires nothing", async () => {
    const w = world();
    w.repo.setCheck(w.sha, "build", "passed");
    w.repo.setCheck(w.sha, "coverage", "failed", "coverage fell to 71%");
    w.repo.setCheck(w.sha, "Preview Deploy", "running");
    const { result, logs, ciResults } = await w.run({ wait: true, maxFixes: null, ignoreChecks: ["cov*", "preview deploy"] });
    expect(result.status).toBe("succeeded");
    expect(logs).toContain("CI checks never waited for or fixed here: cov*, preview deploy");
    expect(logs.find((m) => m.startsWith("Left out of CI round 1"))).toMatch(/coverage failed \(on the ignore list\)/);
    expect(ciResults[0]?.ignored?.map((c) => c.name).sort()).toEqual(["Preview Deploy", "coverage"]);
    expect(w.prompts).toEqual([]);
  });

  it("goes on as not checked when the workflows leave the change out, and waits for one that is only queued (gustwork#381)", async () => {
    const left = world({ ciConfig: true });
    const out = await left.run();
    expect(out.result.status).toBe("succeeded");
    expect(out.ciResults).toMatchObject([{ outcome: "not_run" }]);
    expect(left.now()).toBe(3 * 60_000);

    // The same quiet start, but the workflow is there: its runner takes eight minutes to turn up.
    const queued = world({ ciConfig: true });
    queued.workflows({ name: "ci", status: "queued" });
    queued.meanwhile.push(...Array.from({ length: 15 }, () => () => {}), () => {
      queued.workflows({ name: "ci", status: "completed", jobs: ["test"] });
      queued.repo.setCheck(queued.sha, "test", "passed");
    });
    const { result, ciResults } = await queued.run();
    expect(result.status).toBe("succeeded");
    expect(ciResults).toMatchObject([{ outcome: "passed" }]);
    expect(queued.now()).toBe(8 * 60_000);
  });

  it("doesn't mark a draft ready when the jobs that test it skip drafts (gustwork#383)", async () => {
    const withReview = parseBlueprint(`
name: ci-and-review
use: implement
steps:
  - { id: sandbox, kind: provision }
  - { id: pr, kind: open_pr, title: "Add the export" }
  - { id: ci, kind: ci_loop, maxRounds: 2, pollSeconds: 30, timeoutMinutes: 10 }
  - { id: review, kind: review, reviewers: [security] }
`);
    const run = async (jobs: Partial<FakeWorkflowRun>) => {
      const w = world({ ciConfig: true, blueprint: withReview, inputs: { readyWhenGreen: true } });
      w.repo.setCheck(w.sha, "test", "passed");
      w.workflows({ name: "ci", status: "completed", ...jobs });
      if (!jobs.jobs) w.repo.checks.clear();
      return { ...(await w.run()), draft: w.repo.change(1)!.draft };
    };
    const skipped = await run({ skipped: ["test", "lint"] });
    expect(skipped.result.status).toBe("succeeded");
    expect(skipped.ciResults).toMatchObject([{ outcome: "skipped" }]);
    expect(skipped.logs.some((m) => /^Every check that counts on \w+ was skipped \(test, lint\)/.test(m))).toBe(true);
    expect(skipped.logs.some((m) => m.endsWith("stays a draft: CI didn't check it"))).toBe(true);
    expect(skipped.draft).toBe(true);
    // The same run with a job that did test it.
    const tested = await run({ jobs: ["test"], skipped: ["lint"] });
    expect(tested.ciResults).toMatchObject([{ outcome: "passed" }]);
    expect(tested.draft).toBe(false);
  });

  it("doesn't take the moment between two linked jobs for the end of CI (gustwork#386)", async () => {
    const w = world({ ciConfig: true });
    w.repo.setCheck(w.sha, "build", "passed");
    // `test` needs `build`: GitHub lists it a moment after `build` is done.
    w.workflows({ name: "ci", status: "in_progress", jobs: ["build"] });
    w.meanwhile.push(
      () => {
        w.repo.setCheck(w.sha, "test", "running");
        w.workflows({ name: "ci", status: "in_progress", jobs: ["build", "test"] });
      },
      () => {
        w.repo.setCheck(w.sha, "test", "failed", "expected 2 to be 3");
        w.workflows({ name: "ci", status: "completed", jobs: ["build", "test"] });
      },
    );
    const { result, ciResults } = await w.run();
    expect(ciResults).toEqual([]);
    expect(w.prompts[0]).toContain("expected 2 to be 3");
    expect(result.status).toBe("needs_human");
  });

  it("waits for a required job that needs all the others, however long those take (gustwork#386)", async () => {
    const slow = parseBlueprint(`
name: ci-only
use: implement
steps:
  - { id: sandbox, kind: provision }
  - { id: pr, kind: open_pr, title: "Add the export" }
  - { id: ci, kind: ci_loop, maxRounds: 2, pollSeconds: 30, timeoutMinutes: 45 }
`);
    const w = world({ ciConfig: true, blueprint: slow });
    w.repo.required.set(w.repo.defaultBranch, ["all-green"]);
    w.repo.setCheck(w.sha, "test", "running");
    w.workflows({ name: "ci", status: "in_progress", jobs: ["test"] });
    w.meanwhile.push(...Array.from({ length: 39 }, () => () => {}), () => {
      w.repo.setCheck(w.sha, "test", "passed");
      w.repo.setCheck(w.sha, "all-green", "passed");
      w.workflows({ name: "ci", status: "completed", jobs: ["test", "all-green"] });
    });
    const { result, logs, ciResults } = await w.run();
    expect(result.status).toBe("succeeded");
    expect(w.now()).toBe(20 * 60_000);
    // Not "never reported": it was only waiting for its turn.
    expect(logs.filter((m) => m.includes("all-green"))).toEqual([]);
    expect(ciResults).toEqual([{ type: "ci.result", step: "ci", pr: 1, outcome: "passed", fixesUsed: 0 }]);
  });
});

/**
 * A stack of three on a repository whose workflow has `on: pull_request: branches: [main]`, as
 * GitHub's own starter workflows do: only the first pull request goes into main (gustwork#381).
 */
describe("a stack on GitHub when CI only runs for pull requests into the base branch", () => {
  const stack = parseBlueprint(`
name: stack-only
use: implement
steps:
  - { id: sandbox, kind: provision }
  - { id: stack, kind: stack, maxRounds: 2, reviewers: [] }
`);
  const plan = "## PR stack\n### PR 1: Add the table\n- a\n### PR 2: Add the page\n- b\n### PR 3: Add the export\n- c\n";

  it("opens all three, and says of the other two that CI didn't check them", async () => {
    const host = new FakeHost();
    const repo = host.repo("acme/api", { ...SEED_FILES });
    const branch = "gustwork/run-1";
    let now = 0;
    /** The branch that is checked out, and the commit each one was pushed with. */
    let current = repo.defaultBranch;
    const pushed = new Map<string, string>();
    const push = () => {
      const n = Number(/pr-(\d+)$/.exec(current)![1]);
      const below = n > 1 ? `${branch}/pr-${n - 1}` : undefined;
      const sha = repo.commit(current, { [`src/step-${n}.ts`]: `export const step = ${n};\n` }, `Step ${n}`, below);
      pushed.set(current, sha);
      if (!below) repo.setCheck(sha, "test", "passed");
    };
    const sandbox: Sandbox = {
      id: "sb-1",
      exec: async (cmd) => {
        const answer = (exitCode: number, stdout = "") => ({ exitCode, stdout, stderr: "" });
        const checkout = /git checkout -q (?:-b )?'([^']+)'/.exec(cmd);
        if (checkout) current = checkout[1]!;
        if (cmd.includes("git push")) push();
        if (cmd.startsWith("git ls-remote")) return answer(2);
        if (cmd.startsWith("git show-ref --verify") || cmd.startsWith("git diff --cached --quiet")) return answer(1);
        if (cmd.startsWith("git ls-files -- ")) return answer(0, ".github/workflows/ci.yml\n");
        if (cmd.includes("git rev-parse HEAD")) return answer(0, `${pushed.get(current) ?? "a".repeat(40)}\n`);
        return answer(0);
      },
      readFile: async (path) => {
        throw new Error(`no file ${path}`);
      },
      writeFile: async () => {},
      destroy: async () => {},
    };
    const deps: EngineDeps = {
      sandboxes: { create: async () => sandbox },
      harness: { name: "fake-agent", run: async () => ({ exitCode: 0, stdout: "", stderr: "" }) },
      forge: new GitHubForge(new TokenAuth("ghs_fake"), { fetch: fakeGitHub(host) }),
      origin: (r) => ({ url: `http://git.test/${r}.git`, gitConfig: {} }),
      chat: { complete: async () => "" },
      prompts: async (ref) => ref,
      clock: { sleep: async (ms) => void (now += ms), now: () => now },
    };
    const events: RunEvent[] = [];
    const result = await runBlueprint(stack, { repo: "acme/api", base: repo.defaultBranch, branch, plan }, model, deps, (e) => void events.push(e));
    expect(result.error).toBeUndefined();
    expect(result.status).toBe("succeeded");
    expect(repo.changes.map((c) => [c.head, c.base])).toEqual([
      [`${branch}/pr-1`, "main"],
      [`${branch}/pr-2`, `${branch}/pr-1`],
      [`${branch}/pr-3`, `${branch}/pr-2`],
    ]);
    const last = (position: number) => events.findLast((e): e is Extract<RunEvent, { type: "stack.item" }> => e.type === "stack.item" && e.position === position);
    expect(last(1)).toMatchObject({ state: "in_review", checks: { passed: 1, total: 1 } });
    expect(last(1)!.ci).toBeUndefined();
    for (const p of [2, 3]) expect(last(p)).toMatchObject({ state: "in_review", ci: "unchecked", detail: "Not checked by CI: no workflow ran for it" });
    expect(events.flatMap((e) => (e.type === "ci.result" ? [e.outcome] : []))).toEqual(["passed", "not_run", "not_run"]);
    expect(now).toBe(6 * 60_000);
  });
});
