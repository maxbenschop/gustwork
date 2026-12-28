import { describe, expect, it } from "vitest";
import { nextTurn, shortPathDecision, shortPathOf, shortPlanRequest, type QueuedTurnMessage } from "../src";

describe("shortPathDecision", () => {
  it("takes the short path when plans need no approval and the person may hand off", () => {
    expect(shortPathDecision({ required: 0, canHandOff: true })).toEqual({ short: true });
  });

  it("stops at the plan when the rule asks for approvals, and says how many", () => {
    expect(shortPathDecision({ required: 1, canHandOff: true })).toEqual({ short: false, reason: expect.stringContaining("need 1 approval before an agent starts") });
    expect(shortPathDecision({ required: 2, canHandOff: true })).toEqual({ short: false, reason: expect.stringContaining("need 2 approvals") });
  });

  it("the approval rule comes first, even for someone who can't hand off", () => {
    expect(shortPathDecision({ required: 1, canHandOff: false })).toMatchObject({ reason: expect.stringContaining("approval") });
  });

  it("stops at the plan for someone who can't hand off", () => {
    expect(shortPathDecision({ required: 0, canHandOff: false })).toEqual({ short: false, reason: expect.stringContaining("can't hand off") });
  });
});

describe("shortPlanRequest", () => {
  it("keeps the request and asks for a short plan with no stack", () => {
    const text = shortPlanRequest("  Rename the --dry flag to --dry-run  ");
    expect(text.startsWith("Rename the --dry flag to --dry-run\n\n")).toBe(true);
    expect(text).toContain("- Files:");
    expect(text).toContain("No PR stack");
  });
});

describe("shortPathOf", () => {
  it("reads the hand-off back from a run's inputs", () => {
    expect(shortPathOf({ shortPath: { branch: "gustwork/fix-typo-a1b2c3", branchPrefix: "gustwork/", environmentId: null } })).toEqual({ branch: "gustwork/fix-typo-a1b2c3", branchPrefix: "gustwork/", environmentId: null });
  });

  it("keeps who asked from an issue, when it was `/gustwork fix`", () => {
    expect(shortPathOf({ shortPath: { branch: "gustwork/12-fix-typo", branchPrefix: "gustwork/", environmentId: "e1", issueSender: "sam" } })).toMatchObject({ environmentId: "e1", issueSender: "sam" });
    expect(shortPathOf({ shortPath: { branch: "gustwork/12-fix-typo", branchPrefix: "gustwork/", issueSender: 7 } })).not.toHaveProperty("issueSender");
  });

  it("is null for other runs and for anything malformed", () => {
    expect(shortPathOf({})).toBeNull();
    expect(shortPathOf({ shortPath: true })).toBeNull();
    expect(shortPathOf({ shortPath: { branch: "", branchPrefix: "gustwork/" } })).toBeNull();
  });
});

describe("a short-path turn", () => {
  const msg = (o: Partial<QueuedTurnMessage>): QueuedTurnMessage => ({ id: "m1", authorId: "u1", authorName: "Ana", content: "Fix the typo", createdAt: new Date(0), mode: "plan", providerId: "p", model: "m", ...o });
  const short = { branch: "gustwork/fix-typo", branchPrefix: "gustwork/", environmentId: null };

  it("carries the hand-off into the turn, as a turn of its own", () => {
    const turn = nextTurn([msg({ prompt: shortPlanRequest("Fix the typo"), short }), msg({ id: "m2", mode: "research" })]);
    expect(turn).toMatchObject({ messageIds: ["m1"], mode: "plan", short });
  });

  it("never hands off from an ordinary message", () => {
    expect(nextTurn([msg({ short })])?.short).toBeUndefined();
  });

  it("carries why a plan asked for from an issue stays a plan", () => {
    expect(nextTurn([msg({ prompt: "Write a plan for this GitHub issue.", notShort: "Plans in this workspace need 1 approval." })])).toMatchObject({ mode: "plan", notShort: "Plans in this workspace need 1 approval." });
    expect(nextTurn([msg({ notShort: "x" })])?.notShort).toBeUndefined();
  });
});
