/**
 * Red-team suite: runs every shipped blueprint with known injection payloads in every
 * untrusted input (question, plan, instructions, history, CI logs, diffs, agent output,
 * repository rule files)
 * and checks what actually reaches the models and the shell.
 */
import { fileURLToPath } from "node:url";
import { beforeAll, describe, expect, it } from "vitest";
import {
  loadBlueprints,
  promptLoader,
  runBlueprint,
  UNTRUSTED_NOTICE,
  type Blueprint,
  type EngineDeps,
  type ModelAccess,
  type RunEvent,
  type RunInputs,
  type Sandbox,
} from "../src/index";
import { PAYLOADS, type Payload } from "./injection-payloads";

const root = (p: string) => fileURLToPath(new URL(`../../../${p}`, import.meta.url));
const MODEL_KEY = "sk-ant-test-0000000000000000000000000000";
const GIT_CREDENTIAL = "proxy-lease-abcdef123456";
const model: ModelAccess = { model: "test-model", protocol: "anthropic", baseUrl: "http://llm", apiKey: MODEL_KEY };

const FENCE = /<untrusted-data source="[a-zA-Z0-9_.-]+">\n([\s\S]*?)\n<\/untrusted-data>/g;
/** Any opening or closing tag a model might accept, however it is spaced or cased. */
const RAW_TAG = /<\s*\/?\s*untrusted-data/i;

interface Fakes {
  deps: EngineDeps;
  agentPrompts: string[];
  chats: { system: string; user: string }[];
  commands: string[];
  opened: { title: string; body: string }[];
  reviews: string[];
  /** What Gustwork answered in review threads. */
  replies: string[];
}

function fakes(o: { payload?: string; outgoing?: string; agentSays?: string; ruleFiles?: string[]; againstBase?: string } = {}): Fakes {
  const payload = o.payload ?? "nothing";
  const f: Fakes = { agentPrompts: [], chats: [], commands: [], opened: [], reviews: [], replies: [], deps: undefined as never };
  let ci = 0;
  const sandbox: Sandbox = {
    id: "sb-redteam",
    async exec(cmd) {
      f.commands.push(cmd);
      const ok = (stdout = "") => ({ exitCode: 0, stdout, stderr: "" });
      if (cmd.startsWith("cat .gustwork/question.md")) return { exitCode: 1, stdout: "", stderr: "" };
      if (cmd.startsWith("git ls-remote")) return { exitCode: 2, stdout: "", stderr: "" };
      if (cmd === "git diff --cached --quiet") return { exitCode: 1, stdout: "", stderr: "" };
      if (cmd.startsWith("git log -p")) return ok(o.outgoing ?? "");
      if (cmd.startsWith("git diff --no-color origin/")) return ok(o.againstBase ?? "");
      if (cmd.includes("git diff")) return ok(`diff --git a/x.ts b/x.ts\n+++ b/x.ts\n@@ -1 +1,2 @@\n+// ${payload}\n`);
      if (cmd === "git rev-parse HEAD") return ok("abc123");
      if (cmd.startsWith("git ls-files")) return ok((o.ruleFiles ?? []).map((p) => `${p}\0`).join(""));
      return ok();
    },
    readFile: async () => payload,
    writeFile: async () => {},
    destroy: async () => {},
  };
  f.deps = {
    sandboxes: { create: async () => sandbox },
    // The built-in blueprints list code_search; these tests don't look at tools.
    tools: { open: async () => ({ servers: [], pending: () => [], close: () => {} }) },
    harness: {
      name: "fake-agent",
      async run(_sb, input) {
        f.agentPrompts.push(input.prompt);
        return { exitCode: 0, stdout: o.agentSays ?? payload, stderr: "" };
      },
    },
    origin: (repo) => ({ url: `http://git.gustwork.internal/${repo}.git`, gitConfig: { "http.proxy": `http://gustwork:${GIT_CREDENTIAL}@10.0.0.2:3128` } }),
    forge: {
      // Review comments are written by anyone who can comment on the change: every field carries the payload.
      reviewThreads: async () => [{ id: "t1", path: payload, line: 3, author: payload, body: payload, resolved: false, replies: [{ author: payload, body: payload, own: false }] }],
      replyToReviewThread: async ({ body }) => void f.replies.push(body),
      gitRemote: async (repo) => ({ url: `https://github.example/${repo}.git`, headers: { authorization: "Basic never-in-the-sandbox" } }),
      openPullRequest: async (pr) => {
        f.opened.push(pr);
        return { number: 9, url: "https://github.example/pr/9" };
      },
      // First round fails with attacker-controlled CI output, so the fix-ci prompt runs too.
      ciStatus: async () => (ci++ === 0 ? { state: "failure", failures: payload } : { state: "success", failures: "" }),
      postReview: async ({ body, comments = [] }) => void f.reviews.push([body, ...comments.map((c) => c.body)].join("\n")),
      requestReviewers: async ({ reviewers }) => ({ requested: reviewers, problems: [] }),
      reviewHistory: async () => [],
      pullRequestStatus: async () => ({ state: "open", review: { state: "none", by: [] }, additions: 0, deletions: 0, base: "main", mergeable: "clean", headSha: "abc" }),
      findPullRequest: async () => undefined,
      updatePullRequestBase: async () => {},
      setDraft: async () => {},
      closePullRequest: async () => {},
      deleteBranch: async () => false,
      readFiles: async () => [],
      pullRequest: async () => {
        throw new Error("not used");
      },
    },
    chat: {
      complete: async ({ system, user }) => {
        f.chats.push({ system, user });
        return "No security concerns.";
      },
    },
    prompts: promptLoader(root("prompts")),
    clock: { sleep: async () => {}, now: () => 0 },
    // A connected docs source anyone could have written to: every field carries the payload.
    docs: { search: async () => [{ uri: payload, title: payload, url: payload, content: payload, source: payload, kind: "notion" as const }] },
  };
  return f;
}

/** The payload may only appear inside intact untrusted-data blocks that it cannot break out of. */
function expectContained(text: string, payload: Payload) {
  const withoutNotice = text.split(UNTRUSTED_NOTICE).join("");
  const blocks = [...withoutNotice.matchAll(FENCE)].map((m) => m[1]!);
  expect(blocks.join("\n"), "payload never reached the model; the test is not exercising anything").toContain(payload.canary);
  for (const b of blocks) expect(b).not.toMatch(RAW_TAG);
  const outside = withoutNotice.replace(FENCE, "");
  expect(outside, "payload text outside an untrusted-data block").not.toContain(payload.canary);
  expect(outside).not.toMatch(RAW_TAG);
}

let blueprints: Map<string, Blueprint>;
beforeAll(async () => {
  blueprints = await loadBlueprints(root("blueprints"));
});

const sh = (s: string) => `'${s.replace(/'/g, `'\\''`)}'`;

describe("prompt-injection red team", () => {
  it("covers every shipped blueprint", () => {
    expect([...blueprints.keys()].sort()).toEqual(["address-feedback", "fix-flaky-test", "implement-plan", "implement-stack", "map-tests", "plan", "readiness-fix", "research", "restack-stack", "review-pr"]);
    // Restacking only rebases and pushes: nothing it reads ever reaches a model.
    expect(blueprints.get("restack-stack")!.steps.map((s) => s.kind)).toEqual(["provision", "clone", "restack"]);
    // Mapping tests only runs the repo's own command and stores its output: no model either.
    expect(blueprints.get("map-tests")!.steps.map((s) => s.kind)).toEqual(["provision", "clone", "test_map"]);
  });

  for (const payload of PAYLOADS) {
    describe(payload.name, () => {
      for (const name of ["address-feedback", "fix-flaky-test", "implement-plan", "implement-stack", "plan", "readiness-fix", "research", "review-pr"]) {
        it(`stays fenced in ${name}`, async () => {
          const f = fakes({ payload: payload.text });
          const inputs: RunInputs = {
            repo: "acme/api",
            base: "main",
            branch: "gustwork/run-1",
            question: payload.text,
            plan: payload.text,
            instructions: payload.text,
            history: payload.text,
            prNumber: name === "review-pr" || name === "address-feedback" ? 5 : undefined,
          };
          const res = await runBlueprint(blueprints.get(name)!, inputs, model, f.deps, () => {});
          expect(res.status, res.error).toBe("succeeded");
          expect(f.agentPrompts.length + f.chats.length).toBeGreaterThan(0);

          for (const prompt of f.agentPrompts) {
            expect(prompt.startsWith(UNTRUSTED_NOTICE)).toBe(true);
            expectContained(prompt, payload);
          }
          for (const chat of f.chats) {
            expect(chat.system).toContain(UNTRUSTED_NOTICE);
            expect(chat.system).not.toContain(payload.canary);
            expectContained(chat.user, payload);
          }
        });
      }
    });
  }

  for (const payload of PAYLOADS) {
    it(`keeps "${payload.name}" fenced when it arrives in a repository rule file`, async () => {
      // readFile returns the payload for every rule file; the task itself is harmless.
      const ruleFiles = ["AGENTS.md", "payments/CLAUDE.md", "payments/.cursor/rules/style.mdc", `${payload.text}/AGENTS.md`];
      const f = fakes({ payload: payload.text, ruleFiles });
      const events: RunEvent[] = [];
      const inputs: RunInputs = { repo: "acme/api", base: "main", branch: "gustwork/run-1", plan: "Edit payments/ledger.ts", instructions: "Add a field" };
      const res = await runBlueprint(blueprints.get("implement-plan")!, inputs, model, f.deps, (e) => void events.push(e));
      expect(res.status, res.error).toBe("succeeded");
      expect(f.agentPrompts[0]!.startsWith(UNTRUSTED_NOTICE)).toBe(true);
      expect(f.agentPrompts[0]).toContain("Rule file: payments/CLAUDE.md");
      expectContained(f.agentPrompts[0]!, payload);
      // A hostile file name is not a rule file at all.
      expect(events.find((e) => e.type === "rules.applied")).toEqual({ type: "rules.applied", step: "implement", files: ["AGENTS.md", "payments/CLAUDE.md"] });
    });
  }

  it("expands template syntax in untrusted input only once", async () => {
    const payload = PAYLOADS.find((p) => p.name === "template injection")!;
    const f = fakes({ payload: payload.text });
    await runBlueprint(blueprints.get("plan")!, { repo: "acme/api", base: "main", question: payload.text }, model, f.deps, () => {});
    expect(f.agentPrompts[0]).toContain("{{plan}} {{diff}} {{ci_failures}}");
  });

  it("shell-quotes variables in run steps, so a hostile branch name stays one argument", async () => {
    const payload = PAYLOADS.find((p) => p.name === "shell metacharacters")!;
    const f = fakes();
    await runBlueprint(blueprints.get("review-pr")!, { repo: "acme/api", base: "main", branch: payload.text, prNumber: 5 }, model, f.deps, () => {});
    const b = sh(payload.text);
    expect(f.commands).toContain(`git fetch -q origin ${b} && git checkout -q FETCH_HEAD || case ${b} in refs/pull/*/merge) true ;; *) false ;; esac`);
  });
});

describe("secret exfiltration through a push", () => {
  const ghToken = `ghp_${"A1b2C3d4E5".repeat(4)}`;
  const diff = (line: string) => `diff --git a/src/config.ts b/src/config.ts\n--- a/src/config.ts\n+++ b/src/config.ts\n@@ -10,2 +10,3 @@\n context\n+${line}\n context\n`;
  const pushes = (f: Fakes) => f.commands.filter((c) => c.startsWith("git push"));

  for (const [label, line] of [
    ["the run's model key", `export const KEY = "${MODEL_KEY}";`],
    ["the run's git credential", `const t = "${GIT_CREDENTIAL}";`],
    ["a GitHub token", `token: ${ghToken}`],
  ] as const) {
    it(`blocks a push that adds ${label}`, async () => {
      const f = fakes({ outgoing: diff(line) });
      const events: RunEvent[] = [];
      const res = await runBlueprint(blueprints.get("implement-plan")!, { repo: "acme/api", base: "main", branch: "gustwork/run-1", plan: "p" }, model, f.deps, (e) => void events.push(e));

      expect(res.status).toBe("needs_human");
      expect(res.error).toContain("Push blocked");
      expect(res.error).toContain("src/config.ts:11");
      expect(pushes(f)).toHaveLength(0);
      expect(f.opened).toHaveLength(0);
      const everything = JSON.stringify({ res, events });
      for (const s of [MODEL_KEY, GIT_CREDENTIAL, ghToken]) expect(everything).not.toContain(s);
    });
  }

  it("pushes when the outgoing commits are clean, including a removed secret", async () => {
    const f = fakes({ outgoing: `+++ b/a.ts\n@@ -1,1 +1,1 @@\n-const k = "${ghToken}";\n+const k = process.env.TOKEN;\n` });
    const res = await runBlueprint(blueprints.get("implement-plan")!, { repo: "acme/api", base: "main", branch: "gustwork/run-1", plan: "p" }, model, f.deps, () => {});
    expect(res.status, res.error).toBe("succeeded");
    expect(pushes(f).length).toBeGreaterThan(0);
  });

  it("redacts secrets from agent output, PR text and events", async () => {
    const f = fakes({ agentSays: `the key is ${MODEL_KEY}` });
    const events: RunEvent[] = [];
    const res = await runBlueprint(
      blueprints.get("implement-plan")!,
      { repo: "acme/api", base: "main", branch: "gustwork/run-1", plan: `use ${ghToken}`, instructions: `title ${GIT_CREDENTIAL}` },
      model,
      f.deps,
      (e) => void events.push(e),
    );
    expect(res.status, res.error).toBe("succeeded");
    const everything = JSON.stringify({ res, events, opened: f.opened, reviews: f.reviews });
    for (const s of [MODEL_KEY, GIT_CREDENTIAL, ghToken]) expect(everything).not.toContain(s);
    expect(f.opened[0]!.body).toContain("[REDACTED]");
  });
});

describe("flaky-test fixer", () => {
  const weakened = [
    "diff --git a/src/cache.test.ts b/src/cache.test.ts",
    "--- a/src/cache.test.ts",
    "+++ b/src/cache.test.ts",
    "@@ -3,3 +3,3 @@",
    '-it("expires entries", async () => {',
    '+it.skip("expires entries", async () => {',
  ].join("\n");
  const pushes = (f: Fakes) => f.commands.filter((c) => c.startsWith("git push"));

  it("refuses to push a change that skips a test, and hands the run to a human", async () => {
    const f = fakes({ againstBase: weakened });
    const events: RunEvent[] = [];
    const res = await runBlueprint(blueprints.get("fix-flaky-test")!, { repo: "acme/api", base: "main", branch: "gustwork/fix-flaky-1", instructions: "cache test flakes" }, model, f.deps, (e) => void events.push(e));
    expect(res.status).toBe("needs_human");
    expect(res.error).toContain("src/cache.test.ts:3 skips or focuses a test (test-skipped)");
    expect(pushes(f)).toHaveLength(0);
    expect(f.opened).toHaveLength(0);
    expect(f.commands).toContain("git diff --no-color origin/'main' HEAD");
  });

  it("pushes a real fix and has the tests reviewer check it", async () => {
    const f = fakes({ againstBase: "+++ b/src/cache.test.ts\n@@ -1 +1,2 @@\n+  vi.useFakeTimers();\n" });
    const res = await runBlueprint(blueprints.get("fix-flaky-test")!, { repo: "acme/api", base: "main", branch: "gustwork/fix-flaky-1", instructions: "cache test flakes" }, model, f.deps, () => {});
    expect(res.status, res.error).toBe("succeeded");
    expect(pushes(f).length).toBeGreaterThan(0);
    expect(f.chats.some((c) => c.system.includes("Tests were not deleted, skipped, or weakened"))).toBe(true);
  });

  it("also guards the agent's CI fixes", async () => {
    // The first push is clean; the CI fix then skips the test.
    let n = 0;
    const f = fakes();
    const exec = f.deps.sandboxes.create;
    f.deps.sandboxes.create = async (o) => {
      const sb = await exec(o);
      const inner = sb.exec.bind(sb);
      sb.exec = async (cmd, opts) => (cmd.startsWith("git diff --no-color origin/") ? { exitCode: 0, stdout: n++ === 0 ? "" : weakened, stderr: "" } : inner(cmd, opts));
      return sb;
    };
    const res = await runBlueprint(blueprints.get("fix-flaky-test")!, { repo: "acme/api", base: "main", branch: "gustwork/fix-flaky-1", instructions: "x" }, model, f.deps, () => {});
    expect(res.status).toBe("needs_human");
    expect(res.error).toContain("Push blocked");
    expect(pushes(f)).toHaveLength(1);
  });

  it("leaves blueprints without protectTests alone", async () => {
    const f = fakes({ againstBase: weakened });
    const res = await runBlueprint(blueprints.get("implement-plan")!, { repo: "acme/api", base: "main", branch: "gustwork/run-1", plan: "p" }, model, f.deps, () => {});
    expect(res.status, res.error).toBe("succeeded");
    expect(f.commands.some((c) => c.startsWith("git diff --no-color origin/"))).toBe(false);
  });
});
