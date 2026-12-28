import { describe, expect, it } from "vitest";
import { appendTrend, buildReport, ciRounds, describeEvent, formatMs, formatUsd, pullRequestsOf, renderReport, renderTimeline, renderTrend, trendEntry, type RunSummary, type ScenarioResult } from "../src/report";

const log = (message: string) => ({ at: "2026-01-01T00:00:00Z", event: { type: "log", step: "ci", message } });
const run = (over: Partial<RunSummary> = {}): RunSummary => ({
  id: "11111111-2222-3333-4444-555555555555",
  blueprint: "implement-plan",
  status: "succeeded",
  wallMs: 600_000,
  costUsd: 0.4,
  inputTokens: 1000,
  outputTokens: 200,
  modelCalls: 12,
  ciRounds: 2,
  ciFailures: 1,
  pullRequests: ["https://github.com/acme/fixture/pull/7"],
  timeline: "runs/11111111-2222-3333-4444-555555555555.md",
  events: "runs/11111111-2222-3333-4444-555555555555.json",
  ...over,
});
const scenario = (over: Partial<ScenarioResult> = {}): ScenarioResult => ({
  id: "40-ci-fix",
  title: "CI fails once and the agent fixes it",
  status: "passed",
  startedAt: "2026-01-01T00:00:00.000Z",
  wallMs: 900_000,
  steps: [{ name: "Plan the change", status: "passed", ms: 120_000 }],
  runs: [run()],
  ...over,
});
const meta = { startedAt: "2026-01-01T00:00:00.000Z", finishedAt: "2026-01-01T00:30:00.000Z", commit: "0123456789abcdef", ref: "main", images: "build", model: "claude-haiku-5-5" };

describe("ciRounds", () => {
  it("counts the engine's CI round lines and the failing ones", () => {
    expect(ciRounds([log("CI round 1: failure"), log("Fixing CI"), log("CI round 2: success")])).toEqual({ rounds: 2, failures: 1 });
  });
  it("counts every pull request of a stack and ignores other events", () => {
    const events = [log("CI round 1: success"), { at: "", event: { type: "pr.opened", number: 2, url: "u" } }, log("CI round 1: success"), log("About CI round 3: success")];
    expect(ciRounds(events)).toEqual({ rounds: 2, failures: 0 });
  });
});

it("pullRequestsOf lists each opened pull request once", () => {
  const opened = (url: string) => ({ at: "", event: { type: "pr.opened", number: 1, url } });
  expect(pullRequestsOf([opened("a"), opened("b"), opened("a"), log("x")])).toEqual(["a", "b"]);
});

describe("buildReport", () => {
  it("adds up wall time, cost and CI rounds", () => {
    const r = buildReport([scenario(), scenario({ id: "10-plan-to-pr", runs: [run({ costUsd: 0.1, ciRounds: 1, ciFailures: 0 })] })], meta);
    expect(r.ok).toBe(true);
    expect(r.totals).toMatchObject({ scenarios: 2, passed: 2, failed: 0, wallMs: 1_800_000, ciRounds: 3, ciFailures: 1, runs: 2 });
    expect(r.totals.costUsd).toBeCloseTo(0.5);
  });
  it("is not green when a scenario failed or never ran", () => {
    expect(buildReport([scenario(), scenario({ status: "failed" })], meta).ok).toBe(false);
    const r = buildReport([scenario(), scenario({ status: "not_run", runs: [], steps: [] })], meta);
    expect(r.ok).toBe(false);
    expect(r.totals.failed).toBe(1);
  });
  it("is not green when nothing ran", () => {
    expect(buildReport([], meta).ok).toBe(false);
    expect(buildReport([scenario({ status: "skipped" })], meta).ok).toBe(false);
  });
  it("has no total cost when a run's model has no price", () => {
    expect(buildReport([scenario({ runs: [run(), run({ costUsd: null })] })], meta).totals.costUsd).toBeNull();
  });
});

describe("renderReport", () => {
  it("lists each scenario with its result, time, cost, CI rounds and pull requests", () => {
    const md = renderReport(buildReport([scenario()], meta));
    expect(md).toContain("# Gustwork end-to-end suite: passed");
    expect(md).toContain("| CI fails once and the agent fixes it | Passed | 15m 00s | $0.400 | 2 | [#7](https://github.com/acme/fixture/pull/7) |");
    expect(md).toContain("| Plan the change | Passed | 2m 00s |");
  });
  it("links a failing step to the timeline and events of the run it waited on, the logs and the trace", () => {
    const other = run({ id: "99999999-0000-0000-0000-000000000000", timeline: "runs/9.md", events: "runs/9.json", pullRequests: [] });
    const failed = scenario({
      status: "failed",
      steps: [{ name: "Hand off", status: "failed", ms: 5000, error: "The implementation run: the run ended as needs_human", runId: run().id }],
      runs: [run({ status: "needs_human" }), other],
      logs: { worker: "logs/40-ci-fix.worker.log", web: "logs/40-ci-fix.web.log" },
      trace: "playwright/40/trace.zip",
    });
    const md = renderReport(buildReport([failed], meta), { artifactUrl: "https://ci/artifact", excerpts: { [run().id]: "  1m 02s  NEEDS A HUMAN: CI still failing" } });
    expect(md).toContain("# Gustwork end-to-end suite: failed");
    expect(md).toContain("**Failed step: Hand off**");
    expect(md).toContain("the run ended as needs_human");
    expect(md).toContain("[run timeline](runs/11111111-2222-3333-4444-555555555555.md) ([events](runs/11111111-2222-3333-4444-555555555555.json))");
    expect(md).toContain("[worker log](logs/40-ci-fix.worker.log)");
    expect(md).toContain("[browser trace](playwright/40/trace.zip)");
    expect(md).toContain("[report artifact](https://ci/artifact)");
    expect(md).toContain("NEEDS A HUMAN: CI still failing");
  });
  it("names files by path instead of linking them in the CI job summary, where a relative link leads nowhere", () => {
    const failed = scenario({
      status: "failed",
      steps: [{ name: "Hand off", status: "failed", ms: 5000, error: "needs_human", runId: run().id }],
      runs: [run({ status: "needs_human" })],
      logs: { worker: "logs/40-ci-fix.worker.log", web: "logs/40-ci-fix.web.log" },
      trace: "playwright/40/trace.zip",
    });
    const md = renderReport(buildReport([failed], meta), { artifactUrl: "https://ci/artifact", links: false });
    expect(md).toContain("run timeline `runs/11111111-2222-3333-4444-555555555555.md` (events `runs/11111111-2222-3333-4444-555555555555.json`)");
    expect(md).toContain("worker log `logs/40-ci-fix.worker.log`");
    expect(md).toContain("browser trace `playwright/40/trace.zip`");
    expect(md).toContain("| 11111111 | ");
    // What does resolve on GitHub stays a link.
    expect(md).toContain("[report artifact](https://ci/artifact)");
    expect(md).toContain("[pull request](https://github.com/acme/fixture/pull/7)");
    expect(md).not.toMatch(/\]\((?!https?:)/);
  });
  it("falls back to the scenario's last run when the step wasn't waiting on one", () => {
    const failed = scenario({ status: "failed", steps: [{ name: "Comment", status: "failed", ms: 1, error: "no popover" }] });
    expect(renderReport(buildReport([failed], meta))).toContain("[run timeline](runs/11111111-2222-3333-4444-555555555555.md)");
  });
  it("says a scenario did not run and keeps a table cell on one line", () => {
    const md = renderReport(buildReport([scenario({ status: "not_run", title: "A | B\nC", steps: [], runs: [] })], meta));
    expect(md).toContain("| A \\| B C | Did not run |");
  });
});

it("renderTimeline writes one line per event with the time since the run was created", () => {
  const md = renderTimeline({ id: "r1", blueprint: "plan", status: "failed", error: "boom", createdAt: "2026-01-01T00:00:00Z" }, [
    { at: "2026-01-01T00:00:05Z", event: { type: "step.started", step: "clone", kind: "git" } },
    { at: "2026-01-01T00:01:05Z", event: { type: "needs_human", reason: "CI still failing after 2 rounds:" } },
  ]);
  expect(md).toContain("      5s  step clone started (git)");
  expect(md).toContain("  1m 05s  NEEDS A HUMAN: CI still failing after 2 rounds:");
  expect(md).toContain("boom");
});

it("describeEvent names what matters and never throws on an unknown event", () => {
  expect(describeEvent({ type: "check.finished", phase: "check", name: "tsc", ok: false, attempt: 1, output: "x\n  y" })).toBe('check "tsc" FAILED (attempt 1): x y');
  expect(describeEvent({ type: "tests.finished", ran: "selected", count: 2, total: 9, by: "map" })).toBe("tests: ran selected (2 of 9 files, by map)");
  expect(describeEvent({ type: "review.posted", number: 7, findings: 2, blocking: 1 })).toBe("AI review posted on #7: 2 findings, 1 blocking");
  expect(describeEvent({ type: "review.posted", number: 7, findings: 0, blocking: 0, incomplete: true })).toBe("AI review posted on #7: INCOMPLETE, 0 findings, 0 blocking");
  expect(describeEvent({ type: "something.new", a: 1 })).toBe('something.new {"a":1}');
});

it("formats durations and money", () => {
  expect([formatMs(null), formatMs(9400), formatMs(125_000), formatMs(3_725_000)]).toEqual(["n/a", "9s", "2m 05s", "1h 02m"]);
  expect([formatUsd(null), formatUsd(0.0421), formatUsd(3.5)]).toEqual(["no price", "$0.042", "$3.50"]);
});

describe("trend", () => {
  const entry = (at: string, ok = true) => ({ ...trendEntry(buildReport([scenario({ status: ok ? "passed" : "failed" })], { ...meta, startedAt: at })), at });
  it("keeps one entry per run, oldest first, and drops the oldest past the limit", () => {
    let trend = appendTrend([], entry("2026-01-02T00:00:00.000Z"));
    trend = appendTrend(trend, entry("2026-01-01T00:00:00.000Z"));
    trend = appendTrend(trend, entry("2026-01-02T00:00:00.000Z", false));
    expect(trend.map((t) => [t.at.slice(0, 10), t.ok])).toEqual([["2026-01-01", true], ["2026-01-02", false]]);
    expect(appendTrend(trend, entry("2026-01-03T00:00:00.000Z"), 2).map((t) => t.at.slice(0, 10))).toEqual(["2026-01-02", "2026-01-03"]);
  });
  it("records each scenario's status, time, cost and CI rounds", () => {
    expect(entry("2026-01-01T00:00:00.000Z").scenarios["40-ci-fix"]).toEqual({ status: "passed", wallMs: 900_000, costUsd: 0.4, ciRounds: 2 });
  });
  it("renders newest first and names the scenarios that failed", () => {
    const md = renderTrend([entry("2026-01-01T00:00:00.000Z"), entry("2026-01-02T00:00:00.000Z", false)]);
    expect(md).toContain("1 of the last 2 runs passed");
    expect(md.indexOf("2026-01-02 00:00")).toBeLessThan(md.indexOf("2026-01-01 00:00"));
    expect(md).toMatch(/2026-01-02 00:00 .*Failed.*40-ci-fix \|/);
  });
});
