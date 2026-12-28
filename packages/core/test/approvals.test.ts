import { describe, expect, it } from "vitest";
import {
  checkApprove,
  checkHandOffOverride,
  effectiveRequiredApprovals,
  explainApprovalRule,
  approverShortage,
  eligibleReviewerCount,
  evaluateApproval,
  planReviewBadge,
  resolveRole,
  type Actor,
  type ApprovalRule,
  type ReviewInput,
} from "../src/index";

const actor = (id: string, role = "member"): Actor => ({ id, name: id, role: resolveRole(role), teams: [], leads: [] });
const rule = (required: number, extra: Partial<ApprovalRule> = {}): ApprovalRule => ({ required, authorCanApprove: false, allowOverride: true, ...extra });
const review = (reviewerId: string | null, state: ReviewInput["state"], canApprove = true): ReviewInput => ({ reviewerId, reviewerName: reviewerId ?? "Former member", state, canApprove });

describe("effectiveRequiredApprovals", () => {
  it("is automatic when unset: none alone, one once a second person joins", () => {
    expect(effectiveRequiredApprovals(null, 1)).toBe(0);
    expect(effectiveRequiredApprovals(null, 2)).toBe(1);
  });
  it("keeps a chosen number between 0 and 3", () => {
    expect(effectiveRequiredApprovals(2, 1)).toBe(2);
    expect(effectiveRequiredApprovals(9, 5)).toBe(3);
    expect(effectiveRequiredApprovals(-1, 5)).toBe(0);
  });
  it("follows the organization's setup answer when automatic, whatever the size", () => {
    // A four-person organization that answered No hands off without approvals.
    expect(effectiveRequiredApprovals(null, 4, 0)).toBe(0);
    expect(effectiveRequiredApprovals(null, 40, 0)).toBe(0);
    // Yes needs one approval even while the owner is alone.
    expect(effectiveRequiredApprovals(null, 1, 1)).toBe(1);
    expect(effectiveRequiredApprovals(null, 2, 9)).toBe(3);
  });
  it("keeps the old automatic rule until the question is answered: the boundary is the second member", () => {
    expect(effectiveRequiredApprovals(null, 0, null)).toBe(0);
    expect(effectiveRequiredApprovals(null, 1, null)).toBe(0);
    expect(effectiveRequiredApprovals(null, 2, null)).toBe(1);
  });
  it("keeps a workspace's own number over the organization's answer", () => {
    expect(effectiveRequiredApprovals(2, 4, 0)).toBe(2);
    expect(effectiveRequiredApprovals(0, 4, 1)).toBe(0);
  });
});

describe("explainApprovalRule", () => {
  it("names the setup answer when a workspace is automatic", () => {
    expect(explainApprovalRule(null, 4, 0)).toEqual({ required: 0, source: "organization", why: "Plans don't need a teammate's approval: your organization chose that in setup." });
    expect(explainApprovalRule(null, 4, 1)).toMatchObject({ required: 1, source: "organization", why: "Plans need a teammate's approval: your organization chose that in setup." });
  });
  it("names the workspace's own number", () => {
    expect(explainApprovalRule(0, 4, 1)).toMatchObject({ required: 0, source: "workspace", why: "Plans don't need approval: this workspace is set to None." });
    expect(explainApprovalRule(2, 4, 0)).toMatchObject({ required: 2, source: "workspace", why: "Plans need 2 approvals: this workspace is set to 2." });
  });
  it("explains the member count before the question is answered", () => {
    expect(explainApprovalRule(null, 1, null)).toMatchObject({ required: 0, source: "members" });
    expect(explainApprovalRule(null, 2, null)).toMatchObject({ required: 1, source: "members", why: "Plans need 1 approval because the organization has more than one member." });
  });
  it("names the organization's floor when it raises the rule, and only then", () => {
    expect(explainApprovalRule(null, 4, 0, 2)).toMatchObject({ required: 2, source: "floor" });
    expect(explainApprovalRule(3, 4, 0, 2)).toMatchObject({ required: 3, source: "workspace" });
    expect(explainApprovalRule(null, 4, 1, 1)).toMatchObject({ required: 1, source: "organization" });
  });
});

describe("evaluateApproval", () => {
  const v4 = { number: 4, authorId: "Ana" };

  it("needs nothing when the rule is none", () => {
    expect(evaluateApproval(rule(0), v4, []).met).toBe(true);
  });

  it("says how many more approvals are needed and who approved", () => {
    const s = evaluateApproval(rule(2), v4, [review("Ben", "approved"), review("Chen", "requested")]);
    expect(s).toMatchObject({ met: false, approvals: 1, title: "Version 4 needs 1 more approval", detail: "Ben approved. Request review from one more person." });
    expect(evaluateApproval(rule(2), v4, []).detail).toBe("No one has approved it yet. Request review from two more people.");
  });

  it("is met with enough approvals", () => {
    expect(evaluateApproval(rule(2), v4, [review("Ben", "approved"), review("Chen", "approved")])).toMatchObject({ met: true, approvedBy: ["Ben", "Chen"], title: "" });
  });

  it("doesn't count the author's own approval unless the workspace allows it", () => {
    expect(evaluateApproval(rule(1), v4, [review("Ana", "approved")]).met).toBe(false);
    expect(evaluateApproval(rule(1, { authorCanApprove: true }), v4, [review("Ana", "approved")]).met).toBe(true);
  });

  it("stops counting people who left or lost Approve plans", () => {
    expect(evaluateApproval(rule(1), v4, [review(null, "approved")]).met).toBe(false);
    expect(evaluateApproval(rule(1), v4, [review("Ben", "approved", false)]).met).toBe(false);
  });

  it("blocks on changes requested, even with enough approvals", () => {
    const s = evaluateApproval(rule(1), v4, [review("Ben", "changes_requested"), review("Chen", "approved")]);
    expect(s).toMatchObject({ met: false, title: "Ben requested changes to Version 4" });
  });
});

describe("checkApprove", () => {
  it("needs Approve plans", () => {
    expect(checkApprove(actor("Chris", "viewer"), rule(1), "Ana")).toEqual({ allowed: false, reason: "Viewers can't approve plans." });
  });
  it("doesn't let whoever triggered the version approve it", () => {
    expect(checkApprove(actor("Ana"), rule(1), "Ana").allowed).toBe(false);
    expect(checkApprove(actor("Ana"), rule(1, { authorCanApprove: true }), "Ana").allowed).toBe(true);
    expect(checkApprove(actor("Ben"), rule(1), "Ana").allowed).toBe(true);
  });
});

describe("checkHandOffOverride", () => {
  it("is for admins, and only when the workspace allows it", () => {
    expect(checkHandOffOverride(actor("Priya", "admin"), rule(1)).allowed).toBe(true);
    expect(checkHandOffOverride(actor("Ana"), rule(1))).toEqual({ allowed: false, reason: "Members can't hand off without approval." });
    expect(checkHandOffOverride(actor("Priya", "admin"), rule(1, { allowOverride: false })).allowed).toBe(false);
  });
});

describe("eligibleReviewerCount", () => {
  it("leaves out the author", () => {
    expect(eligibleReviewerCount(2, { authorCanApprove: false })).toBe(1);
    expect(eligibleReviewerCount(2, { authorCanApprove: true })).toBe(2);
  });
});

describe("approverShortage", () => {
  const open = { required: 1, approvals: 0 };
  it("blames the missing team, else the people in it", () => {
    expect(approverShortage(open, 0, { teamId: null })).toEqual({ reason: "This workspace has no team, so only admins can see it and no one else can approve its plans.", fix: "assign_team" });
    expect(approverShortage(open, 0, { teamId: "t1", teamName: "Acme" })).toEqual({ reason: "No one else in Acme can approve plans yet.", fix: "add_people" });
  });
  it("is null when someone can approve, or nothing is missing", () => {
    expect(approverShortage(open, 1, { teamId: null })).toBeNull();
    expect(approverShortage({ required: 0, approvals: 0 }, 0, { teamId: null })).toBeNull();
    expect(approverShortage({ required: 1, approvals: 1 }, 0, { teamId: null })).toBeNull();
  });
});

describe("planReviewBadge", () => {
  const v = { number: 1, authorId: "Ana" };
  it("follows the review state", () => {
    expect(planReviewBadge(false, evaluateApproval(rule(1), v, []), [])).toBe("draft");
    expect(planReviewBadge(false, evaluateApproval(rule(1), v, [review("Ben", "requested")]), [review("Ben", "requested")])).toBe("in_review");
    expect(planReviewBadge(false, evaluateApproval(rule(1), v, [review("Ben", "approved")]), [review("Ben", "approved")])).toBe("approved");
    expect(planReviewBadge(false, evaluateApproval(rule(1), v, [review("Ben", "changes_requested")]), [review("Ben", "changes_requested")])).toBe("changes_requested");
    expect(planReviewBadge(true, evaluateApproval(rule(1), v, []), [])).toBe("handed_off");
  });
});
