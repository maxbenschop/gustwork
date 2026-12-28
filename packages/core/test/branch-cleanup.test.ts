import { describe, expect, it } from "vitest";
import { abandonedComment, abandonedPullRequest, branchCleanupDays, DEFAULT_BRANCH_CLEANUP_DAYS, installBranchCleanupDays, MAX_BRANCH_CLEANUP_DAYS } from "../src/branch-cleanup";

const draft: Parameters<typeof abandonedPullRequest>[0] = { state: "open", draft: true, review: { state: "none", by: [] }, firstReviewedAt: null };

describe("the grace period", () => {
  it("reads the install's setting, where never turns the clean-up off", () => {
    expect(installBranchCleanupDays(undefined)).toBe(DEFAULT_BRANCH_CLEANUP_DAYS);
    expect(installBranchCleanupDays("30")).toBe(30);
    expect(installBranchCleanupDays(" Never ")).toBeNull();
    expect(installBranchCleanupDays("off")).toBeNull();
    expect(installBranchCleanupDays("0")).toBeNull();
    expect(installBranchCleanupDays("soon")).toBe(DEFAULT_BRANCH_CLEANUP_DAYS);
    expect(installBranchCleanupDays("-3")).toBe(DEFAULT_BRANCH_CLEANUP_DAYS);
    expect(installBranchCleanupDays("9999")).toBe(MAX_BRANCH_CLEANUP_DAYS);
  });

  it("lets an organization's own setting win, with 0 as never", () => {
    expect(branchCleanupDays(null, 14)).toBe(14);
    expect(branchCleanupDays(undefined, null)).toBeNull();
    expect(branchCleanupDays(7, 14)).toBe(7);
    expect(branchCleanupDays(7, null)).toBe(7);
    expect(branchCleanupDays(0, 14)).toBeNull();
    expect(branchCleanupDays(100_000, 14)).toBe(MAX_BRANCH_CLEANUP_DAYS);
  });
});

describe("abandonedPullRequest", () => {
  it("closes a draft nobody touched", () => {
    expect(abandonedPullRequest(draft)).toEqual({ close: true });
  });

  it("keeps a pull request somebody marked ready, and one whose host can't say", () => {
    expect(abandonedPullRequest({ ...draft, draft: false })).toMatchObject({ close: false });
    expect(abandonedPullRequest({ ...draft, draft: undefined })).toMatchObject({ close: false });
  });

  it("keeps a draft somebody reviewed", () => {
    expect(abandonedPullRequest({ ...draft, review: { state: "changes_requested", by: ["priya"] } })).toMatchObject({ close: false, why: "somebody reviewed it" });
    expect(abandonedPullRequest({ ...draft, firstReviewedAt: new Date() })).toMatchObject({ close: false });
  });

  it("has nothing to close on a merged or closed one", () => {
    expect(abandonedPullRequest({ ...draft, state: "merged" })).toMatchObject({ close: false });
    expect(abandonedPullRequest({ ...draft, state: "closed" })).toMatchObject({ close: false });
  });
});

it("says why on the draft it closes", () => {
  expect(abandonedComment("failed", 14)).toContain("failed more than 14 days ago");
  expect(abandonedComment("cancelled", 1)).toContain("was cancelled more than 1 day ago");
});
