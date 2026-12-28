import { describe, expect, it } from "vitest";
import { DEFAULT_RUN_TOKEN_BUDGET, describeRunCaps, installRunCaps, runCapProblem, runCaps } from "../src/index";

describe("per-run caps", () => {
  it("defaults to four typical runs' tokens and no dollar cap", () => {
    expect(DEFAULT_RUN_TOKEN_BUDGET).toBe(6_000_000);
    expect(installRunCaps({})).toEqual({ tokens: 6_000_000, usd: undefined });
  });

  it("keeps what an install configured", () => {
    expect(installRunCaps({ GUSTWORK_RUN_TOKEN_BUDGET: "20000000", GUSTWORK_RUN_BUDGET_USD: "2.5" })).toEqual({ tokens: 20_000_000, usd: 2.5 });
    // 0 and empty mean no limit.
    expect(installRunCaps({ GUSTWORK_RUN_TOKEN_BUDGET: "0", GUSTWORK_RUN_BUDGET_USD: "0" })).toEqual({ tokens: undefined, usd: undefined });
    expect(installRunCaps({ GUSTWORK_RUN_TOKEN_BUDGET: "" })).toEqual({ tokens: undefined, usd: undefined });
    expect(() => installRunCaps({ GUSTWORK_RUN_TOKEN_BUDGET: "lots" })).toThrow("GUSTWORK_RUN_TOKEN_BUDGET must be a non-negative number");
    expect(() => installRunCaps({ GUSTWORK_RUN_BUDGET_USD: "-1" })).toThrow("GUSTWORK_RUN_BUDGET_USD");
  });

  it("uses the organization's dollar cap, never above the install's", () => {
    const install = { tokens: 6_000_000, usd: 50 };
    expect(runCaps(install, null)).toEqual({ tokens: 6_000_000, usd: 50 });
    expect(runCaps(install, 20)).toEqual({ tokens: 6_000_000, usd: 20 });
    expect(runCaps(install, 80)).toEqual({ tokens: 6_000_000, usd: 50 });
    expect(runCaps({ tokens: 6_000_000 }, 25)).toEqual({ tokens: 6_000_000, usd: 25 });
    expect(runCaps({ tokens: 6_000_000 }, undefined)).toEqual({ tokens: 6_000_000, usd: undefined });
    expect(runCaps({}, 0)).toEqual({ tokens: undefined, usd: undefined });
  });

  it("refuses a cap above the install's ceiling or that isn't whole dollars", () => {
    expect(runCapProblem(25, { tokens: 1 })).toBeNull();
    expect(runCapProblem(50, { usd: 50 })).toBeNull();
    expect(runCapProblem(51, { usd: 50 })).toBe("This install allows at most $50 per run (GUSTWORK_RUN_BUDGET_USD). Enter that or less.");
    expect(runCapProblem(0, {})).toContain("whole number of dollars above 0");
    expect(runCapProblem(2.5, {})).toContain("whole number of dollars above 0");
    // The column is a Postgres integer: more than it holds is refused here, not by the database.
    expect(runCapProblem(2_147_483_647, {})).toBeNull();
    expect(runCapProblem(3_000_000_000, {})).toBe("The cap per run can be at most $2,147,483,647. Leave it empty for no dollar cap.");
    expect(runCapProblem(3_000_000_000, { usd: 50 })).toContain("at most $2,147,483,647");
  });

  it("says what stops a run", () => {
    expect(describeRunCaps({ tokens: 6_000_000, usd: 25 })).toBe("A run stops at $25 or 6,000,000 tokens, whichever comes first.");
    expect(describeRunCaps({ tokens: 6_000_000 })).toBe("A run stops at 6,000,000 tokens.");
    expect(describeRunCaps({ usd: 2.5 })).toBe("A run stops at $2.50.");
    expect(describeRunCaps({})).toBeNull();
  });
});
