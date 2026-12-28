import { describe, expect, it } from "vitest";
import { STARTER_TASKS, completedSteps, estimateRunCost, handOffCost, suggestMonthlyBudget, firstReadinessFix, formatDuration, modelProblem, setupChecklist, setupReadiness, setupRecordedComplete, starterPlan, type Gate, type ReadinessReport, type SetupFacts } from "../src/index";

const fresh: SetupFacts = {
  github: "none",
  installedRepos: null,
  models: 0,
  signIn: { sso: 0, email: false },
  people: 1,
  planApprovals: null,
  invites: { pending: 0, link: false },
  workspaces: 0,
  readiness: null,
  latestRun: null,
  firstPr: null,
  integrations: 0,
};
const state = (facts: Partial<SetupFacts>, skipped: string[] = [], seen: string[] = []) =>
  Object.fromEntries(setupChecklist({ ...fresh, ...facts }, new Set(skipped as never[]), new Set(seen as never[])).steps.map((s) => [s.id, s.state]));

const gate = (id: Gate["id"], status: Gate["status"], action?: Gate["action"]): Gate => ({ id, label: id, status, value: `${id} value`, why: "", action });
const report = (gates: Gate[]): ReadinessReport => ({ level: "supervised", gates, flaky: [], computedAt: "2026-12-02T00:00:00Z" });

describe("setup checklist", () => {
  it("asks whether plans need a teammate's approval, done once answered either way", () => {
    const step = (planApprovals: number | null) => setupChecklist({ ...fresh, planApprovals }).steps.find((s) => s.id === "approvals")!;
    expect(step(null)).toMatchObject({ state: "todo", optional: false, detail: "Not chosen yet. Until you choose, every plan needs 1 approval once a second person joins." });
    expect(step(0)).toMatchObject({ state: "done", verified: true, detail: "Plans go to an agent without waiting for approval." });
    expect(step(1)).toMatchObject({ state: "done", detail: "Plans need a teammate's approval before an agent starts." });
    // Asked before invitations go out, so the rule doesn't change under the owner when the second person joins.
    const ids = setupChecklist(fresh).steps.map((s) => s.id);
    expect(ids.indexOf("approvals")).toBeLessThan(ids.indexOf("invite"));
  });

  it("asks for a monthly budget right after the model, done once the organization has a budget row", () => {
    const step = (orgBudget: SetupFacts["orgBudget"]) => setupChecklist({ ...fresh, orgBudget }).steps.find((s) => s.id === "budget")!;
    expect(step(undefined)).toMatchObject({ state: "todo", optional: false, verified: true });
    expect(step(null)).toMatchObject({ state: "todo", detail: "No monthly budget yet. Agents spend without limit, and nobody is told how much." });
    expect(step({ amountUsd: 400, alertAt: [100, 80], blocks: false })).toMatchObject({
      state: "done",
      verified: true,
      detail: "Agents may spend $400 a month. Alerts at 80% and 100%; work continues past 100%.",
    });
    expect(step({ amountUsd: 2000, alertAt: [], blocks: true }).detail).toBe("Agents may spend $2,000 a month. No alerts; new sessions and hand-offs stop at 100%.");
    const ids = setupChecklist(fresh).steps.map((s) => s.id);
    expect(ids.indexOf("budget")).toBe(ids.indexOf("model") + 1);
    // Skippable like the others: skipped counts towards "complete", but is never recorded as done.
    const skipped = setupChecklist(fresh, new Set(["budget"] as const));
    expect(skipped.steps.find((s) => s.id === "budget")!.state).toBe("skipped");
    expect(completedSteps(skipped)).not.toContain("budget");
  });

  it("suggests a monthly budget from the team size and the model", () => {
    // One plan, hand-off and review: $0.50 + $3.30 + $0.64 on Sonnet 5.5 (docs/install/sizing-and-cost.md).
    expect(handOffCost("claude-sonnet-5-5")).toBeCloseTo(4.44, 2);
    expect(handOffCost("llama-3")).toBeNull();
    // 22 working days, one hand-off per person a day, rounded up to an amount people would type.
    expect(suggestMonthlyBudget(1, "claude-sonnet-5-5")).toBe(100); // 97.68
    expect(suggestMonthlyBudget(4, "claude-sonnet-5-5")).toBe(400); // 390.72
    expect(suggestMonthlyBudget(4, "claude-opus-5-5")).toBe(800); // 781.44
    expect(suggestMonthlyBudget(10, "claude-sonnet-5-5")).toBe(1000); // 976.80: the sizing guide's "roughly $1,000"
    expect(suggestMonthlyBudget(40, "claude-opus-5-5")).toBe(8000); // 7,814.40
    // Cheap models still get an amount whose 80% alert means something.
    expect(suggestMonthlyBudget(1, "claude-haiku-5-5")).toBe(50);
    // Nonsense team sizes count as one person.
    expect(suggestMonthlyBudget(0, "claude-sonnet-5-5")).toBe(100);
    expect(suggestMonthlyBudget(2.9, "claude-sonnet-5-5")).toBe(200);
    // No price, no suggestion.
    expect(suggestMonthlyBudget(4, "llama-3")).toBeNull();
    expect(suggestMonthlyBudget(4, null)).toBeNull();
    expect(suggestMonthlyBudget(Number.NaN, "claude-sonnet-5-5")).toBeNull();
  });

  it("isn't done with the model while the last system check failed for every enabled provider (gustwork#339)", () => {
    const a = { id: "a", name: "Anthropic", kind: "api", protocol: "anthropic", settings: {} } as const;
    const b = { id: "b", name: "Local", kind: "api", protocol: "openai", settings: {} } as const;
    const rejected = { id: "a", problem: "the API key was rejected (401)" };
    expect(modelProblem([a], [rejected])).toBe("Anthropic: the API key was rejected (401)");
    expect(modelProblem([a, b], [rejected, { id: "b", problem: "fetch failed" }])).toBe("Anthropic: the API key was rejected (401); Local: fetch failed");
    // One that works, or was added after the check, is enough. So is having no report, or one from before it named providers.
    expect(modelProblem([a, b], [rejected])).toBeNull();
    expect(modelProblem([a], [])).toBeNull();
    expect(modelProblem([a], undefined)).toBeNull();
    expect(modelProblem([], [rejected])).toBeNull();

    const step = (problem: string | null, seen: "model"[] = []) => setupChecklist({ ...fresh, models: 1, modelProblem: problem }, new Set(), new Set(seen)).steps.find((s) => s.id === "model")!;
    expect(step("Anthropic: the API key was rejected (401)", ["model"])).toMatchObject({ state: "todo", detail: "Anthropic: the API key was rejected (401)." });
    expect(step(null)).toMatchObject({ state: "done", detail: "1 provider enabled." });
  });

  it("isn't done with the model while agents can't run on any enabled provider (gustwork#403)", () => {
    const gemini = { id: "g", name: "Vertex", kind: "vertex", protocol: "openai", settings: { region: "global" } } as const;
    const claude = { id: "c", name: "Claude", kind: "vertex", protocol: "anthropic", settings: { region: "global" } } as const;
    const problem = modelProblem([gemini], []);
    expect(problem).toMatch(/^Vertex: Agents can't run on Gemini, .*[^.]$/);
    expect(modelProblem([gemini], undefined)).toBe(problem);
    const step = setupChecklist({ ...fresh, models: 1, modelProblem: problem }, new Set(), new Set(["model"])).steps.find((s) => s.id === "model")!;
    expect(step).toMatchObject({ state: "todo", detail: `${problem}.` });
    // One agents can run on is enough, unless the last check failed for it.
    expect(modelProblem([gemini, claude], [])).toBeNull();
    expect(modelProblem([gemini, claude], [{ id: "c", problem: "fetch failed" }])).toBe(`${problem}; Claude: fetch failed`);
  });

  it("starts with GitHub, and steps that depend on others wait", () => {
    const c = setupChecklist(fresh);
    expect(c.next?.id).toBe("github");
    expect(c.complete).toBe(false);
    expect(state({})).toEqual({ github: "todo", model: "todo", budget: "todo", sign_in: "todo", approvals: "todo", invite: "todo", workspace: "waiting", first_run: "waiting", integrations: "todo" });
  });

  it("verifies every step from live facts", () => {
    const c = setupChecklist({
      github: "app",
      installedRepos: 3,
      models: 1,
      orgBudget: { amountUsd: 400, alertAt: [80, 100], blocks: false },
      signIn: { sso: 1, email: false },
      people: 4,
      planApprovals: 0,
      invites: { pending: 0, link: false },
      workspaces: 1,
      readiness: null,
      latestRun: { id: "r", status: "succeeded" },
      firstPr: { url: "https://github.com/a/b/pull/1", at: new Date() },
      integrations: 1,
    });
    expect(c.steps.every((s) => s.state === "done")).toBe(true);
    expect(c.complete).toBe(true);
    expect(c.next).toBeNull();
    expect(c.steps.find((s) => s.id === "github")!.detail).toBe("The GitHub App can reach 3 repositories.");
    expect(c.steps.find((s) => s.id === "sign_in")!.detail).toBe("People sign in with single sign-on (1 provider).");
  });

  it("keeps the steps done without naming a workspace the person can't open", () => {
    const readiness = { workspace: "Payments", level: "supervised" as const, first: null };
    const facts = { ...fresh, workspaces: 2, readiness: null, firstWorkspaceHidden: true, firstPr: { url: null, at: new Date() } };
    const detail = (f: SetupFacts, id: string) => setupChecklist(f).steps.find((s) => s.id === id)!;
    expect(detail(facts, "workspace")).toMatchObject({ state: "done", detail: "2 workspaces." });
    expect(detail(facts, "first_run")).toMatchObject({ state: "done", detail: "Draft pull request opened." });
    // Even if a report slips in with it.
    expect(detail({ ...facts, readiness } as never, "workspace").detail).not.toContain("Payments");
  });

  it("doesn't count a personal token or an App installed nowhere as connected", () => {
    expect(state({ github: "token" }).github).toBe("todo");
    expect(state({ github: "app", installedRepos: 0 }).github).toBe("todo");
  });

  it("never treats an unchecked App as done, and never records it as completed", () => {
    // Home doesn't ask GitHub: the App exists, installations unknown.
    const unchecked = setupChecklist({ ...fresh, github: "app", installedRepos: null });
    const github = unchecked.steps.find((s) => s.id === "github")!;
    expect(github.state).toBe("todo");
    expect(github.verified).toBe(false);
    expect(completedSteps(unchecked)).not.toContain("github");
    expect(unchecked.steps.find((s) => s.id === "workspace")!.state).toBe("waiting");
    // Once Admin → Setup has seen it installed, other pages show that until they can check again.
    const seen = setupChecklist({ ...fresh, github: "app", installedRepos: null }, new Set(), new Set(["github"]));
    expect(seen.steps.find((s) => s.id === "github")!.state).toBe("done");
    expect(seen.steps.find((s) => s.id === "workspace")!.state).toBe("todo");
    expect(completedSteps(seen)).not.toContain("github");
    // A live check wins over an earlier one.
    expect(state({ github: "app", installedRepos: 0 }, [], ["github"]).github).toBe("todo");
  });

  it("counts invitations and the invite link as inviting people", () => {
    expect(state({ invites: { pending: 2, link: false } }).invite).toBe("done");
    expect(state({ invites: { pending: 0, link: true } }).invite).toBe("done");
  });

  it("is done with sign-in once email links or single sign-on work", () => {
    expect(state({ signIn: { sso: 0, email: true } }).sign_in).toBe("done");
    expect(state({ signIn: { sso: 0, email: false } }).sign_in).toBe("todo");
  });

  it("lets any step be skipped, and skipped steps count toward completion", () => {
    const c = setupChecklist({ ...fresh, github: "app", installedRepos: 1, models: 1, workspaces: 1, planApprovals: 0 }, new Set(["budget", "sign_in", "invite", "first_run"]));
    expect(c.complete).toBe(true);
    expect(c.done).toBe(4);
    expect(c.total).toBe(8);
  });

  it("a step that becomes true is done even if it was skipped", () => {
    expect(state({ models: 2 }, ["model"]).model).toBe("done");
  });

  it("says what to fix when the first run didn't open a pull request", () => {
    const c = setupChecklist({ ...fresh, github: "app", installedRepos: 1, models: 1, workspaces: 1, latestRun: { id: "r", status: "failed" } });
    const step = c.steps.find((s) => s.id === "first_run")!;
    expect(step.state).toBe("todo");
    expect(step.detail).toMatch(/didn't open a pull request/);
  });

  it("names the step a waiting step needs", () => {
    const steps = setupChecklist(fresh).steps;
    expect(steps.find((s) => s.id === "first_run")!.detail).toMatch(/First: add a model and create your first workspace\./);
    expect(steps.find((s) => s.id === "workspace")!.detail).toMatch(/First: connect GitHub\./);
  });

  it("shows the workspace's readiness and what to fix first", () => {
    const r = setupReadiness("acme/api", report([gate("coverage", "missing"), gate("local_checks", "missing", { kind: "agent", fix: "local_checks", label: "Add" }), gate("ci_speed", "needs_work")]));
    const c = setupChecklist({ ...fresh, github: "app", installedRepos: 1, workspaces: 1, readiness: r });
    expect(c.steps.find((s) => s.id === "workspace")!.detail).toBe("acme/api is supervised for agents. Fix first: local_checks (local_checks value).");
    expect(r.first?.fix).toBe("local_checks");
  });
});

describe("readiness", () => {
  it("fixes missing gates before weak ones, and what lets agents check themselves first", () => {
    expect(firstReadinessFix(report([gate("ci_speed", "needs_work"), gate("rules", "missing"), gate("types_lint", "missing")]))?.id).toBe("types_lint");
    expect(firstReadinessFix(report([gate("ci_speed", "needs_work"), gate("local_checks", "unknown")]))?.id).toBe("ci_speed");
    expect(firstReadinessFix(report([gate("local_checks", "good"), gate("coverage", "unknown")]))).toBeNull();
  });
});

describe("helpers", () => {
  it("formats durations", () => {
    expect(formatDuration(5_000)).toBe("1 min");
    expect(formatDuration(42 * 60_000)).toBe("42 min");
    expect(formatDuration(125 * 60_000)).toBe("2 h 5 min");
    expect(formatDuration(72 * 3_600_000)).toBe("3 days");
  });

  it("estimates cost for known models only", () => {
    expect(estimateRunCost("claude-sonnet-5-5")).toEqual({ model: "claude-sonnet-5-5", plan: 0.5, implement: 3.3, review: 0.64 });
    // The same list the gateway counts with, so a new model has an estimate as soon as it has a price (gustwork#398).
    for (const model of ["claude-opus-5-6", "claude-sonnet-5-6", "gpt-6.3-astra", "gemini-4-neon"]) expect(estimateRunCost(model)?.implement).toBeGreaterThan(0);
    expect(estimateRunCost("some-local-model")).toBeNull();
  });

  it("turns a starter task into a plan with a title the PR can use", () => {
    expect(starterPlan(STARTER_TASKS[0])).toMatch(/^# Add a missing test\n/);
  });
});

describe("on GitLab", () => {
  it("words the steps for GitLab and merge requests", () => {
    const c = setupChecklist({ ...fresh, host: "gitlab" });
    expect(c.steps[0]).toMatchObject({ id: "github", title: "Connect GitLab", state: "todo", detail: "Runs can't clone or open merge requests until GitLab is connected." });
    expect(c.steps.find((s) => s.id === "first_run")!.description).toContain("draft merge request");
    expect(c.steps.find((s) => s.id === "workspace")!.detail).toContain("First: connect GitLab");
  });
  it("is done once the token reaches a project", () => {
    expect(setupChecklist({ ...fresh, host: "gitlab", github: "app", installedRepos: 0 }).steps[0]!.state).toBe("todo");
    expect(setupChecklist({ ...fresh, host: "gitlab", github: "app", installedRepos: 2 }).steps[0]).toMatchObject({ state: "done", detail: "The GitLab token can reach 2 projects." });
    expect(setupChecklist({ ...fresh, host: "gitlab", github: "app", installedRepos: null }).steps[0]!.verified).toBe(false);
  });
});

describe("on Bitbucket", () => {
  it("words the steps for Bitbucket Cloud and Data Center", () => {
    const c = setupChecklist({ ...fresh, host: "bitbucket" });
    expect(c.steps[0]).toMatchObject({ id: "github", title: "Connect Bitbucket", state: "todo", detail: "Runs can't clone or open pull requests until Bitbucket is connected." });
    expect(c.steps[0]!.description).toContain("workspace, project or repository access token");
    // Neither edition has issues (gustwork#394).
    expect(c.steps.find((s) => s.id === "integrations")!.description).toContain("Slack and Jira");
    const dc = setupChecklist({ ...fresh, host: "bitbucket-dc" });
    expect(dc.steps[0]!.description).toContain("HTTP access token");
    expect(dc.steps.find((s) => s.id === "integrations")!.description).toContain("Slack and Jira");
    expect(dc.steps.find((s) => s.id === "workspace")!.description).toContain("the token can reach");
  });
  it("is done once the token reaches a repository", () => {
    expect(setupChecklist({ ...fresh, host: "bitbucket-dc", github: "app", installedRepos: 0 }).steps[0]!.state).toBe("todo");
    expect(setupChecklist({ ...fresh, host: "bitbucket-dc", github: "app", installedRepos: 3 }).steps[0]).toMatchObject({ state: "done", detail: "The Bitbucket token can reach 3 repositories." });
  });
});

describe("setupRecordedComplete", () => {
  const at = new Date();
  const row = (step: string, over: { completedAt?: Date | null; skippedAt?: Date | null } = { completedAt: at }) => ({ step, completedAt: null, skippedAt: null, ...over });
  const counted = ["github", "model", "budget", "sign_in", "approvals", "invite", "workspace", "first_run"];

  it("is not complete with no rows, or with a step neither seen done nor skipped", () => {
    expect(setupRecordedComplete([])).toBe(false);
    expect(setupRecordedComplete(counted.slice(1).map((s) => row(s)))).toBe(false);
    expect(setupRecordedComplete([...counted.slice(1).map((s) => row(s)), row("github", {})])).toBe(false);
  });

  it("is complete once every step that counts was seen done or skipped; optional steps don't hold it up", () => {
    expect(setupRecordedComplete(counted.map((s) => row(s)))).toBe(true);
    expect(setupRecordedComplete([...counted.slice(1).map((s) => row(s)), row("github", { skippedAt: at })])).toBe(true);
  });
});
