import { describe, expect, it } from "vitest";
import { commandForLabels, issueFullName, issueKey, issueName } from "../src/index";

describe("issue references", () => {
  const gh = { tracker: "github" as const, repo: "Acme/API", number: 12, url: "" };
  const jira = { tracker: "jira" as const, key: "PAY-4", id: "10001", project: "PAY", url: "" };

  it("keys GitHub issues by repository and number, Linear and Jira issues by their stable id", () => {
    expect(issueKey(gh)).toBe("github:acme/api#12");
    expect(issueKey(jira)).toBe("jira:10001");
    // A moved Jira issue gets a new key but keeps its id, and so its session.
    expect(issueKey({ ...jira, key: "OPS-9", project: "OPS" })).toBe("jira:10001");
  });

  it("names issues the way their tracker does", () => {
    expect(issueName(gh)).toBe("#12");
    expect(issueFullName(gh)).toBe("Acme/API#12");
    expect(issueName(jira)).toBe("PAY-4");
  });

  it("turns added labels into a command, the flaky fixer first", () => {
    expect(commandForLabels(["bug", "Gustwork"])).toBe("plan");
    expect(commandForLabels(["gustwork", "gustwork:flaky"])).toBe("fix-flaky");
    expect(commandForLabels(["bug"])).toBeUndefined();
  });
});
