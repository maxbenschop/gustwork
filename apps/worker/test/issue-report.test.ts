import { describe, expect, it } from "vitest";
import { issueReport, plainText } from "../src/issue-report";

const urls = { sessionUrl: "https://gustwork.acme.dev/w/1/s/2", runUrl: "https://gustwork.acme.dev/runs/3" };

describe("issueReport", () => {
  it("posts the plan link when a plan run succeeds", () => {
    const body = issueReport({ blueprint: "plan", status: "succeeded", prs: [], planTitle: "Speed up search", ...urls });
    expect(body).toContain("**[Speed up search](https://gustwork.acme.dev/w/1/s/2)**");
    expect(body).toContain("`/gustwork implement`");
  });

  it("says what became of a plan asked for with `/gustwork fix`", () => {
    const plan = { blueprint: "plan", status: "succeeded" as const, prs: [], planTitle: "Fix the typo", ...urls };
    const handedOff = issueReport({ ...plan, shortPath: { handedOff: true } })!;
    expect(handedOff).toContain("**[Fix the typo](https://gustwork.acme.dev/w/1/s/2)**");
    expect(handedOff).toContain("handed it off to an agent as one pull request");
    expect(handedOff).not.toContain("/gustwork implement");
    const note = "Not on the short path: Plans in this workspace need 1 approval before an agent starts, so this is a plan to review first. Hand it off once it is approved.";
    const stays = issueReport({ ...plan, shortPath: { note } })!;
    expect(stays.split("\n")).toEqual([
      "Gustwork wrote a plan for this issue: **[Fix the typo](https://gustwork.acme.dev/w/1/s/2)**.",
      "",
      note,
      "",
      expect.stringContaining("`/gustwork implement`"),
    ]);
  });

  it("still names the plan without a public URL", () => {
    expect(issueReport({ blueprint: "plan", status: "succeeded", prs: [], planTitle: "Speed up search" })).toContain("**Speed up search**");
  });

  it("lists the pull requests an implementation opened", () => {
    const prs = [
      { number: 7, url: "https://github.com/acme/api/pull/7" },
      { number: 8, url: "https://github.com/acme/api/pull/8" },
    ];
    expect(issueReport({ blueprint: "implement-stack", status: "succeeded", prs })).toBe(
      "Gustwork implemented the plan in 2 stacked draft pull requests:\n\n- https://github.com/acme/api/pull/7\n- https://github.com/acme/api/pull/8",
    );
    expect(issueReport({ blueprint: "fix-flaky-test", status: "succeeded", prs: prs.slice(0, 1) })).toContain("a fix for the flaky test in a draft pull request");
  });

  it("points at Gustwork when a run needs a human or fails, without quoting agent output", () => {
    expect(issueReport({ blueprint: "fix-flaky-test", status: "needs_human", question: true, prs: [], ...urls })).toBe(
      "The agent has a question: answer or take over in [Gustwork](https://gustwork.acme.dev/w/1/s/2) ([run](https://gustwork.acme.dev/runs/3)).",
    );
    expect(issueReport({ blueprint: "implement-stack", status: "needs_human", prs: [{ number: 7, url: "" }] })).toBe(
      "The run needs a human: answer or take over in Gustwork. It got as far as #7.",
    );
    expect(issueReport({ blueprint: "plan", status: "failed", prs: [], ...urls })).toContain("Gustwork's plan run failed");
  });

  it("stays quiet for questions asked in the session", () => {
    expect(issueReport({ blueprint: "research", status: "succeeded", prs: [] })).toBeNull();
  });
});

describe("plainText", () => {
  it("neutralises mentions, links and markup in agent-written titles", () => {
    const t = plainText("Ping @org/admins [click](https://evil.example) <img src=x>\n# heading");
    expect(t).not.toMatch(/(^|[^​])@org/);
    expect(t).not.toContain("https://");
    expect(t).not.toMatch(/(^|[^\\])[[<#]/);
    expect(t).not.toContain("\n");
  });
  it("truncates long titles", () => expect(plainText("x".repeat(300))).toHaveLength(120));
});
