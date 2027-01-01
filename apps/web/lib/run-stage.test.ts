import { readdirSync, readFileSync } from "node:fs";
import { parseBlueprint } from "@gustwork/core";
import { describe, expect, it } from "vitest";
import { RUN_STAGES, blueprintUse, runStage, stageAccessibleName } from "./run-stage";

const BLUEPRINTS = new URL("../../../blueprints/", import.meta.url);
const builtIn = readdirSync(BLUEPRINTS)
  .filter((f) => f.endsWith(".yaml"))
  .map((f) => parseBlueprint(readFileSync(new URL(f, BLUEPRINTS), "utf8")));

const stage = (blueprint: string, stepKind?: string | null) => RUN_STAGES[runStage({ blueprint, stepKind })];

describe("runStage", () => {
  it("walks implement-plan through Code, CI and Review", () => {
    expect(stage("implement-plan", "provision")).toBe("Code");
    expect(stage("implement-plan", "clone")).toBe("Code");
    expect(stage("implement-plan", "agent")).toBe("Code");
    expect(stage("implement-plan", "checks")).toBe("Code");
    expect(stage("implement-plan", "push")).toBe("Code");
    expect(stage("implement-plan", "open_pr")).toBe("CI");
    expect(stage("implement-plan", "ci_loop")).toBe("CI");
    expect(stage("implement-plan", "review")).toBe("Review");
  });

  it("keeps planning and research runs in Plan", () => {
    expect(stage("plan", null)).toBe("Plan");
    expect(stage("plan", "agent")).toBe("Plan");
    expect(stage("research", "docs")).toBe("Plan");
    expect(stage("map-tests", "test_map")).toBe("Plan");
  });

  it("puts a PR review in Review from its first step", () => {
    expect(stage("review-pr", "provision")).toBe("Review");
    expect(stage("review-pr", "run")).toBe("Review");
    expect(stage("review-pr", "review")).toBe("Review");
  });

  it("follows the PR being worked on inside a stack", () => {
    const stack = (stackState: Parameters<typeof runStage>[0]["stackState"]) => RUN_STAGES[runStage({ blueprint: "implement-stack", stepKind: "stack", stackState })];
    expect(stack(null)).toBe("Code");
    expect(stack("implementing")).toBe("Code");
    expect(stack("ci_running")).toBe("CI");
    expect(stack("ci_failed")).toBe("CI");
    expect(stack("in_review")).toBe("Review");
    expect(stack("restacking")).toBe("Code");
  });

  it("treats repo blueprints as implementing unless their use says otherwise", () => {
    expect(blueprintUse("repo:upgrade-dependency")).toBe("implement");
    expect(stage("repo:upgrade-dependency", "agent")).toBe("Code");
    expect(RUN_STAGES[runStage({ blueprint: "repo:triage", use: "plan", stepKind: "agent" })]).toBe("Plan");
    expect(RUN_STAGES[runStage({ blueprint: "repo:audit", use: "review", stepKind: "agent" })]).toBe("Review");
  });

  it("falls back to the blueprint's own stage for steps it doesn't know", () => {
    expect(stage("implement-plan", "something_new")).toBe("Code");
    expect(stage("plan", "something_new")).toBe("Plan");
  });

  it("never moves a built-in blueprint backwards", () => {
    expect(builtIn.length).toBeGreaterThan(5);
    for (const bp of builtIn) {
      expect(blueprintUse(bp.name)).toBe(bp.use);
      const stages = bp.steps.map((s) => runStage({ blueprint: bp.name, stepKind: s.kind }));
      expect(stages, bp.name).toEqual([...stages].sort((a, b) => a - b));
    }
  });
});

describe("stageAccessibleName", () => {
  it("says which step of four, and its name", () => {
    expect(stageAccessibleName(2)).toBe("Running, step 3 of 4: CI");
    expect(stageAccessibleName(0)).toBe("Running, step 1 of 4: Plan");
    expect(stageAccessibleName(3, "Fixing review findings")).toBe("Running, step 4 of 4: Fixing review findings");
  });
});
