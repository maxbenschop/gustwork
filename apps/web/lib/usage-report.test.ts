import { describe, expect, it } from "vitest";
import { chargeback, chargebackCsv, GROUPS, costPerPr, formatHours, groupUsage, parseMonth, recentMonths, runCost, totalUsage, usageCsv, type UsageCalls, type UsageRun } from "./usage-report";

const HOUR = 3_600_000;
const run = (over: Partial<UsageRun> & { id: string }): UsageRun => ({
  workspace: { id: "w1", name: "api" },
  team: { id: "t1", name: "Payments" },
  person: { id: "u1", name: "Ada" },
  blueprint: "implement",
  model: "claude-sonnet-5-5",
  status: "succeeded",
  prUrl: null,
  sandboxMs: 0,
  sandboxRateUsd: null,
  startedInPeriod: true,
  ...over,
});
const calls = (runId: string | null, costUsd: number, over: Partial<UsageCalls> = {}): UsageCalls => ({ runId, model: "claude-sonnet-5-5", costUsd, tokens: 1000, unpriced: 0, ...over });

describe("groupUsage", () => {
  const runs = [
    run({ id: "r1", prUrl: "https://x/pr/1", sandboxMs: HOUR, sandboxRateUsd: 0.5 }),
    run({ id: "r2", status: "failed", sandboxMs: HOUR / 2, sandboxRateUsd: 0.5, workspace: { id: "w2", name: "web" }, person: { id: "u2", name: "Bo" } }),
    // Started last month: its calls this month count, but not the run, its PR or its sandbox time.
    run({ id: "r3", startedInPeriod: false, prUrl: "https://x/pr/3", sandboxMs: HOUR, sandboxRateUsd: 1 }),
    run({ id: "r4", team: null, sandboxMs: HOUR }),
  ];
  const rows = [calls("r1", 2), calls("r1", 1, { model: "claude-haiku-5-5" }), calls("r2", 3), calls("r3", 4), calls(null, 0.25), calls("r4", 0, { unpriced: 2 })];

  it("adds model spend from the gateway and sandbox time per team", () => {
    const g = groupUsage(runs, rows, "teams");
    const payments = g.find((x) => x.key === "t1")!;
    expect(payments).toMatchObject({ runs: 2, prs: 1, modelUsd: 10, sandboxMs: 1.5 * HOUR, sandboxUsd: 0.75, totalUsd: 10.75, failedUsd: 3.25, tokens: 4000 });
    expect(g.find((x) => x.key === "none" && x.name === "No team")).toMatchObject({ runs: 1, sandboxUnpricedMs: HOUR, unpriced: 2 });
    expect(g.find((x) => x.name === "Outside a run")).toMatchObject({ modelUsd: 0.25, runs: 0 });
    // Most expensive first.
    expect(g[0]!.key).toBe("t1");
  });

  it("splits spend by the model each call used, and runs by the model they started with", () => {
    const g = groupUsage(runs, rows, "models");
    expect(g.find((x) => x.key === "claude-haiku-5-5")).toMatchObject({ modelUsd: 1, runs: 0 });
    expect(g.find((x) => x.key === "claude-sonnet-5-5")).toMatchObject({ runs: 3, modelUsd: 9.25 });
  });

  it("groups by workspace and person, and adds up to the same total every way", () => {
    const total = totalUsage(groupUsage(runs, rows, "teams")).totalUsd;
    for (const group of ["workspaces", "people", "models", "blueprints"] as const) {
      expect(totalUsage(groupUsage(runs, rows, group)).totalUsd).toBeCloseTo(total, 10);
    }
    expect(groupUsage(runs, rows, "people").find((x) => x.key === "u2")).toMatchObject({ runs: 1, modelUsd: 3, failedUsd: 3.25 });
  });
});

describe("costPerPr", () => {
  it("divides the total by the PRs opened, and has none without PRs", () => {
    expect(costPerPr({ totalUsd: 12, prs: 3 })).toBe(4);
    expect(costPerPr({ totalUsd: 12, prs: 0 })).toBeNull();
  });
});

describe("runCost", () => {
  const phase = { phase: "implement", model: "m", calls: 1, input: 1, output: 1, cacheRead: 0, cacheWrite: 0 };
  it("adds sandbox time at the run's own rate", () => {
    expect(runCost([{ ...phase, costUsd: 1, unpriced: 0 }], { ms: HOUR, rateUsd: 0.4 })).toMatchObject({ modelUsd: 1, sandboxUsd: 0.4, totalUsd: 1.4, partial: false });
  });
  it("says the total is partial when calls or sandbox time have no price", () => {
    expect(runCost([{ ...phase, costUsd: 1, unpriced: 1 }], { ms: 0, rateUsd: null }).partial).toBe(true);
    expect(runCost([{ ...phase, costUsd: 1, unpriced: 0 }], { ms: HOUR, rateUsd: null })).toMatchObject({ partial: true, sandboxUsd: null, totalUsd: 1 });
    expect(runCost([], { ms: 0, rateUsd: null }).partial).toBe(false);
  });
});

describe("usageCsv", () => {
  it("writes plain numbers and neutralises names a spreadsheet would run", () => {
    const [g] = groupUsage([run({ id: "r1", workspace: { id: "w", name: "=HYPERLINK(\"x\")" }, prUrl: "p", sandboxMs: HOUR, sandboxRateUsd: 1 })], [calls("r1", 2)], "workspaces");
    const csv = usageCsv("workspaces", [g!]).split("\r\n");
    expect(csv[0]).toMatch(/^Workspace,Runs,PRs opened,/);
    expect(csv[1]).toBe(`"'=HYPERLINK(""x"")",1,1,1000,2.0000,1.000,1.0000,3.0000,3.0000,0.0000,0`);
  });
});

describe("months and hours", () => {
  const now = new Date("2026-12-15T10:00:00Z");
  it("offers this month and the five before, and falls back to this month", () => {
    expect(recentMonths(now)).toEqual(["2026-12", "2026-11", "2026-10", "2026-09", "2026-08", "2026-07"]);
    expect(parseMonth("2026-10", now).toISOString()).toBe("2026-10-01T00:00:00.000Z");
    expect(parseMonth("2020-01", now).toISOString()).toBe("2026-12-01T00:00:00.000Z");
    expect(parseMonth(undefined, now).toISOString()).toBe("2026-12-01T00:00:00.000Z");
  });
  it("formats sandbox time", () => {
    expect(formatHours(0)).toBe("0 h");
    expect(formatHours(30_000)).toBe("<1 min");
    expect(formatHours(12 * 60_000)).toBe("12 min");
    expect(formatHours(1.5 * HOUR)).toBe("1.5 h");
    expect(formatHours(42 * HOUR)).toBe("42 h");
  });
});

describe("chargeback (HALL-78, docs/business-units.md)", () => {
  const payments = { id: "bu1", name: "Payments" };
  const runs = [
    run({ id: "r1", unit: payments, costCentre: "CC-PAY", sandboxMs: HOUR, sandboxRateUsd: 0.37 }),
    run({ id: "r2", team: { id: "t2", name: "Checkout" }, unit: payments, costCentre: "CC-CHK", status: "failed" }),
    run({ id: "r3", team: { id: "t3", name: "Platform" }, sandboxMs: HOUR / 4, sandboxRateUsd: 1.1 }),
    run({ id: "r4", team: null, startedInPeriod: false, sandboxMs: HOUR, sandboxRateUsd: 5 }),
  ];
  const rows = [calls("r1", 1.2345), calls("r2", 0.3333), calls("r2", 0.0003, { model: "claude-haiku-5-5" }), calls("r3", 7.7777), calls("r4", 0.9), calls(null, 0.4567)];

  it("has one line per team, with its cost centre and business unit, plus spend without a team or a run", () => {
    const lines = Object.fromEntries(chargeback(runs, rows).rows.map((r) => [r.team, [r.costCentre, r.unit, r.runs]]));
    expect(lines).toEqual({
      Payments: ["CC-PAY", "Payments", 1],
      Checkout: ["CC-CHK", "Payments", 1],
      Platform: [null, null, 1],
      "No team": [null, null, 0],
      "Outside a run": [null, null, 0],
    });
  });

  it("totals what the Usage page totals, however that page is grouped", () => {
    const report = chargeback(runs, rows);
    for (const { key } of GROUPS) {
      const usage = totalUsage(groupUsage(runs, rows, key));
      expect(report.total.totalUsd, key).toBeCloseTo(usage.totalUsd, 10);
      expect(report.total.runs, key).toBe(usage.runs);
    }
    expect(report.total).toEqual(totalUsage(groupUsage(runs, rows, "teams")));
    expect(report.rows.reduce((n, r) => n + r.totalUsd, 0)).toBeCloseTo(report.total.totalUsd, 10);
  });

  it("groups Usage by cost centre and by business unit", () => {
    expect(groupUsage(runs, rows, "costCentres").map((g) => g.name).sort()).toEqual(["CC-CHK", "CC-PAY", "No cost centre", "Outside a run"]);
    expect(groupUsage(runs, rows, "units").find((g) => g.name === "Payments")).toMatchObject({ runs: 2, modelUsd: 1.2345 + 0.3333 + 0.0003 });
  });

  it("writes a TOTAL line that is the sum of the lines", () => {
    const report = chargeback(runs, rows);
    const lines = chargebackCsv("2026-11", report).trim().split("\r\n").map((l) => l.split(","));
    expect(lines.at(-1)!.slice(0, 4)).toEqual(["2026-11", "TOTAL", "", ""]);
    expect(Number(lines.at(-1)!.at(-1))).toBeCloseTo(report.total.totalUsd, 4);
    expect(lines.slice(1, -1).reduce((n, l) => n + Number(l.at(-1)), 0)).toBeCloseTo(report.total.totalUsd, 3);
  });
});
