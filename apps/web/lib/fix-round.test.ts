import { describe, expect, it } from "vitest";
import { fixRoundLine, fixRoundResult } from "./fix-round";

describe("the review inbox's line about a fix round", () => {
  it("says what became of the findings", () => {
    expect(fixRoundLine({ findings: 2 }, true)).toBe("The agent is fixing 2 blocking findings.");
    expect(fixRoundLine({ findings: 2 }, false)).toContain("the run ended before its fix was reviewed");
    expect(fixRoundLine({ findings: 2, fixed: 2, left: 0 }, false)).toBe("Gustwork's review found 2 blocking findings. The agent fixed them.");
    expect(fixRoundLine({ findings: 2, fixed: 1, left: 1 }, false)).toBe("The agent tried to fix this once. 1 blocking finding is left.");
  });
});

describe("the end of a fix round in the timeline", () => {
  const round = { findings: 2, fixed: 2, left: 0, commit: "abc" };
  it("is good only when nothing is left and the review of the fix could be read", () => {
    expect(fixRoundResult(round)).toEqual({ ok: true, title: "Fixed 2 of 2 blocking findings" });
    expect(fixRoundResult({ ...round, incomplete: true })).toMatchObject({ ok: false, title: "Fixed 2 of 2 blocking findings" });
  });

  it("says how many are left and why", () => {
    expect(fixRoundResult({ ...round, fixed: 1, left: 1 })).toEqual({ ok: false, title: "1 blocking finding left for a person", body: "Fixed 1 of 2 blocking findings." });
    expect(fixRoundResult({ ...round, left: 1 }).body).toBe("Fixed 2 of 2 blocking findings. The review of the fix found a new one.");
    expect(fixRoundResult({ ...round, fixed: 0, left: 2, commit: null }).body).toBe("The agent changed no code. Its reasons are in the findings' threads.");
  });
});
