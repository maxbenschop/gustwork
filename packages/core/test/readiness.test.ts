import { describe, expect, it } from "vitest";
import {
  agentRunRecord,
  assessReadiness,
  ciDurations,
  detectToolchains,
  flakiness,
  readinessFixInstructions,
  type AgentRunRecord,
  type CommitChecks,
  type Gate,
  type ReadinessSignals,
} from "../src/index";

const NOW = "2026-12-02T12:00:00Z";
const t = (min: number) => new Date(Date.parse("2026-12-01T10:00:00Z") + min * 60_000).toISOString();
const check = (name: string, conclusion: string | null, start: number, end: number) => ({ name, conclusion, startedAt: t(start), completedAt: conclusion === null ? null : t(end) });

/** A commit whose checks run `minutes` long and pass. */
const green = (sha: string, minutes: number, names = ["test", "lint"]): CommitChecks => ({ sha, checks: names.map((n) => check(n, "success", 0, minutes)) });

const READY_FILES = [".gustwork/lint.sh", "tsconfig.json", "packages/a/tsconfig.json", "AGENTS.md", "apps/web/AGENTS.md", "codecov.yml", "src/index.ts"];
const signals = (over: Partial<ReadinessSignals> = {}): ReadinessSignals => ({
  files: READY_FILES,
  commits: Array.from({ length: 10 }, (_, i) => green(`c${i}`, 6)),
  runs: [],
  now: NOW,
  ...over,
});
const gate = (gates: Gate[], id: Gate["id"]) => gates.find((g) => g.id === id)!;

describe("assessReadiness", () => {
  it("rates a repo with every gate in place as Ready", () => {
    const r = assessReadiness(signals());
    expect(r.level).toBe("ready");
    expect(gate(r.gates, "local_checks").status).toBe("good");
    expect(gate(r.gates, "types_lint")).toMatchObject({ status: "good", value: "TypeScript; lint passing" });
    expect(gate(r.gates, "ci_speed")).toMatchObject({ status: "good", value: "p50 6 min, p90 6 min over 10 commits" });
    expect(gate(r.gates, "rules")).toMatchObject({ status: "good", value: "2 files, 1 scoped to a directory" });
    expect(gate(r.gates, "coverage").status).toBe("good");
  });

  it("gives every gate that isn't good an action", () => {
    const r = assessReadiness(signals({ files: ["README.md"], commits: [] }));
    for (const g of r.gates) if (g.status !== "good" && g.status !== "unknown") expect(g.action, g.id).toBeDefined();
    expect(gate(r.gates, "local_checks").action).toEqual({ kind: "agent", fix: "local_checks", label: "Add local checks" });
  });

  it("is Not ready without a type checker or linter, or without CI", () => {
    expect(assessReadiness(signals({ files: [".gustwork/lint.sh", "AGENTS.md"] })).level).toBe("not_ready");
    expect(assessReadiness(signals({ commits: [] })).level).toBe("not_ready");
  });

  it("is Supervised when local checks or rules are missing", () => {
    expect(assessReadiness(signals({ files: READY_FILES.filter((f) => f !== ".gustwork/lint.sh") })).level).toBe("supervised");
    expect(assessReadiness(signals({ files: READY_FILES.filter((f) => !f.endsWith("AGENTS.md")) })).level).toBe("supervised");
  });

  it("counts .gustwork/config.yml with checks as local checks, and flags one without checks or that doesn't parse", () => {
    const files = [...READY_FILES.filter((f) => f !== ".gustwork/lint.sh"), ".gustwork/config.yml"];
    const good = assessReadiness(signals({ files, checksConfig: "checks:\n  - pnpm lint\n" }));
    expect(gate(good.gates, "local_checks").status).toBe("good");
    expect(good.level).toBe("ready");
    for (const checksConfig of ["autofix:\n  - pnpm prettier --write .\n", "checks: [\n", "chekcs:\n  - pnpm lint\n"]) {
      const r = assessReadiness(signals({ files, checksConfig }));
      expect(gate(r.gates, "local_checks"), checksConfig).toMatchObject({ status: "needs_work", action: { kind: "agent", fix: "local_checks" } });
      expect(r.level).toBe("supervised");
    }
  });

  it("flags slow CI and judges it by p50", () => {
    const commits = [...Array.from({ length: 5 }, (_, i) => green(`s${i}`, 25)), ...Array.from({ length: 4 }, (_, i) => green(`f${i}`, 5))];
    const g = gate(assessReadiness(signals({ commits })).gates, "ci_speed");
    expect(g.status).toBe("needs_work");
    expect(g.value).toMatch(/^p50 25 min/);
  });

  it("says a lint toolchain that never runs in CI needs work", () => {
    const commits = [green("a", 5, ["test"])];
    expect(gate(assessReadiness(signals({ commits })).gates, "types_lint")).toMatchObject({ status: "needs_work", value: "TypeScript found, but no lint or type check runs in CI" });
  });

  it("says a lint check failing on the base branch needs work", () => {
    const commits = [{ sha: "a", checks: [check("lint", "failure", 0, 1), check("test", "success", 0, 3)] }];
    expect(gate(assessReadiness(signals({ commits })).gates, "types_lint").value).toBe("lint failing on the base branch");
  });

  it("degrades to unknown, not to failure, when GitHub couldn't be read", () => {
    const r = assessReadiness(signals({ files: null, commits: null }));
    expect(r.gates.filter((g) => g.id !== "agent_outcomes").every((g) => g.status === "unknown")).toBe(true);
    expect(r.level).toBe("supervised");
  });

  it("reads local check time from Gustwork's runs", () => {
    const runs: AgentRunRecord[] = [10, 20, 200].map((s) => ({ status: "succeeded", createdAt: NOW, ciRounds: 1, localCheckSeconds: s }));
    expect(gate(assessReadiness(signals({ runs })).gates, "local_checks")).toMatchObject({ status: "good", value: "Median 20 s over 3 runs" });
    const slow = runs.map((r) => ({ ...r, localCheckSeconds: 120 }));
    expect(gate(assessReadiness(signals({ runs: slow })).gates, "local_checks").status).toBe("needs_work");
  });

  it("measures test selection as the share of agent pushes that used it", () => {
    const files = [...READY_FILES, ".gustwork/config.yml"];
    const config = (select: string) => `checks: [pnpm lint]\ntests:\n  select: ${select}\n  run: pnpm vitest run {files}\n`;
    const run = (selected: number, total: number): AgentRunRecord => ({ status: "succeeded", createdAt: NOW, ciRounds: 1, localCheckSeconds: 5, tests: { selected, total } });
    const sel = (over: Partial<ReadinessSignals>) => gate(assessReadiness(signals({ files, ...over })).gates, "test_selection");
    expect(sel({ files: READY_FILES }).status).toBe("missing");
    expect(sel({ checksConfig: "checks: [pnpm lint]\n" }).status).toBe("missing");
    expect(sel({ checksConfig: config("off") }).status).toBe("needs_work");
    expect(sel({ checksConfig: config("auto") })).toMatchObject({ status: "unknown", value: "Configured; no agent pushes have run tests yet" });
    expect(sel({ checksConfig: config("auto"), runs: [run(4, 5), run(5, 5)] })).toMatchObject({ status: "good", value: "90% of 10 pushes used selection" });
    expect(sel({ checksConfig: config("auto"), runs: [run(1, 5)] })).toMatchObject({ status: "needs_work", value: "20% of 5 pushes used selection" });
  });
});

describe("flakiness", () => {
  it("counts a check that failed then passed on the same commit", () => {
    const commits: CommitChecks[] = [
      { sha: "a", checks: [check("e2e", "failure", 0, 5), check("e2e", "success", 10, 15), check("unit", "success", 0, 3)] },
      { sha: "b", checks: [check("e2e", "success", 0, 5), check("unit", "failure", 0, 3)] },
    ];
    const f = flakiness(commits);
    expect(f.pairs).toBe(4);
    expect(f.rate).toBe(0.25);
    expect(f.checks).toEqual([{ name: "e2e", flakes: 1, runs: 2 }]);
  });

  it("puts a flaky repo at Not ready and offers the flaky-test fixer", () => {
    const commits = Array.from({ length: 5 }, (_, i) => ({ sha: `c${i}`, checks: [check("lint", "success", 0, 1), check("e2e", i < 2 ? "failure" : "success", 0, 5), ...(i < 2 ? [check("e2e", "success", 6, 9)] : [])] }));
    const r = assessReadiness(signals({ commits }));
    expect(gate(r.gates, "ci_reliability")).toMatchObject({ status: "needs_work", action: { kind: "agent", fix: "flaky_tests" } });
    expect(r.level).toBe("not_ready");
    expect(readinessFixInstructions("flaky_tests", r)).toContain('- "e2e": flaky on 2 of 5 recent commits');
  });
});

describe("ciDurations", () => {
  it("uses the first attempt of each check and skips commits still running", () => {
    const commits: CommitChecks[] = [
      { sha: "a", checks: [check("e2e", "failure", 0, 5), check("e2e", "success", 10, 20), check("unit", "success", 0, 3)] },
      { sha: "b", checks: [check("unit", null, 0, 0)] },
    ];
    expect(ciDurations(commits)).toEqual([5 * 60]);
  });

  it("doesn't count the wait until a late re-run as CI time", () => {
    const nextDay = 24 * 60;
    const commits: CommitChecks[] = [
      { sha: "a", checks: [check("A", "success", 0, 5), check("B", "failure", 0, 6), check("B", "success", nextDay, nextDay + 6)] },
    ];
    expect(ciDurations(commits)).toEqual([6 * 60]);
  });
});

describe("detectToolchains", () => {
  it("finds config files at any depth but ignores node_modules", () => {
    expect(detectToolchains(["api/mypy.ini", "web/eslint.config.js", "node_modules/x/tsconfig.json", "sorbet/config", "go.mod"])).toEqual(["ESLint", "mypy", "Sorbet", "Go"]);
  });
});

describe("agentRunRecord", () => {
  it("takes CI rounds and lint time from a run's events", () => {
    const at = (s: number) => new Date(Date.parse(NOW) + s * 1000).toISOString();
    const r = agentRunRecord({ status: "needs_human", createdAt: NOW }, [
      { event: { type: "step.started", step: "lint", kind: "run" }, createdAt: at(0) },
      { event: { type: "step.finished", step: "lint", ok: true }, createdAt: at(42) },
      { event: { type: "log", step: "ci", message: "CI round 1: failure" }, createdAt: at(100) },
      { event: { type: "log", step: "ci", message: "CI round 2: failure" }, createdAt: at(200) },
    ]);
    expect(r).toEqual({ status: "needs_human", createdAt: NOW, ciRounds: 2, localCheckSeconds: 42 });
  });

  it("times the checks step and counts which pushes' tests used selection", () => {
    const at = (s: number) => new Date(Date.parse(NOW) + s * 1000).toISOString();
    const tests = (ran: string, attempt: number, reason?: string) => ({ event: { type: "tests.finished", step: "checks", attempt, ran, reason }, createdAt: at(20) });
    const r = agentRunRecord({ status: "succeeded", createdAt: NOW }, [
      { event: { type: "step.started", step: "checks", kind: "checks" }, createdAt: at(0) },
      tests("selected", 1),
      tests("selected", 2), // a retry after the fix attempt: same push
      tests("full", 1),
      tests("none", 1, "No test depends on the changed files"),
      tests("none", 1, "Coverage map missing. No full test command is set (tests.full), so no tests ran here"),
      { event: { type: "step.finished", step: "checks", ok: true }, createdAt: at(30) },
    ]);
    expect(r).toMatchObject({ localCheckSeconds: 30, tests: { selected: 2, total: 3 } });
  });
});

describe("agent outcomes", () => {
  const run = (status: AgentRunRecord["status"], daysAgo: number): AgentRunRecord => ({ status, createdAt: new Date(Date.parse(NOW) - daysAgo * 86_400_000).toISOString(), ciRounds: 1, localCheckSeconds: null });

  it("is unknown with too few runs", () => {
    expect(gate(assessReadiness(signals({ runs: [run("succeeded", 1)] })).gates, "agent_outcomes").status).toBe("unknown");
  });

  it("reports the needs-human rate and whether it is improving", () => {
    const runs = [run("needs_human", 20), run("needs_human", 20), run("succeeded", 20), run("succeeded", 2), run("succeeded", 2), run("succeeded", 2)];
    const g = gate(assessReadiness(signals({ runs })).gates, "agent_outcomes");
    expect(g).toMatchObject({ status: "good", value: "33% handed back to a human, 1.0 CI rounds per run, 6 runs, improving" });
  });

  it("counts a run a person took over as handed back", () => {
    const runs = [run("taken_over", 1), run("taken_over", 1), run("succeeded", 1)];
    expect(gate(assessReadiness(signals({ runs })).gates, "agent_outcomes")).toMatchObject({ status: "needs_work", value: expect.stringMatching(/^67% handed back/) });
  });

  it("needs work when agents hand back most of their work", () => {
    const runs = [run("needs_human", 1), run("failed", 1), run("succeeded", 1)];
    expect(gate(assessReadiness(signals({ runs })).gates, "agent_outcomes").status).toBe("needs_work");
  });
});

describe("readinessFixInstructions", () => {
  it("asks for fast checks in .gustwork/config.yml", () => {
    const text = readinessFixInstructions("local_checks", assessReadiness(signals()));
    expect(text).toContain("`.gustwork/config.yml`");
    expect(text).not.toContain("lint.sh");
    expect(text).toContain("under 60 seconds");
  });

  it("tells both fixes to leave workflow files alone", () => {
    const r = assessReadiness(signals());
    for (const fix of ["local_checks", "flaky_tests"] as const) expect(readinessFixInstructions(fix, r)).toContain(".github/workflows/");
  });
});

describe("types and lint in a catch-all CI job", () => {
  it("counts a type check run by a job with a generic name", () => {
    const commits = [green("a", 3, ["check"])];
    const ciConfig = "jobs:\n  check:\n    steps:\n      - run: pnpm typecheck\n";
    expect(gate(assessReadiness(signals({ commits, ciConfig })).gates, "types_lint")).toMatchObject({ status: "good", value: "TypeScript; check passing" });
    expect(gate(assessReadiness(signals({ commits, ciConfig: "run: pnpm test" })).gates, "types_lint").status).toBe("needs_work");
  });
});
