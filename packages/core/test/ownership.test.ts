import { describe, expect, it } from "vitest";
import { ownershipRuleFor, ruleWorkspaces, type OwnershipRule } from "../src/index";

const rule = (name: string, pattern: string, teamId = name): OwnershipRule => ({ id: name, name, pattern, teamId });

describe("ownership rules (gustwork#218)", () => {
  const rules = [rule("acme", "acme/*"), rule("risk", "acme/risk-*"), rule("ledger", "acme/risk-ledger"), rule("other", "other/*")];

  it("picks the most specific rule: a full name, then the pattern with more fixed text", () => {
    expect(ownershipRuleFor("acme/risk-ledger", rules)?.name).toBe("ledger");
    expect(ownershipRuleFor("Acme/Risk-Models", rules)?.name).toBe("risk");
    expect(ownershipRuleFor("acme/web", rules)?.name).toBe("acme");
    expect(ownershipRuleFor("elsewhere/web", rules)).toBeUndefined();
  });

  it("gives a workspace only to listed repositories that have none and aren't archived", () => {
    const reachable = [
      { repo: "acme/risk-models", defaultBranch: "trunk" },
      { repo: "acme/web", defaultBranch: "main" },
      { repo: "acme/old", defaultBranch: "main", archived: true },
      { repo: "elsewhere/x", defaultBranch: "main" },
      { repo: "Acme/Risk-Models", defaultBranch: "trunk" },
    ];
    expect(ruleWorkspaces(reachable, ["ACME/web"], rules)).toEqual([{ repo: "acme/risk-models", baseBranch: "trunk", rule: rules[1] }]);
    expect(ruleWorkspaces(reachable, [], [])).toEqual([]);
  });
});
