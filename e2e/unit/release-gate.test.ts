import { describe, expect, it } from "vitest";
// @ts-expect-error A dependency-free script the release workflow runs with plain node; it has no types.
import { evaluateGate } from "../../scripts/e2e-release-gate.mjs";

const now = new Date("2026-03-10T08:00:00Z");
const night = (daysAgo: number, conclusion: string | null = "success", status = "completed") => ({
  status,
  conclusion,
  created_at: new Date(Date.UTC(2026, 2, 10 - daysAgo, 3)).toISOString(),
  html_url: `https://ci/run/${daysAgo}`,
});
const week = (over: Record<number, ReturnType<typeof night>> = {}) => Array.from({ length: 9 }, (_, d) => over[d] ?? night(d));

describe("the release gate", () => {
  it("opens after seven green nights in a row", () => {
    const gate = evaluateGate(week(), { now });
    expect(gate.ok).toBe(true);
    expect(gate.considered).toHaveLength(7);
    expect(gate.reason).toContain("2026-03-04 to 2026-03-10");
  });
  it("stays closed when one of the last seven failed, and says which", () => {
    const gate = evaluateGate(week({ 3: night(3, "failure") }), { now });
    expect(gate.ok).toBe(false);
    expect(gate.reason).toContain("https://ci/run/3");
  });
  it("ignores a failure older than the week", () => {
    expect(evaluateGate(week({ 7: night(7, "failure") }), { now }).ok).toBe(true);
  });
  it("counts a cancelled or timed-out night as not passed", () => {
    expect(evaluateGate(week({ 0: night(0, "cancelled") }), { now }).ok).toBe(false);
    expect(evaluateGate(week({ 5: night(5, "timed_out") }), { now }).ok).toBe(false);
  });
  it("needs seven finished runs", () => {
    const gate = evaluateGate(week().slice(0, 6), { now });
    expect(gate.ok).toBe(false);
    expect(gate.reason).toContain("Only 6 finished");
  });
  it("skips the run that is still going", () => {
    expect(evaluateGate([night(0, null, "in_progress"), ...week()], { now }).ok).toBe(true);
  });
  it("stays closed when the suite has stopped running", () => {
    const gate = evaluateGate(week().slice(2), { now });
    expect(gate.ok).toBe(false);
    expect(gate.reason).toContain("stopped running");
  });
  it("sorts the runs itself and takes the number of nights as a setting", () => {
    expect(evaluateGate(week().reverse(), { now }).ok).toBe(true);
    expect(evaluateGate(week({ 2: night(2, "failure") }), { now, nights: 2 }).ok).toBe(true);
  });
});
