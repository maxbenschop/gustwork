import { describe, expect, it } from "vitest";
import { capUnitWarmPools, unitWarmLimit, unitWeight, approvalFloor, approvalRuleProblem, budgetFloorDeleteProblem, budgetFloorMoveProblem, imageMatches, teamRunLimitProblem, unitImageProblem, unitRunLimit, capHosts, DEFAULT_MODEL_ENDPOINTS, unitProviderProblem, checkModelAllowed, hostsOverCeiling, urlOverCeiling, modelAllowed, policyList, unitEgressCeiling, withRequiredReviewers } from "../src/index";

describe("organization policy", () => {
  it("allows every model until a list is set, then only matching names", () => {
    expect(modelAllowed({}, "gpt-5")).toBe(true);
    expect(modelAllowed(null, "gpt-5")).toBe(true);
    const policy = { allowedModels: ["claude-*", "gpt-5"] };
    expect(modelAllowed(policy, "claude-sonnet-5")).toBe(true);
    expect(modelAllowed(policy, "GPT-5")).toBe(true);
    expect(modelAllowed(policy, "gpt-5-mini")).toBe(false);
    expect(modelAllowed({ allowedModels: ["a.b"] }, "aXb")).toBe(false);
    expect(checkModelAllowed(policy, "llama-3")).toEqual({ allowed: false, reason: "Organization policy doesn't allow the model llama-3." });
  });

  it("adds required reviewers to whatever a step asks for, once", () => {
    expect(withRequiredReviewers(["style", "security"], ["security", "licences"])).toEqual(["style", "security", "licences"]);
    expect(withRequiredReviewers(["style"], undefined)).toEqual(["style"]);
  });

  it("caps a unit environment's hosts at the ceiling", () => {
    const ceiling = unitEgressCeiling({ unitEgress: ["*.npmjs.org", "pypi.org", "internal.acme.com:8443"] }, ["registry.npmjs.org"]);
    expect(hostsOverCeiling(["registry.npmjs.org", "pypi.org", "internal.acme.com:8443"], ceiling)).toEqual([]);
    expect(hostsOverCeiling(["evil.example", "internal.acme.com", "*.npmjs.org", "*.org", "npmjs.org"], ceiling)).toEqual(["evil.example", "internal.acme.com", "*.org", "npmjs.org"]);
    expect(capHosts(["registry.npmjs.org", "evil.example"], ceiling)).toEqual(["registry.npmjs.org"]);
  });

  it("holds a unit's tool server address to the same ceiling", () => {
    const ceiling = ["*.acme.com", "tools.example:8443"];
    expect(urlOverCeiling("https://mcp.acme.com/sse", ceiling)).toBeNull();
    expect(urlOverCeiling("https://MCP.acme.com:443/sse", ceiling)).toBeNull();
    expect(urlOverCeiling("https://tools.example:8443/mcp", ceiling)).toBeNull();
    expect(urlOverCeiling("https://tools.example/mcp", ceiling)).toBe("tools.example");
    expect(urlOverCeiling("https://mcp.acme.com:9000/sse", ceiling)).toBe("mcp.acme.com:9000");
    expect(urlOverCeiling("https://acme.com.evil.example/sse", ceiling)).toBe("acme.com.evil.example");
    expect(urlOverCeiling("not a url", ceiling)).toBe("not a url");
  });

  it("falls back to the built-in registries when no ceiling is set", () => {
    expect(unitEgressCeiling({}, ["registry.npmjs.org"])).toEqual(["registry.npmjs.org"]);
    expect(hostsOverCeiling(["example.com"], unitEgressCeiling(null, ["registry.npmjs.org"]))).toEqual(["example.com"]);
  });

  it("reads the form's lists", () => {
    expect(policyList("claude-*\n gpt-5, gpt-5 \n")).toEqual(["claude-*", "gpt-5"]);
    expect(policyList("  ")).toBeNull();
  });

  describe("business units' model providers (gustwork#185)", () => {
    const unit = "u1";
    const api = (baseUrl: string, unitId: string | null = unit) => ({ unitId, kind: "api" as const, baseUrl, settings: {} });
    const bedrock = (auth: "environment" | "key", unitId: string | null = unit, baseUrl = "https://bedrock-runtime.us-east-1.amazonaws.com") => ({ unitId, kind: "bedrock" as const, baseUrl, settings: { auth, region: "us-east-1" } });
    const vertex = (baseUrl: string, region = "us-east5") => ({ unitId: unit, kind: "vertex" as const, baseUrl, settings: { auth: "key" as const, region, project: "p-123" } });
    const azure = (baseUrl: string) => ({ unitId: unit, kind: "azure_openai" as const, baseUrl, settings: { auth: "key" as const } });

    it("refuses the worker's identity unless the unit is allowed it", () => {
      expect(unitProviderProblem({}, bedrock("environment"))?.field).toBe("auth");
      expect(unitProviderProblem({ unitWorkerIdentity: ["u2"] }, bedrock("environment"))?.field).toBe("auth");
      expect(unitProviderProblem({ unitWorkerIdentity: [unit] }, bedrock("environment"))).toBeNull();
      expect(unitProviderProblem({}, bedrock("key"))).toBeNull();
      expect(unitProviderProblem({}, bedrock("environment", null))).toBeNull();
    });

    it("holds endpoints to the approved list, the public model APIs by default", () => {
      expect(DEFAULT_MODEL_ENDPOINTS).toContain("api.anthropic.com");
      expect(unitProviderProblem(null, api("https://api.anthropic.com"))).toBeNull();
      expect(unitProviderProblem(null, api("http://10.0.0.5:8080"))).toMatchObject({ field: "baseUrl", message: expect.stringContaining("10.0.0.5:8080") });
      expect(unitProviderProblem(null, api("https://api.anthropic.com.evil.example"))?.field).toBe("baseUrl");
      expect(unitProviderProblem(null, api("http://10.0.0.5:8080", null))).toBeNull();
      // The clouds' wildcards cover hosts anyone can create: an API provider there could be a proxy.
      expect(unitProviderProblem(null, api("https://abc123.execute-api.us-east-1.amazonaws.com/prod"))?.field).toBe("baseUrl");
      expect(unitProviderProblem(null, api("https://mine.services.ai.azure.com"))?.field).toBe("baseUrl");
      expect(unitProviderProblem(null, bedrock("key"))).toBeNull();
      const policy = { unitModelEndpoints: ["llm.acme.com", "bedrock-runtime.eu-west-1.amazonaws.com"] };
      expect(unitProviderProblem(policy, api("https://llm.acme.com/v1"))).toBeNull();
      expect(unitProviderProblem(policy, api("https://api.anthropic.com"))?.field).toBe("baseUrl");
      // A region is part of the endpoint.
      expect(unitProviderProblem(policy, bedrock("key"))?.message).toContain("bedrock-runtime.us-east-1.amazonaws.com");
    });

    it("holds a Bedrock or Vertex AI provider to its region's endpoint by default, not any host under the cloud's domain", () => {
      // The server action takes a typed endpoint for every kind; these names are ones a unit admin can own.
      for (const url of ["https://abc123.execute-api.us-east-1.amazonaws.com", "https://ec2-1-2-3-4.compute-1.amazonaws.com", "https://bedrock-runtime.eu-west-1.amazonaws.com"]) {
        expect(unitProviderProblem(null, bedrock("key", unit, url))?.field).toBe("baseUrl");
      }
      expect(unitProviderProblem(null, bedrock("key", unit, "https://bedrock-runtime.us-east-1.amazonaws.com/"))).toBeNull();
      expect(unitProviderProblem(null, vertex("https://us-east5-aiplatform.googleapis.com"))).toBeNull();
      expect(unitProviderProblem(null, vertex("https://aiplatform.googleapis.com"))?.field).toBe("baseUrl");
      expect(unitProviderProblem(null, vertex("https://storage.googleapis.com"))?.field).toBe("baseUrl");
      // A multi-region location, also as it was saved before gustwork#404.
      for (const url of ["https://aiplatform.eu.rep.googleapis.com", "https://eu-aiplatform.googleapis.com"]) {
        expect(unitProviderProblem(null, vertex(url, "eu"))).toBeNull();
      }
      // An Azure endpoint is the customer's own resource.
      expect(unitProviderProblem(null, azure("https://mine.openai.azure.com"))).toBeNull();
      expect(unitProviderProblem(null, azure("https://abc123.execute-api.us-east-1.amazonaws.com"))?.field).toBe("baseUrl");
      // An organization admin can approve another endpoint, such as a VPC endpoint.
      const vpce = "https://vpce-0abc.bedrock-runtime.us-east-1.vpce.amazonaws.com";
      expect(unitProviderProblem({ unitModelEndpoints: ["*.bedrock-runtime.us-east-1.vpce.amazonaws.com"] }, bedrock("key", unit, vpce))).toBeNull();
      // The organization's own providers aren't bound.
      expect(unitProviderProblem(null, bedrock("key", null, "https://abc123.execute-api.us-east-1.amazonaws.com"))).toBeNull();
    });
  });

  /* gustwork#190: policies business units can't override. */
  it("holds a unit's environments to the approved sandbox images, and leaves the organization's alone", () => {
    const policy = { unitImages: ["ghcr.io/acme/*", "quay.io", "docker.io/library/node"] };
    expect(unitImageProblem(policy, "u", "ghcr.io/acme/sandbox:1")).toBeNull();
    expect(unitImageProblem(policy, "u", "quay.io/anyone/thing@sha256:" + "a".repeat(64))).toBeNull();
    expect(unitImageProblem(policy, "u", "node:24")).toBeNull();
    expect(unitImageProblem(policy, "u", "ghcr.io/evil/sandbox")).toMatch(/^Approved sandbox images: .*ghcr\.io\/evil\/sandbox/);
    expect(unitImageProblem(policy, "u", "ghcr.io/acme.evil/x")).not.toBeNull();
    expect(unitImageProblem(policy, "u", "python:3")).not.toBeNull();
    expect(unitImageProblem(policy, null, "anything:1")).toBeNull();
    expect(unitImageProblem({}, "u", "anything:1")).toBeNull();
    expect(imageMatches("docker.io", "node")).toBe(true);
    expect(imageMatches("ghcr.io", "ghcr.io.evil.example/x")).toBe(false);
  });

  it("caps a unit's runs at once, and a team in it can't promise more", () => {
    const policy = { unitRunLimits: { u: 3 } };
    expect(unitRunLimit(policy, "u")).toBe(3);
    expect(unitRunLimit(policy, "v")).toBeNull();
    expect(unitRunLimit({ unitRunLimits: { u: 0 } }, "u")).toBeNull();
    const unit = { id: "u", name: "Payments" };
    expect(teamRunLimitProblem(policy, unit, 3)).toBeNull();
    expect(teamRunLimitProblem(policy, unit, 4)).toMatch(/^Runs at once per unit: .*Payments .* at most 3 runs/);
    expect(teamRunLimitProblem(policy, unit, null)).not.toBeNull();
    expect(teamRunLimitProblem(policy, { id: "v", name: "Risk" }, null)).toBeNull();
    expect(teamRunLimitProblem(policy, null, null)).toBeNull();
  });

  it("weights a unit's share of the queue, 1 unless a whole number from 1 to 100 is set (gustwork#216)", () => {
    const policy = { unitWeights: { u: 2, bad: 0.5, big: 101 } };
    expect(unitWeight(policy, "u")).toBe(2);
    expect(unitWeight(policy, "v")).toBe(1);
    expect(unitWeight(policy, "bad")).toBe(1);
    expect(unitWeight(policy, "big")).toBe(1);
    expect(unitWeight(policy, null)).toBe(1);
  });

  it("holds a unit's warm pools together to its cap, a sandbox per repository in turn (gustwork#216)", () => {
    const policy = { unitWarmLimits: { u: 5, off: 0 } };
    expect(unitWarmLimit(policy, "u")).toBe(5);
    expect(unitWarmLimit(policy, "off")).toBe(0);
    expect(unitWarmLimit(policy, "v")).toBeNull();
    expect(unitWarmLimit(policy, null)).toBeNull();
    const targets = [
      { repo: "a", unit: "u", poolSize: 4 },
      { repo: "b", unit: "u", poolSize: 1 },
      { repo: "c", unit: "u", poolSize: 4 },
      { repo: "d", unit: null, poolSize: 20 },
      { repo: "e", unit: "v", poolSize: 20 },
      { repo: "f", unit: "off", poolSize: 2 },
    ];
    const capped = capUnitWarmPools(targets, (t) => t.unit, policy);
    expect(capped.map((t) => [t.repo, t.poolSize])).toEqual([["a", 2], ["b", 1], ["c", 2], ["d", 20], ["e", 20], ["f", 0]]);
    expect(capUnitWarmPools(targets, (t) => t.unit, {})).toEqual(targets);
  });

  it("keeps a unit's workspaces at the plan approval floor", () => {
    const policy = { minPlanApprovals: 2 };
    expect(approvalFloor(policy, "u")).toBe(2);
    expect(approvalFloor(policy, null)).toBe(0);
    expect(approvalRuleProblem(policy, "u", { requiredApprovals: 1, allowApprovalOverride: false })).toMatchObject({ field: "requiredApprovals", message: expect.stringMatching(/^Minimum plan approvals: .*at least 2 approvals/) });
    expect(approvalRuleProblem(policy, "u", { requiredApprovals: null, allowApprovalOverride: true })).toMatchObject({ field: "allowApprovalOverride" });
    expect(approvalRuleProblem(policy, "u", { requiredApprovals: null, allowApprovalOverride: false })).toBeNull();
    expect(approvalRuleProblem(policy, "u", { requiredApprovals: 3, allowApprovalOverride: false })).toBeNull();
    expect(approvalRuleProblem(policy, null, { requiredApprovals: 0, allowApprovalOverride: true })).toBeNull();
  });

  it("keeps a budget the organization set: no deleting it, no moving spend to a team held less tightly", () => {
    const floor = { amountUsd: 500, blocks: true, setByOrganization: true };
    expect(budgetFloorDeleteProblem(floor)).toMatch(/^Budget floors: /);
    expect(budgetFloorDeleteProblem({ setByOrganization: null })).toBeNull();
    const from = { name: "Checkout", budgets: [floor] };
    expect(budgetFloorMoveProblem(from, { name: "Ledger", budgets: [] })).toMatch(/^Budget floors: .*Checkout.*Ledger/);
    expect(budgetFloorMoveProblem(from, { name: "Ledger", budgets: [{ ...floor, setByOrganization: null, amountUsd: 10 }] })).not.toBeNull();
    expect(budgetFloorMoveProblem(from, { name: "Ledger", budgets: [{ ...floor, blocks: false }] })).not.toBeNull();
    expect(budgetFloorMoveProblem(from, { name: "Ledger", budgets: [{ ...floor, amountUsd: 900 }] })).not.toBeNull();
    expect(budgetFloorMoveProblem(from, { name: "Ledger", budgets: [{ ...floor, amountUsd: 400 }] })).toBeNull();
    expect(budgetFloorMoveProblem({ name: "Checkout", budgets: [{ ...floor, setByOrganization: null }] }, { name: "Ledger", budgets: [] })).toBeNull();
  });
});
