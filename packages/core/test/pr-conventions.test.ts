import { resolve } from "node:path";
import { describe, expect, it } from "vitest";
import {
  issueLink,
  loadBlueprints,
  oneLineTitle,
  parseBlueprint,
  parseChecksConfig,
  parsePrText,
  reviewerNames,
  runBlueprint,
  templatePaths,
  unmet,
  withIssueLink,
  workTitle,
  type Blueprint,
  type EngineDeps,
  type ModelAccess,
  type RepoIssueRef,
  type RunEvent,
  type RunInputs,
  type Sandbox,
  type TicketRef,
} from "../src/index";

const model: ModelAccess = { model: "test-model", protocol: "openai", baseUrl: "http://llm", apiKey: "k" };
const CONVENTIONAL = "^(feat|fix|chore)(\\([a-z-]+\\))?: .+";
const TEMPLATE = "## Summary\n\n<!-- What changed? -->\n\n## Test plan\n\n- [ ] Tests added\n";
const templateCmd = `(for r in ${templatePaths("github")
  .map((p) => `'origin/main:${p}'`)
  .join(" ")}; do if git cat-file -e "$r" 2>/dev/null; then git show "$r"; exit 0; fi; done; exit 1)`;

/** A sandbox and forge that record what the engine does, with the base branch's files served by `git show`. */
function world(opts: { baseFiles?: Record<string, string>; template?: string; answers?: string[]; /** What a command prints, by exact command. */ outputs?: Record<string, string>; cleanAfter?: number; kind?: EngineDeps["forge"]["kind"] } = {}) {
  const commands: string[] = [];
  /** HEAD moves when a commit is made, as in git, and not between two looks at it. */
  let commits = 0;
  const opened: { head: string; base: string; title: string; body: string; draft?: boolean; labels?: string[]; reviewers?: string[] }[] = [];
  const asked: { system: string; user: string }[] = [];
  const answers = [...(opts.answers ?? [])];
  const sandbox: Sandbox = {
    id: "sb-1",
    async exec(cmd) {
      commands.push(cmd);
      const show = /^git show 'origin\/[^:]+:(.+)'$/.exec(cmd);
      if (show) {
        const f = opts.baseFiles?.[show[1]!];
        return f === undefined ? { exitCode: 128, stdout: "", stderr: "fatal: path does not exist" } : { exitCode: 0, stdout: f, stderr: "" };
      }
      if (opts.outputs && cmd in opts.outputs) return { exitCode: 0, stdout: opts.outputs[cmd]!, stderr: "" };
      if (cmd === templateCmd) return opts.template ? { exitCode: 0, stdout: opts.template, stderr: "" } : { exitCode: 1, stdout: "", stderr: "" };
      if (cmd === "test -x .gustwork/lint.sh") return { exitCode: 1, stdout: "", stderr: "" };
      // Nothing staged once `cleanAfter` commits were made: the agent changed nothing in the steps after them.
      if (cmd === "git diff --cached --quiet") return { exitCode: opts.cleanAfter !== undefined && commits >= opts.cleanAfter ? 0 : 1, stdout: "", stderr: "" };
      if (cmd.startsWith("git commit")) commits++;
      if (cmd === "git rev-parse HEAD") return { exitCode: 0, stdout: `sha${commits}`, stderr: "" };
      if (cmd.startsWith("git rev-list --count")) return { exitCode: 0, stdout: "1", stderr: "" };
      if (cmd.startsWith("git diff --numstat")) return { exitCode: 0, stdout: "12\t3\tpayments/ledger.rb\n5\t0\ttest/ledger_test.rb\n", stderr: "" };
      if (cmd.includes("git diff")) return { exitCode: 0, stdout: "+added line", stderr: "" };
      if (cmd.startsWith("cat .gustwork/question.md")) return { exitCode: 1, stdout: "", stderr: "" };
      if (cmd.startsWith("git ls-remote")) return { exitCode: 2, stdout: "", stderr: "" };
      if (cmd.startsWith("git merge-base --is-ancestor")) return { exitCode: 1, stdout: "", stderr: "" };
      return { exitCode: 0, stdout: "", stderr: "" };
    },
    async readFile(path) {
      throw new Error(`no file ${path}`);
    },
    async writeFile() {},
    async destroy() {},
  };
  const deps: EngineDeps = {
    sandboxes: { create: async () => sandbox },
    harness: { name: "fake-agent", run: async () => ({ exitCode: 0, stdout: "done", stderr: "" }) },
    origin: (repo) => ({ url: `http://git.test/${repo}.git` }),
    forge: {
      ...(opts.kind ? { kind: opts.kind } : {}),
      gitRemote: async (repo) => ({ url: `https://example.com/${repo}.git`, headers: {} }),
      openPullRequest: async (o) => {
        opened.push({ head: o.head, base: o.base, title: o.title, body: o.body, draft: o.draft, labels: o.labels, reviewers: o.reviewers });
        return {
          number: 6 + opened.length,
          url: `https://example.com/pr/${6 + opened.length}`,
          ...(o.reviewers?.includes("ghost") ? { problems: ["GitHub didn't request a review from ghost: not a collaborator"] } : {}),
          ...(o.reviewers?.length ? { requested: o.reviewers.filter((r) => r !== "ghost") } : {}),
        };
      },
      requestReviewers: async ({ reviewers }) => ({ requested: reviewers, problems: [] }),
      ciStatus: async () => ({ state: "success", failures: "", checks: { passed: 1, total: 1 } }),
      postReview: async () => {},
      pullRequestStatus: async () => ({ state: "open", review: { state: "none", by: [] }, additions: 0, deletions: 0, base: "main", mergeable: "clean", headSha: "h" }),
      findPullRequest: async () => undefined,
      updatePullRequestBase: async () => {},
      setDraft: async () => {},
      closePullRequest: async () => {},
      deleteBranch: async () => false,
      readFiles: async () => [],
      reviewHistory: async () => [],
      pullRequest: async () => {
        throw new Error("not used");
      },
      reviewThreads: async () => [],
      replyToReviewThread: async () => {},
    },
    chat: {
      complete: async ({ system, user }) => {
        asked.push({ system, user });
        return answers.shift() ?? "{}";
      },
    },
    prompts: async (ref) => ref,
    clock: { sleep: async () => {}, now: () => 0 },
  };
  const events: RunEvent[] = [];
  const logs = () => events.flatMap((e) => (e.type === "log" ? [e.message] : []));
  const committed = () => commands.filter((c) => c.startsWith("git commit")).map((c) => c.replace(/^git commit -q -m /, ""));
  return { deps, commands, opened, asked, events, logs, committed, emit: (e: RunEvent) => void events.push(e) };
}

const single = (draft = true) =>
  parseBlueprint(`
name: implement
use: implement
steps:
  - { id: sandbox, kind: provision }
  - { id: checkout, kind: clone, createBranch: true }
  - { id: build, kind: agent, prompt: "do it" }
  - { id: push, kind: push }
  - { id: pr, kind: open_pr, title: "Do the thing", body: "Implemented by Gustwork.", draft: ${draft} }
`);
/** A run whose instructions were typed in, continued after the agent asked a question: what answering puts in them (apps/web/lib/work.ts). */
const answered = "Edit only report.py.\n\nThe agent asked: CI wants a changelog line. Add one?\nAnswer (from Max): No";

describe("the PR's title when the repository has no conventions (gustwork#320)", () => {
  const open = async (bp: Blueprint, over: Partial<RunInputs>) => {
    const w = world();
    await runBlueprint(bp, { ...inputs, ...over }, model, w.deps, w.emit);
    expect(w.opened).toHaveLength(1);
    return w.opened[0]!.title;
  };

  it("is the plan's, not the hand-off's instructions or an answered question", async () => {
    const shipped = (await loadBlueprints(resolve(import.meta.dirname, "../../../blueprints"))).get("implement-plan")!;
    // Without its code search: this world has no tool gateway.
    const bp = { ...shipped, steps: shipped.steps.map((s) => (s.kind === "agent" ? { ...s, tools: undefined } : s)) } as Blueprint;
    const thePlan = "# Count the items\n\n## Context\n\nx";
    expect(await open(bp, { plan: thePlan, instructions: "Touch only the files the plan names." })).toBe("Count the items");
    expect(await open(bp, { plan: thePlan, instructions: answered })).toBe("Count the items");
    expect(await open(bp, { plan: "No heading here", instructions: answered })).toBe("Edit only report.py.");
    // The title the plan is stored under may have been given with it (`gustwork handoff --title`): it wins over the heading.
    expect(await open(bp, { title: "Fix payout rounding", plan: "# Notes from Tuesday\n\nx", instructions: answered })).toBe("Fix payout rounding");
    expect(await open(bp, { title: "Fix payout rounding\nand more", plan: "No heading here", instructions: answered })).toBe("Fix payout rounding");
    // A placeholder is no title, whether stored or put in the instructions by the hand-off.
    expect(await open(bp, { title: "Untitled plan", plan: thePlan, instructions: answered })).toBe("Count the items");
    expect(await open(bp, { title: "Untitled plan", plan: "No heading here", instructions: "Untitled plan" })).toBe("Implement the plan");
  });

  it("is the plan's for a stack hand-off of a plan without a PR stack", async () => {
    expect(await open(stack, { plan: "# Count the items\n\nx", instructions: answered })).toBe("[1/1] Count the items");
  });

  it("is one line when a blueprint titles it after the instructions", async () => {
    const titled = (title: string) => parseBlueprint(`
name: implement
use: implement
steps:
  - { id: sandbox, kind: provision }
  - { id: checkout, kind: clone, createBranch: true }
  - { id: pr, kind: open_pr, title: "${title}" }
`);
    expect(await open(titled("Upgrade {{instructions}}"), { instructions: answered })).toBe("Upgrade Edit only report.py.");
    expect(await open(titled("{{nothing}}"), { instructions: answered })).toBe("Edit only report.py.");
  });

  it("cuts a long title at a word", () => {
    const long = oneLineTitle("word ".repeat(40));
    expect(long).toMatch(/^(word )+word…$/);
    expect(long.length).toBeLessThanOrEqual(100);
    expect(oneLineTitle("x".repeat(100))).toBe("x".repeat(100));
    expect(oneLineTitle("😀".repeat(120))).toBe(`${"😀".repeat(99)}…`);
    expect(oneLineTitle("\r\n  a \t b \r\nc")).toBe("a b");
    expect(workTitle({})).toBe("Implement the plan");
  });
});

const stack = parseBlueprint(`
name: implement-stack
use: implement
steps:
  - { id: sandbox, kind: provision }
  - { id: checkout, kind: clone }
  - { id: stack, kind: stack }
`);
const inputs: RunInputs = { repo: "acme/api", base: "main", branch: "gustwork/run-1", instructions: "Add a currency field to payouts" };
const plan = "## PR stack\n### PR 1 — Add the field\n- a\n### PR 2 — Use the field\n- b\n";
const text = (o: { title?: string; commit?: string; body?: string }) => "```json\n" + JSON.stringify(o) + "\n```";
const githubIssue: RepoIssueRef = { tracker: "github", repo: "acme/api", number: 12, url: "https://github.com/acme/api/issues/12" };

describe("pull request conventions in a run", () => {
  it("asks no model and keeps today's titles, messages and bodies in a repository without conventions", async () => {
    const w = world();
    const res = await runBlueprint(stack, { ...inputs, plan }, model, w.deps, w.emit);
    expect(res.status).toBe("succeeded");
    expect(w.asked).toEqual([]);
    expect(w.opened.map((o) => o.title)).toEqual(["[1/2] Add the field", "[2/2] Use the field"]);
    expect(w.opened[1]!.body).toBe("Part 2 of 2 of a plan implemented by Gustwork. Stacked on the previous PR in this stack.\n\n- b");
    expect(w.committed()).toEqual(["'gustwork: PR 1 Add the field'", "'gustwork: PR 2 Use the field'"]);
    expect(w.opened.map((o) => o.labels)).toEqual([[], []]);
  });

  it("names the base branch in the pull request that merges into it, when the hand-off picked another than the workspace's (gustwork#207)", async () => {
    const w = world();
    await runBlueprint(stack, { ...inputs, base: "release/2.4", workspaceBase: "main", plan }, model, w.deps, w.emit);
    expect(w.opened.map((o) => o.base)).toEqual(["release/2.4", expect.stringMatching(/^gustwork\//)]);
    expect(w.opened[0]!.body).toBe("Part 1 of 2 of a plan implemented by Gustwork. Targets `release/2.4`, not the workspace's base branch `main`.\n\n- a");
    // The one above merges into the step below it, and says only that.
    expect(w.opened[1]!.body).toBe("Part 2 of 2 of a plan implemented by Gustwork. Stacked on the previous PR in this stack.\n\n- b");
  });

  it("fills the repository's PR template from the base branch, under the stack note", async () => {
    const filled = "## Summary\n\nAdds `currency` to payouts.\n\n## Test plan\n\n- [x] Tests added";
    const w = world({ template: TEMPLATE, answers: [text({ title: "Add currency", commit: "Add currency", body: filled }), text({ title: "t", commit: "c", body: "## Summary\n\nUses it.\n\n## Test plan\n\n- [ ] Tests added" })] });
    await runBlueprint(stack, { ...inputs, plan }, model, w.deps, w.emit);
    expect(w.opened[0]!.body).toBe(`Part 1 of 2 of a plan implemented by Gustwork.\n\n${filled}`);
    expect(w.opened[1]!.body).toMatch(/^Part 2 of 2 of a plan implemented by Gustwork\. Stacked on the previous PR in this stack\.\n\n## Summary\n\nUses it\./);
    // No pattern asks for another title or message, so those stay as they were.
    expect(w.opened[0]!.title).toBe("[1/2] Add the field");
    expect(w.committed()[0]).toBe("'gustwork: PR 1 Add the field'");
    // The template reaches the model as data, with the step's task and the diff.
    expect(w.asked).toHaveLength(2);
    expect(w.asked[0]!.user).toContain('<untrusted-data source="template">\n## Summary');
    expect(w.asked[0]!.user).toContain("Add the field");
    expect(w.asked[0]!.user).toContain("+added line");
  });

  it("reads the template from the path the repository configures", async () => {
    const w = world({
      baseFiles: { ".gustwork/config.yml": "pullRequests:\n  template: docs/pr.md\n" },
      outputs: { [`(for r in 'origin/main:docs/pr.md'; do if git cat-file -e "$r" 2>/dev/null; then git show "$r"; exit 0; fi; done; exit 1)`]: "## What\n" },
      answers: [text({ title: "t", commit: "c", body: "## What\n\nA field." })],
    });
    await runBlueprint(single(), inputs, model, w.deps, w.emit);
    expect(w.asked[0]!.user).toContain('<untrusted-data source="template">\n## What');
    expect(w.opened[0]!.body).toBe("## What\n\nA field.");
  });

  it("enforces a configured title pattern on titles and commit messages", async () => {
    const w = world({
      baseFiles: { ".gustwork/config.yml": `pullRequests:\n  titlePattern: '${CONVENTIONAL}'\n` },
      answers: [text({ title: "feat(payouts): add the currency field", commit: "feat(payouts): add the currency field\n\nStored per payout." })],
    });
    await runBlueprint(stack, { ...inputs, plan: "### PR 1 — Add the field\n- a\n" }, model, w.deps, w.emit);
    expect(w.opened[0]!.title).toBe("feat(payouts): add the currency field");
    expect(w.committed()).toEqual(["'feat(payouts): add the currency field\n\nStored per payout.'"]);
    // The plan's own text stays the description: there is no template to fill.
    expect(w.opened[0]!.body).toBe("Part 1 of 1 of a plan implemented by Gustwork.\n\n- a");
    expect(w.asked[0]!.user).toContain(CONVENTIONAL);
  });

  it("asks once more for a title that doesn't match, and takes the second answer", async () => {
    const w = world({
      baseFiles: { ".gustwork/config.yml": `pullRequests:\n  titlePattern: '${CONVENTIONAL}'\n` },
      answers: [text({ title: "Add the currency field", commit: "feat: add the currency field" }), text({ title: "feat: add the currency field", commit: "whatever" })],
    });
    await runBlueprint(stack, { ...inputs, plan: "### PR 1 — Add the field\n- a\n" }, model, w.deps, w.emit);
    expect(w.asked).toHaveLength(2);
    expect(w.asked[1]!.user).toContain('Your last answer could not be used: "title" does not match the pattern');
    expect(w.opened[0]!.title).toBe("feat: add the currency field");
    // The commit message matched the first time, and is kept.
    expect(w.committed()).toEqual(["'feat: add the currency field'"]);
    expect(w.logs().some((l) => l.includes("did not match"))).toBe(false);
  });

  it("falls back to today's title with a log line when the second answer doesn't match either", async () => {
    const w = world({
      baseFiles: { ".gustwork/config.yml": `pullRequests:\n  titlePattern: '${CONVENTIONAL}'\n` },
      answers: [text({ title: "Add the field", commit: "Add the field" }), text({ title: "Still wrong", commit: "fix: add the field" })],
    });
    const res = await runBlueprint(stack, { ...inputs, plan: "### PR 1 — Add the field\n- a\n" }, model, w.deps, w.emit);
    expect(res.status).toBe("succeeded");
    expect(w.asked).toHaveLength(2);
    expect(w.opened[0]!.title).toBe("[1/1] Add the field");
    expect(w.committed()).toEqual(["'fix: add the field'"]);
    expect(w.logs()).toContain(`The model's title did not match the repository's pattern after a second try; using "[1/1] Add the field"`);
  });

  it("goes on with the usual text when the model can't be reached", async () => {
    const w = world({ template: TEMPLATE });
    w.deps.chat.complete = async () => {
      throw new Error("503 from the gateway");
    };
    const res = await runBlueprint(single(), inputs, model, w.deps, w.emit);
    expect(res.status).toBe("succeeded");
    expect(w.opened[0]).toMatchObject({ title: "Do the thing", body: "Implemented by Gustwork." });
    expect(w.logs().some((l) => l.includes("the usual text is used: 503 from the gateway"))).toBe(true);
  });

  it("leaves a blueprint's own title and message alone when they already match the pattern", async () => {
    const bp = parseBlueprint(`
name: implement
use: implement
steps:
  - { id: sandbox, kind: provision }
  - { id: checkout, kind: clone, createBranch: true }
  - { id: push, kind: push, message: "chore: apply changes" }
  - { id: pr, kind: open_pr, title: "chore: apply changes" }
`);
    const w = world({ baseFiles: { ".gustwork/config.yml": `pullRequests:\n  titlePattern: '${CONVENTIONAL}'\n` } });
    await runBlueprint(bp, inputs, model, w.deps, w.emit);
    expect(w.asked).toEqual([]);
    expect(w.opened[0]!.title).toBe("chore: apply changes");
    expect(w.committed()).toEqual(["'chore: apply changes'"]);
  });

  it("asks the model once for a commit message and the title of the PR that follows it", async () => {
    const w = world({
      baseFiles: { ".gustwork/config.yml": `pullRequests:\n  titlePattern: '${CONVENTIONAL}'\n` },
      answers: [text({ title: "feat: add the currency field", commit: "feat: add the currency field" }), text({ title: "feat: something else", commit: "feat: something else" })],
    });
    // The blueprint's own message and title ("gustwork: apply changes", "Do the thing") don't match the pattern.
    await runBlueprint(single(), inputs, model, w.deps, w.emit);
    expect(w.asked).toHaveLength(1);
    expect(w.committed()).toEqual(["'feat: add the currency field'"]);
    expect(w.opened[0]!.title).toBe("feat: add the currency field");
  });

  it("links the issue the session started from, so merging the PR closes it", async () => {
    const w = world();
    await runBlueprint(single(), { ...inputs, issue: githubIssue }, model, w.deps, w.emit);
    expect(w.opened[0]!.body).toBe("Implemented by Gustwork.\n\nFixes #12");
  });

  it("closes the issue from the last PR of a stack only", async () => {
    const w = world();
    await runBlueprint(stack, { ...inputs, plan, issue: githubIssue }, model, w.deps, w.emit);
    expect(w.opened[0]!.body).toMatch(/\n\nPart of #12$/);
    expect(w.opened[1]!.body).toMatch(/\n\nFixes #12$/);
  });

  it("says so when the last step of a stack needs no changes, since no PR then closes the issue", async () => {
    const w = world({ cleanAfter: 1, outputs: { "git rev-list --count 'gustwork/run-1/pr-1'..HEAD": "0" } });
    await runBlueprint(stack, { ...inputs, plan, issue: githubIssue }, model, w.deps, w.emit);
    expect(w.opened.map((o) => o.body.split("\n").at(-1))).toEqual(["Part of #12"]);
    expect(w.logs()).toContain('The last step needed no changes, so no pull request says "Fixes #12": close the issue by hand once the stack is merged');
  });

  it("puts the issue line first on Azure DevOps, which cuts a long description short", async () => {
    const w = world({ kind: "azure-devops" });
    await runBlueprint(single(), { ...inputs, issue: { ...githubIssue, tracker: "azure-devops" } }, model, w.deps, w.emit);
    expect(w.opened[0]!.body).toBe("Fixes #12\n\nImplemented by Gustwork.");
  });

  it("puts the configured labels on a PR, and asks nobody to review a draft", async () => {
    const w = world({ baseFiles: { ".gustwork/config.yml": "pullRequests:\n  labels: [gustwork, needs-review]\n", ".github/CODEOWNERS": "* @acme/platform\n/payments/ @priya\n" } });
    await runBlueprint(single(), inputs, model, w.deps, w.emit);
    expect(w.opened[0]).toMatchObject({ draft: true, labels: ["gustwork", "needs-review"], reviewers: [] });
    // The worker asks them once the draft is marked ready.
    const facts = w.events.find((e) => e.type === "pr.facts");
    expect(facts).toMatchObject({ reviewers: ["priya", "acme/platform"] });
    expect(facts).not.toHaveProperty("reviewersRequested");
  });

  it("asks the code owners of the changed files to review a PR that opens ready", async () => {
    const w = world({ baseFiles: { ".github/CODEOWNERS": "* @acme/platform\n/payments/ @priya\n" } });
    await runBlueprint(single(false), inputs, model, w.deps, w.emit);
    expect(w.opened[0]).toMatchObject({ draft: false, reviewers: ["priya", "acme/platform"] });
    expect(w.events.find((e) => e.type === "pr.facts")).toMatchObject({ reviewers: ["priya", "acme/platform"], reviewersRequested: true });
    expect(w.logs()).toContain("Asked priya, acme/platform to review #7");
  });

  it("asks the configured reviewers instead of the code owners, and logs the ones the host refused", async () => {
    const w = world({ baseFiles: { ".gustwork/config.yml": "pullRequests:\n  reviewers: ['@sam', ghost]\n", ".github/CODEOWNERS": "* @acme/platform\n" } });
    const res = await runBlueprint(single(false), inputs, model, w.deps, w.emit);
    expect(res.status).toBe("succeeded");
    expect(w.opened[0]!.reviewers).toEqual(["sam", "ghost"]);
    expect(w.logs()).toContain("GitHub didn't request a review from ghost: not a collaborator");
    // Only the reviewer the host took is said to have been asked.
    expect(w.logs()).toContain("Asked sam to review #7");
    // What the host said stays out of the PR the run reports.
    expect(res.pr).toEqual({ number: 7, url: "https://example.com/pr/7" });
  });

  it("leaves the request open for the worker when the host took none of the reviewers", async () => {
    const w = world({ baseFiles: { ".gustwork/config.yml": "pullRequests:\n  reviewers: [ghost]\n" } });
    await runBlueprint(single(false), inputs, model, w.deps, w.emit);
    expect(w.opened[0]!.reviewers).toEqual(["ghost"]);
    expect(w.logs().some((l) => l.startsWith("Asked "))).toBe(false);
    const facts = w.events.find((e) => e.type === "pr.facts");
    expect(facts).toMatchObject({ reviewers: ["ghost"] });
    expect(facts).not.toHaveProperty("reviewersRequested");
  });

  it("asks nobody when the repository configures an empty list", async () => {
    const w = world({ baseFiles: { ".gustwork/config.yml": "pullRequests:\n  reviewers: []\n", ".github/CODEOWNERS": "* @acme/platform\n" } });
    await runBlueprint(single(false), inputs, model, w.deps, w.emit);
    expect(w.opened[0]!.reviewers).toEqual([]);
    expect(w.events.find((e) => e.type === "pr.facts")).toMatchObject({ reviewers: [] });
  });
});

describe("pull request conventions", () => {
  it("parses the pullRequests section of .gustwork/config.yml, and refuses a pattern that is no regular expression", () => {
    expect(parseChecksConfig(`pullRequests:\n  titlePattern: '${CONVENTIONAL}'\n  labels: [gustwork]\n`).pullRequests).toEqual({ titlePattern: CONVENTIONAL, labels: ["gustwork"] });
    expect(parseChecksConfig("checks: []\n").pullRequests).toBeUndefined();
    expect(() => parseChecksConfig("pullRequests:\n  titlePattern: '(['\n")).toThrow();
    // Escapes plain JavaScript and commitlint accept, and unicode mode refuses, are patterns all the same.
    for (const [p, title] of [
      ["^[A-Z]+\\-\\d+: .+", "ENG-12: add the field"],
      ["^(feat|fix)(\\(.+\\))?\\!?: .+", "feat(api)!: drop the field"],
      ["^\\p{Lu}.+", "Élargir le champ"],
    ] as const) {
      expect(parseChecksConfig(`pullRequests:\n  titlePattern: '${p}'\n`).pullRequests?.titlePattern).toBe(p);
      expect(unmet({ titlePattern: p, labels: [] }, { title, commit: "", body: "" }, { title: true, commit: false, body: false })).toEqual([]);
      expect(unmet({ titlePattern: p, labels: [] }, { title: "nope", commit: "", body: "" }, { title: true, commit: false, body: false })).toEqual(["title"]);
    }
    expect(() => parseChecksConfig("pullRequests:\n  title: x\n")).toThrow();
  });

  it("uses the title pattern for commit messages unless they have their own", () => {
    const text = { title: "feat: a", commit: "wip\n\nfeat: not the first line", body: "b" };
    const all = { title: true, commit: true, body: true };
    expect(unmet({ titlePattern: CONVENTIONAL, labels: [] }, text, all)).toEqual(["commit"]);
    expect(unmet({ titlePattern: CONVENTIONAL, commitPattern: "^wip", labels: [] }, text, all)).toEqual([]);
    expect(unmet({ labels: [], template: "## Summary" }, text, all)).toEqual(["body"]);
    expect(unmet({ labels: [], template: "## Summary" }, text, { ...all, body: false })).toEqual([]);
  });

  it("looks for the template where each host keeps it", () => {
    expect(templatePaths("github")[0]).toBe(".github/pull_request_template.md");
    expect(templatePaths(undefined)).toEqual(templatePaths("github"));
    expect(templatePaths("gitlab")[0]).toBe(".gitlab/merge_request_templates/Default.md");
    expect(templatePaths("azure-devops")[0]).toBe(".azuredevops/pull_request_template.md");
    // Bitbucket keeps its default description in the repository's settings, not in a file.
    expect(templatePaths("bitbucket")).toEqual([]);
    expect(templatePaths("bitbucket-dc")).toEqual([]);
  });

  it("reads the model's answer, whatever surrounds the JSON", () => {
    expect(parsePrText('Here you go:\n```json\n{"title": "feat: a\\nsecond line", "commit": " c ", "body": ""}\n```')).toEqual({ title: "feat: a", commit: "c", body: undefined });
    expect(parsePrText("no json here")).toBeUndefined();
    expect(parsePrText("{not json}")).toBeUndefined();
  });

  it("names reviewers as a host's API takes them", () => {
    expect(reviewerNames(["@priya", "priya", " @acme/backend ", "Sam@example.com", "", "@"])).toEqual(["priya", "acme/backend", "Sam@example.com"]);
  });

  it("writes the issue line each tracker closes or links by", () => {
    const ticket = (tracker: "linear" | "jira"): TicketRef => ({ tracker, key: "ENG-123", id: "1", project: "ENG", url: "" });
    expect(issueLink(githubIssue, "github", "acme/api")).toBe("Fixes #12");
    expect(issueLink(githubIssue, undefined, "ACME/API", false)).toBe("Part of #12");
    expect(issueLink(githubIssue, "github", "acme/web")).toBe("Fixes acme/api#12");
    expect(issueLink({ ...githubIssue, tracker: "gitlab", repo: "acme/platform/api" }, "gitlab", "acme/platform/api")).toBe("Closes #12");
    expect(issueLink({ ...githubIssue, tracker: "azure-devops" }, "azure-devops", "acme/Payments/web")).toBe("Fixes #12");
    // Bitbucket Cloud has no issues any more: a session started from one before that links nothing (gustwork#394).
    expect(issueLink({ ...githubIssue, tracker: "bitbucket" }, "bitbucket", "acme/api")).toBeUndefined();
    // An issue on a host the repository isn't on can't be closed from there.
    expect(issueLink(githubIssue, "gitlab", "acme/api")).toBeUndefined();
    expect(issueLink(ticket("linear"), "github", "acme/api")).toBe("Fixes ENG-123");
    expect(issueLink(ticket("linear"), "github", "acme/api", false)).toBe("Part of ENG-123");
    expect(issueLink(ticket("jira"), "bitbucket-dc", "PAY/api")).toBe("Jira issue: ENG-123");
  });

  it("adds the issue line once", () => {
    expect(withIssueLink("Body.", "Fixes #12")).toBe("Body.\n\nFixes #12");
    expect(withIssueLink("", "Fixes #12")).toBe("Fixes #12");
    expect(withIssueLink("Body.", "Fixes #12", true)).toBe("Fixes #12\n\nBody.");
    expect(withIssueLink("Fixes #12, at last.", "Fixes #12", true)).toBe("Fixes #12, at last.");
    expect(withIssueLink("Body.", undefined)).toBe("Body.");
    expect(withIssueLink("Closes #12 for good.", "Fixes #12")).toBe("Closes #12 for good.");
    // A mention is not a closing keyword, and #120 is another issue.
    expect(withIssueLink("See #12.", "Fixes #12")).toBe("See #12.\n\nFixes #12");
    expect(withIssueLink("Fixes #120", "Fixes #12")).toBe("Fixes #120\n\nFixes #12");
    expect(withIssueLink("Relates to ENG-123.", "Jira issue: ENG-123")).toBe("Relates to ENG-123.");
  });
});
