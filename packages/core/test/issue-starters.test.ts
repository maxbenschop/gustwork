import { describe, expect, it } from "vitest";
import { effectiveIssueStarters, isIssueStarters, issueStartPermission, issueStartRefusalReply } from "../src/issue-starters";

describe("who can start work from GitHub issues (gustwork#225)", () => {
  it("uses the workspace's choice, else the organization's default, else anyone GitHub trusts", () => {
    expect(effectiveIssueStarters(null, null)).toBe("host");
    expect(effectiveIssueStarters(null, "linked")).toBe("linked");
    expect(effectiveIssueStarters("host", "linked")).toBe("host");
    expect(effectiveIssueStarters("linked", "host")).toBe("linked");
    // A value this release doesn't know (a rollback after a later release wrote it) is no choice.
    expect(effectiveIssueStarters("everyone", "linked")).toBe("linked");
    expect(effectiveIssueStarters(undefined, "everyone")).toBe("host");
    expect(isIssueStarters("linked")).toBe(true);
    expect(isIssueStarters("")).toBe(false);
  });

  it("asks a linked person's role for what the command starts", () => {
    expect(issueStartPermission("plan")).toBe("write_plans");
    expect(issueStartPermission("fix")).toBe("write_plans");
    // These push a branch and open pull requests; fix-flaky does it with no plan and no approval.
    expect(issueStartPermission("implement")).toBe("hand_off");
    expect(issueStartPermission("fix-flaky")).toBe("hand_off");
  });

  it("tells a refused person how to link, and never says an account was removed", () => {
    const url = "https://gustwork.acme.test/account";
    const unlinked = issueStartRefusalReply({ login: "sam", command: "plan", why: "not_linked", accountUrl: url });
    expect(unlinked).toContain("@sam, Gustwork didn't start `plan`");
    expect(unlinked).toContain(url);
    expect(unlinked).toContain("**Link GitHub**");
    expect(issueStartRefusalReply({ login: "sam", command: "plan", why: "removed", accountUrl: url })).toBe(unlinked);
    const denied = issueStartRefusalReply({ login: "sam", command: "fix-flaky", why: "no_permission", accountUrl: url });
    expect(denied).toContain("is linked, but it may not start this here");
    expect(denied).not.toContain(url);
    expect(issueStartRefusalReply({ login: "sam", command: "fix-flaky", why: "no_access", accountUrl: url })).toBe(denied);
    // An install that doesn't know its own address names the page and gives no half link.
    expect(issueStartRefusalReply({ login: "sam", command: "plan", why: "not_linked", accountUrl: null })).toContain("open Your account, choose **Link GitHub**");
  });
});
