import { describe, expect, it } from "vitest";
import { budgetMessage, budgetWarnings, checkBudgets, estimateRange, forecastUsd, formatUsd, hardStop, monthKey, percentUsed, reachedAlerts, sandboxCostUsd, unpricedProblem, type BudgetWithSpend } from "../src/index";

const now = new Date("2026-11-20T12:00:00Z");
const budget = (b: Partial<BudgetWithSpend>): BudgetWithSpend => ({ id: "b", scope: "team", scopeId: "payments", name: "Payments", amountUsd: 2000, alertAt: [80, 100], blocks: true, spentUsd: 0, ...b });
const payments = { teamId: "payments", providerId: "anthropic" };

describe("budgets", () => {
  it("lets work start under budget", () => {
    expect(checkBudgets([budget({ spentUsd: 1999 })], payments, now).allowed).toBe(true);
  });

  it("blocks new work at 100% with a message that says until when", () => {
    const d = checkBudgets([budget({ spentUsd: 2010 })], payments, now);
    expect(d.allowed).toBe(false);
    expect(d.reason).toBe("Payments has used 100% of its $2,000 November budget. New sessions and hand-offs are paused until Dec 1.");
  });

  it("never blocks with an alerts-only budget", () => {
    expect(checkBudgets([budget({ spentUsd: 5000, blocks: false })], payments, now).allowed).toBe(true);
  });

  it("only applies a budget to its own team or provider", () => {
    const over = budget({ spentUsd: 3000 });
    expect(checkBudgets([over], { teamId: "platform", providerId: "anthropic" }, now).allowed).toBe(true);
    expect(checkBudgets([over], { teamId: null, providerId: null }, now).allowed).toBe(true);
    // Provider budgets make the gateway fall back to another model; they don't refuse new work.
    const provider = budget({ scope: "provider", scopeId: "anthropic", name: "Anthropic", spentUsd: 600, amountUsd: 500 });
    expect(checkBudgets([provider], { teamId: null, providerId: "anthropic" }, now).allowed).toBe(true);
    expect(budgetMessage(provider, now)).toBe("Spend on Anthropic has reached 120% of its $500 November budget.");
    const org = budget({ scope: "org", scopeId: null, name: "Acme", spentUsd: 10_000, amountUsd: 10_000 });
    expect(checkBudgets([org], { teamId: null, providerId: null }, now).allowed).toBe(false);
  });

  it("names the strictest budget when several are used up", () => {
    const team = budget({ spentUsd: 2100 });
    const org = budget({ id: "o", scope: "org", scopeId: null, name: "Acme", amountUsd: 1000, spentUsd: 2100 });
    expect(checkBudgets([team, org], payments, now).budget?.name).toBe("Acme");
  });

  it("stops runs in progress only past 105% of a blocking org or team budget", () => {
    expect(hardStop([budget({ spentUsd: 2050 })], payments, now)).toBeUndefined();
    expect(hardStop([budget({ spentUsd: 2100 })], payments, now)).toBe("Payments has used 105% of its $2,000 November budget. The run was stopped so it can't spend more.");
    expect(hardStop([budget({ spentUsd: 5000, blocks: false })], payments, now)).toBeUndefined();
    expect(hardStop([budget({ scope: "provider", scopeId: "anthropic", spentUsd: 5000 })], payments, now)).toBeUndefined();
  });

  it("warns from the first alert level", () => {
    expect(budgetWarnings([budget({ spentUsd: 1500 })], payments)).toEqual([]);
    const [w] = budgetWarnings([budget({ spentUsd: 1680 })], payments);
    expect(budgetMessage(w!, now)).toBe("Payments has used 84% of its $2,000 November budget.");
    expect(budgetWarnings([budget({ spentUsd: 1680, alertAt: [] })], payments)).toEqual([]);
  });

  it("lists every level reached, whoever's run crossed it", () => {
    const b = { alertAt: [50, 80, 100] };
    expect(reachedAlerts(budget({ ...b, spentUsd: 900 }))).toEqual([]);
    // Two runs crossing 80% together: both see the same total, and both report 80.
    expect(reachedAlerts(budget({ ...b, spentUsd: 1630 }))).toEqual([50, 80]);
    expect(reachedAlerts(budget({ ...b, spentUsd: 2000 }))).toEqual([50, 80, 100]);
  });

  it("rounds percent down, so 100% means used up", () => {
    expect(percentUsed(budget({ spentUsd: 1999.9 }))).toBe(99);
  });
});

describe("person and business unit budgets (gustwork#224)", () => {
  const pat = budget({ id: "p", scope: "person", scopeId: "pat", name: "Pat Lee", amountUsd: 200 });
  const unit = budget({ id: "u", scope: "unit", scopeId: "money", name: "Money", amountUsd: 5000 });
  const run = { teamId: "payments", providerId: "anthropic", userId: "pat", unitId: "money" };

  it("applies a person's budget to the runs they start, in any team, and a unit's to every team in it", () => {
    const patOver = { ...pat, spentUsd: 200 };
    expect(checkBudgets([patOver], run, now).allowed).toBe(false);
    expect(checkBudgets([patOver], { ...run, teamId: "platform", unitId: null }, now).allowed).toBe(false);
    expect(checkBudgets([patOver], { ...run, userId: "mel" }, now).allowed).toBe(true);
    expect(checkBudgets([patOver], payments, now).allowed).toBe(true);
    const unitOver = { ...unit, spentUsd: 5000 };
    expect(checkBudgets([unitOver], run, now).allowed).toBe(false);
    expect(checkBudgets([unitOver], { ...run, teamId: "ledger" }, now).allowed).toBe(false);
    expect(checkBudgets([unitOver], { ...run, unitId: "risk" }, now).allowed).toBe(true);
    expect(checkBudgets([unitOver], { ...run, unitId: null }, now).allowed).toBe(true);
  });

  it("says whose budget it is", () => {
    const d = checkBudgets([{ ...pat, spentUsd: 210 }], run, now);
    expect(d.reason).toBe("Pat Lee has used 105% of their $200 November budget. New sessions and hand-offs are paused until Dec 1.");
    expect(budgetMessage({ ...unit, spentUsd: 4000 }, now)).toBe("Money has used 80% of its $5,000 November budget.");
  });

  it("lets the strictest win across team, person and unit budgets", () => {
    const team = budget({ spentUsd: 2100 }); // 105%
    const person = { ...pat, spentUsd: 300 }; // 150%
    const u = { ...unit, spentUsd: 6000 }; // 120%
    expect(checkBudgets([team, person, u], run, now).budget?.id).toBe("p");
    expect(checkBudgets([team, u], run, now).budget?.id).toBe("u");
  });

  it("stops runs in progress past 105%, and warns from the first alert level, as team budgets do", () => {
    expect(hardStop([{ ...pat, spentUsd: 209 }], run, now)).toBeUndefined();
    expect(hardStop([{ ...pat, spentUsd: 210 }], run, now)).toBe("Pat Lee has used 105% of their $200 November budget. The run was stopped so it can't spend more.");
    expect(hardStop([{ ...unit, spentUsd: 5250 }], run, now)).toMatch(/^Money has used 105%/);
    expect(hardStop([{ ...unit, spentUsd: 9000, blocks: false }], run, now)).toBeUndefined();
    expect(budgetWarnings([{ ...pat, spentUsd: 170 }, { ...unit, spentUsd: 100 }], run).map((b) => b.id)).toEqual(["p"]);
    expect(budgetWarnings([{ ...pat, spentUsd: 170 }], { ...run, userId: "mel" })).toEqual([]);
  });

  it("blocks on whatever spend the budget counts: with sandbox time, sandbox cost can push it over", () => {
    // budgetsWithSpend (@gustwork/db) adds sandbox cost into spentUsd for budgets that count it.
    const withSandbox = budget({ includesSandbox: true, spentUsd: 1900 + 150, sandboxUsd: 150 });
    expect(checkBudgets([withSandbox], payments, now).allowed).toBe(false);
  });
});

describe("models without a price (gustwork#398)", () => {
  const local = { teamId: "payments", providerId: "local" };

  it("can't run under a budget that stops work, because it could never stop them", () => {
    expect(unpricedProblem("qwen3-coder", [budget({})], local)).toBe(
      "qwen3-coder has no price, so the $2,000 budget of Payments can't count it or stop it. Pick another model, or ask an admin to set its price under Admin → Models → Routing.",
    );
    const provider = budget({ scope: "provider", scopeId: "local", name: "Local", amountUsd: 500 });
    expect(unpricedProblem("qwen3-coder", [provider], local)).toMatch(/^qwen3-coder has no price, so the \$500 budget of Local can't count it/);
    // Budgets of others say nothing about this run.
    expect(unpricedProblem("qwen3-coder", [budget({ scopeId: "platform" }), { ...provider, scopeId: "anthropic" }], local)).toBeUndefined();
  });

  it("run under a budget that only alerts, which says what it didn't count", () => {
    expect(unpricedProblem("qwen3-coder", [budget({ blocks: false })], local)).toBeUndefined();
    const b = budget({ blocks: false, spentUsd: 1680, uncounted: [{ model: "qwen3-coder", calls: 1200 }] });
    expect(budgetMessage(b, now)).toBe("Payments has used 84% of its $2,000 November budget, not counting 1,200 calls without a price (qwen3-coder).");
    expect(budgetMessage({ ...b, uncounted: [{ model: "a", calls: 1 }] }, now)).toMatch(/not counting 1 call without a price \(a\)\.$/);
    expect(budgetMessage({ ...b, uncounted: [{ model: "a", calls: 2 }, { model: "b", calls: 3 }] }, now)).toMatch(/not counting 5 calls without a price \(a, b\)\.$/);
  });
});

describe("months and estimates", () => {
  it("forecasts the month in a straight line", () => {
    // Nov 20 12:00 is 19.5 of 30 days in.
    expect(forecastUsd(1300, now)).toBeCloseTo(2000);
    expect(forecastUsd(500, new Date("2026-12-02T09:00:00Z"))).toBeNull();
    expect(monthKey(now)).toBe("2026-11");
  });

  it("estimates from the middle half of recent runs, and only with enough of them", () => {
    expect(estimateRange([4, 5])).toBeNull();
    expect(estimateRange([1, 4, 5, 6, 9, 30, 0])).toEqual({ low: 4, high: 9, runs: 6 });
  });

  it("formats dollars", () => {
    expect(formatUsd(2000)).toBe("$2,000");
    expect(formatUsd(4.5)).toBe("$4.50");
    expect(formatUsd(0)).toBe("$0");
  });
});

describe("sandboxCostUsd", () => {
  it("prices sandbox time at the run's hourly rate, and has no price without one", () => {
    expect(sandboxCostUsd(90 * 60_000, 0.4)).toBeCloseTo(0.6, 10);
    expect(sandboxCostUsd(0, 0.4)).toBe(0);
    expect(sandboxCostUsd(60_000, null)).toBeNull();
    expect(sandboxCostUsd(60_000, undefined)).toBeNull();
  });
});
