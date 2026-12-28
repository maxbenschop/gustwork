import { describe, expect, it, vi } from "vitest";

vi.mock("server-only", () => ({}));
vi.mock("./auth", () => ({}));
vi.mock("./db", () => ({ db: {} }));

const { trustOf } = await import("./reviewer-evals");

const DAY = 86_400_000;
const now = Date.UTC(2026, 11, 1);
const run = (daysAgo: number, scored: string[], status = "finished") => ({ status, scored, finishedAt: new Date(now - daysAgo * DAY) });

describe("trustOf", () => {
  it("vouches for the live version after a recent eval that scored it", () => {
    expect(trustOf("v2", [run(0, ["builtin", "v2"])], now)).toEqual({ tone: "ok", label: "Evaluated today" });
    expect(trustOf("v2", [run(3, ["v2"])], now)).toEqual({ tone: "ok", label: "Evaluated 3 days ago" });
  });

  it("does not count an eval where every review of the live version failed", () => {
    expect(trustOf("v2", [run(0, [])], now)).toEqual({ tone: "neutral", label: "Not evaluated" });
    expect(trustOf("v2", [run(0, ["builtin"])], now)).toEqual({ tone: "neutral", label: "Not evaluated" });
    // An older eval that did score it still counts, at its own age.
    expect(trustOf("v2", [run(0, []), run(40, ["v2"])], now)).toEqual({ tone: "warn", label: "Eval is 40 days old" });
  });

  it("ignores evals that are not finished", () => {
    expect(trustOf("v2", [run(0, ["v2"], "failed"), run(0, ["v2"], "running")], now).label).toBe("Not evaluated");
  });
});
