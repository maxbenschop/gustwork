import { describe, expect, it } from "vitest";
import { MAX_RESUMES, parseBlueprint, planRecovery, stepsToSkip, usableWip, type Checkpoint } from "../src/index";

const implement = parseBlueprint(`
name: implement
use: implement
steps:
  - { id: sandbox, kind: provision }
  - { id: checkout, kind: clone, createBranch: true }
  - { id: build, kind: agent, prompt: "@agents/implement.md" }
  - { id: lint, kind: run, cmd: "make lint", allowFail: true }
  - { id: push, kind: push }
  - { id: pr, kind: open_pr, title: "Do the thing" }
  - { id: ci, kind: ci_loop }
  - { id: review, kind: review, reviewers: [security] }
`);

const cp = (...completed: string[]): Checkpoint => ({ completed, vars: {}, prs: [] });
const ok = { blueprint: implement, resumes: 0, deadline: 10_000, now: 0 };

describe("stepsToSkip", () => {
  it("skips nothing without a checkpoint", () => {
    expect(stepsToSkip(implement, undefined).size).toBe(0);
  });

  it("redoes the agent's work when it was never pushed", () => {
    expect([...stepsToSkip(implement, cp("sandbox", "checkout", "build", "lint"))]).toEqual([]);
  });

  it("skips pushed work and opened PRs but rebuilds the sandbox", () => {
    expect([...stepsToSkip(implement, cp("sandbox", "checkout", "build", "lint", "push", "pr"))]).toEqual(["build", "push", "pr"]);
  });

  it("redoes unpushed agent work even when a later step saved output", () => {
    const bp = parseBlueprint(`
name: summarise
use: implement
steps:
  - { id: sandbox, kind: provision }
  - { id: checkout, kind: clone, createBranch: true }
  - { id: build, kind: agent, prompt: "x" }
  - { id: summary, kind: agent, prompt: "y", output: { kind: message } }
  - { id: push, kind: push }
  - { id: pr, kind: open_pr, title: "t" }
`);
    expect([...stepsToSkip(bp, cp("sandbox", "checkout", "build", "summary"))]).toEqual([]);
    expect([...stepsToSkip(bp, cp("sandbox", "checkout", "build", "summary", "push"))]).toEqual(["build", "summary", "push"]);
  });

  it("redoes an agent step with output when its code was never pushed", () => {
    const bp = parseBlueprint(`
name: implement-with-answer
use: implement
steps:
  - { id: sandbox, kind: provision }
  - { id: checkout, kind: clone, createBranch: true }
  - { id: implement, kind: agent, prompt: "x", output: { kind: message } }
  - { id: push, kind: push }
  - { id: pr, kind: open_pr, title: "t" }
`);
    expect([...stepsToSkip(bp, cp("sandbox", "checkout", "implement"))]).toEqual([]);
    expect([...stepsToSkip(bp, cp("sandbox", "checkout", "implement", "push"))]).toEqual(["implement", "push"]);
  });

  it("doesn't count saved output as saved code: a later review needs the agent's changes", () => {
    const plan = parseBlueprint(`
name: plan
use: plan
steps:
  - { id: sandbox, kind: provision }
  - { id: checkout, kind: clone }
  - { id: write, kind: agent, prompt: "x", output: { kind: plan } }
  - { id: check, kind: review, reviewers: [security] }
`);
    expect([...stepsToSkip(plan, cp("sandbox", "checkout", "write"))]).toEqual([]);
  });

  it("redoes a finished docs step: its pages live in the sandbox", () => {
    const research = parseBlueprint(`
name: research
use: research
steps:
  - { id: sandbox, kind: provision }
  - { id: checkout, kind: clone }
  - { id: docs, kind: docs }
  - { id: answer, kind: agent, prompt: "@agents/research.md", output: { kind: message } }
`);
    expect([...stepsToSkip(research, cp("sandbox", "checkout", "docs"))]).toEqual([]);
  });
});

describe("stepsToSkip with the agent's saved work", () => {
  const twoAgents = parseBlueprint(`
name: two-agents
use: implement
steps:
  - { id: sandbox, kind: provision }
  - { id: checkout, kind: clone, createBranch: true }
  - { id: build, kind: agent, prompt: "x" }
  - { id: polish, kind: agent, prompt: "y" }
  - { id: push, kind: push }
  - { id: pr, kind: open_pr, title: "t" }
`);

  it("skips an unpushed agent step whose finished work was saved", () => {
    expect([...stepsToSkip(implement, cp("sandbox", "checkout", "build"), { step: "build", final: true })]).toEqual(["build"]);
  });

  it("redoes an agent step whose work was saved before it finished, but skips the agent steps before it", () => {
    expect([...stepsToSkip(twoAgents, cp("sandbox", "checkout", "build"), { step: "polish", final: false })]).toEqual(["build"]);
    expect([...stepsToSkip(twoAgents, cp("sandbox", "checkout", "build", "polish"), { step: "polish", final: false })]).toEqual(["build"]);
  });

  it("ignores saved work from before the last push, from another step, or without a checkout", () => {
    const pushed = cp("sandbox", "checkout", "build", "lint", "push");
    expect(usableWip(implement, pushed, { step: "build", final: true })).toBe(false);
    expect(usableWip(implement, cp(), { step: "lint", final: true })).toBe(false);
    expect(usableWip(implement, cp(), { step: "gone", final: true })).toBe(false);
    expect(usableWip(implement, cp(), { step: "build", item: 1, final: true })).toBe(false);
    const noClone = parseBlueprint("name: x\nuse: research\nsteps:\n  - { id: a, kind: provision }\n  - { id: b, kind: agent, prompt: x }\n");
    expect(usableWip(noClone, cp("a"), { step: "b", final: true })).toBe(false);
    expect([...stepsToSkip(noClone, cp("a", "b"), { step: "b", final: true })]).toEqual([]);
  });
});

describe("planRecovery", () => {
  it("resumes a run interrupted in a step that is safe to repeat", () => {
    expect(planRecovery({ ...ok, checkpoint: null })).toEqual({ action: "resume" });
    expect(planRecovery({ ...ok, checkpoint: cp("sandbox", "checkout", "build", "lint", "push", "pr") })).toEqual({ action: "resume" });
  });

  it("fails a run interrupted while opening a PR", () => {
    const r = planRecovery({ ...ok, checkpoint: cp("sandbox", "checkout", "build", "lint", "push") });
    expect(r).toMatchObject({ action: "fail", reason: expect.stringContaining('"pr"') });
  });

  it("resumes a run interrupted in a stack: it starts at the first PR that isn't done", () => {
    const stack = parseBlueprint(`
name: implement-stack
use: implement
steps:
  - { id: sandbox, kind: provision }
  - { id: checkout, kind: clone }
  - { id: stack, kind: stack }
`);
    expect(planRecovery({ ...ok, blueprint: stack, checkpoint: cp("sandbox", "checkout") })).toEqual({ action: "resume" });
  });

  it("fails a run past its time limit", () => {
    expect(planRecovery({ ...ok, checkpoint: null, now: 10_000 })).toMatchObject({ action: "fail", reason: expect.stringContaining("time limit") });
  });

  it("gives up after too many resumes", () => {
    expect(planRecovery({ ...ok, checkpoint: null, resumes: MAX_RESUMES })).toMatchObject({ action: "fail" });
  });

  it("still resumes a run handed off on shutdown after it used up its crash resumes", () => {
    expect(planRecovery({ ...ok, checkpoint: null, resumes: MAX_RESUMES, handedOff: true })).toEqual({ action: "resume" });
  });

  it("fails when the blueprint is gone", () => {
    expect(planRecovery({ ...ok, blueprint: undefined, checkpoint: null })).toMatchObject({ action: "fail" });
  });
});

describe("blueprint time limit", () => {
  it("defaults to 12 hours and is capped at a day", () => {
    expect(implement.timeoutMinutes).toBe(720);
    expect(() => parseBlueprint("name: x\nuse: research\ntimeoutMinutes: 2000\nsteps:\n  - { id: a, kind: provision }\n")).toThrow();
  });
});
