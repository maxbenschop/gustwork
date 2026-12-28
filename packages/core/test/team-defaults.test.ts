import { describe, expect, it } from "vitest";
import { applyTeamDefaults, checkTeamDefaults, defaultEnvironment, effectiveReviewers, handoffExecution, offeredReviewers, parseTeamDefaults, type ReviewerChoice, type TeamAccess } from "../src/index";

// The issue's scenario: Payments, in the Payments unit, on a self-hosted model in a locked-down environment.
const payments: TeamAccess = { id: "payments", name: "Payments", unitId: "u-pay", access: { models: ["vllm"], environments: ["locked"] } };
const web: TeamAccess = { id: "web", name: "Web", unitId: "u-web", access: {} };

const providers = [
  { id: "vllm", name: "Self-hosted", unitId: null, models: ["llama-4"] },
  { id: "anthropic", name: "Anthropic", unitId: null, models: ["claude-sonnet-5-5"] },
];
const environments = [
  { id: "locked", name: "locked-down", unitId: null },
  { id: "node", name: "node", unitId: null },
];
const reviewers: ReviewerChoice[] = [
  { name: "security", unitId: null },
  { name: "pci", unitId: "u-pay" },
  { name: "design-system", unitId: "u-web" },
];
const resources = { providers, environments, reviewers };

describe("checkTeamDefaults", () => {
  it("accepts defaults within the team's Access", () => {
    expect(checkTeamDefaults(payments, { model: "vllm::llama-4", environmentId: "locked", reviewers: ["security", "pci"] }, resources).allowed).toBe(true);
    expect(checkTeamDefaults(payments, {}, resources).allowed).toBe(true);
  });

  it("refuses a model outside the team's Access", () => {
    const d = checkTeamDefaults(payments, { model: "anthropic::claude-sonnet-5-5" }, resources);
    expect(d).toEqual({ allowed: false, field: "model", reason: "Payments can't use Anthropic, so it can't be the default. Change the team's Access first, or pick another model." });
  });

  it("refuses an environment outside the team's Access", () => {
    const d = checkTeamDefaults(payments, { environmentId: "node" }, resources);
    expect(d.reason).toMatch(/^Payments can't use the node environment/);
    // It names the field it refused, also when another one changed with it.
    expect(d.field).toBe("environmentId");
    expect(checkTeamDefaults(payments, { model: "vllm::llama-4", environmentId: "node" }, resources).field).toBe("environmentId");
  });

  it("refuses a model or environment that doesn't exist", () => {
    expect(checkTeamDefaults(payments, { model: "vllm::gone" }, resources).allowed).toBe(false);
    expect(checkTeamDefaults(payments, { environmentId: "gone" }, resources).allowed).toBe(false);
  });

  it("refuses another unit's reviewer", () => {
    expect(checkTeamDefaults(web, { reviewers: ["pci"] }, resources).reason).toBe("The pci reviewer belongs to another business unit, so Web can't use it.");
    expect(checkTeamDefaults(web, { reviewers: ["nope"] }, resources).allowed).toBe(false);
  });
});

describe("reviewers by unit", () => {
  it("offers a unit's reviewer only in that unit's workspaces", () => {
    expect(offeredReviewers(reviewers, "u-pay").map((r) => r.name)).toEqual(["security", "pci"]);
    expect(offeredReviewers(reviewers, "u-web").map((r) => r.name)).toEqual(["security", "design-system"]);
    expect(offeredReviewers(reviewers, null).map((r) => r.name)).toEqual(["security"]);
  });

  it("runs the workspace's own reviewers, else the team's default, dropping what the unit may not run", () => {
    expect(effectiveReviewers(["security"], ["pci"], reviewers, "u-pay")).toEqual(["security"]);
    expect(effectiveReviewers([], ["pci", "security"], reviewers, "u-pay")).toEqual(["pci", "security"]);
    expect(effectiveReviewers(["pci"], null, reviewers, "u-web")).toEqual([]);
    expect(effectiveReviewers(["pci", "design-system"], null, reviewers, "u-web")).toEqual(["design-system"]);
    expect(effectiveReviewers(null, null, reviewers, null)).toEqual([]);
  });
});

describe("applyTeamDefaults", () => {
  const models = [{ value: "anthropic::claude-sonnet-5-5" }, { value: "vllm::llama-4" }];
  const envs = [
    { id: "node", isDefault: true },
    { id: "locked", isDefault: false },
  ];

  it("puts the team's model first and marks its environment as the default", () => {
    const out = applyTeamDefaults(models, envs, { model: "vllm::llama-4", environmentId: "locked" });
    expect(out.models.map((m) => m.value)).toEqual(["vllm::llama-4", "anthropic::claude-sonnet-5-5"]);
    expect(out.environments).toEqual([
      { id: "node", isDefault: false },
      { id: "locked", isDefault: true },
    ]);
  });

  it("falls back to the organization's defaults when the team's aren't offered", () => {
    const out = applyTeamDefaults(models, envs, { model: "vllm::gone", environmentId: "gone" });
    expect(out.models).toEqual(models);
    expect(out.environments).toEqual(envs);
    expect(applyTeamDefaults(models, envs, null)).toEqual({ models, environments: envs });
  });
});

describe("handoffExecution", () => {
  it("hands a one-step plan off as one pull request, whatever the team says", () => {
    expect(handoffExecution(1, "stack")).toBe("single");
    expect(handoffExecution(0, null)).toBe("single");
  });
  it("follows the team's default otherwise, else a stack", () => {
    expect(handoffExecution(3, "single")).toBe("single");
    expect(handoffExecution(3, null)).toBe("stack");
    expect(handoffExecution(undefined, null)).toBe("stack");
  });
});

describe("parseTeamDefaults", () => {
  it("drops malformed fields", () => {
    expect(parseTeamDefaults({ model: 3, environmentId: "e", execution: "sideways", reviewers: ["a", "a", 4, ""] })).toEqual({ model: null, environmentId: "e", execution: null, reviewers: ["a"] });
    expect(parseTeamDefaults(null)).toEqual({ model: null, environmentId: null, execution: null, reviewers: null });
  });
});

describe("defaultEnvironment (gustwork#323)", () => {
  const envs = [
    { id: "a", name: "a", unitId: null, isDefault: false },
    { id: "b", name: "b", unitId: null, isDefault: true },
    { id: "c", name: "c", unitId: null, isDefault: false },
  ];
  const pick = (allowed: string[] | null, own?: string) => defaultEnvironment(envs, [{ id: "t", name: "T", access: { environments: allowed } }], ["t"], { environmentId: own })?.id;

  it("the team's default, else the organization's, else the first the team may use", () => {
    expect(pick(null, "c")).toBe("c");
    expect(pick(null)).toBe("b");
    expect(pick(["b"], "c")).toBe("b");
    expect(pick(["a", "c"])).toBe("a");
  });

  it("a team that may use none still gets the organization's default, so its run is refused rather than unrestricted", () => {
    expect(pick([])).toBe("b");
    expect(defaultEnvironment([], [], [], null)).toBeNull();
  });
});
