import { describe, expect, it } from "vitest";
import { AUTO_REVIEW_MODES, autoReviewDecision, autoReviewTarget, DEFAULT_AUTO_REVIEW, isAgentPullRequest, parseAutoReviewMode, type AutoReviewSettings, type PullRequestEvent } from "../src/index";

const pr = (over: Partial<PullRequestEvent> = {}): PullRequestEvent => ({
  action: "opened",
  repo: "acme/api",
  number: 7,
  draft: false,
  baseRef: "main",
  headRef: "fix-typo",
  headSha: "a".repeat(40),
  fromFork: false,
  authorIsBot: false,
  ...over,
});
const agentPr = (over: Partial<PullRequestEvent> = {}) => pr({ headRef: "gustwork/add-retries-1a2b3c", authorIsBot: true, ...over });
// The rules below are for "all" unless a test says otherwise; the default is tested on its own.
const decide = (settings: Partial<AutoReviewSettings>, e: PullRequestEvent) => autoReviewDecision({ ...DEFAULT_AUTO_REVIEW, mode: "all", ...settings }, e);

describe("DEFAULT_AUTO_REVIEW", () => {
  it("reviews only agents' pull requests in a new workspace (gustwork#194)", () => {
    expect(DEFAULT_AUTO_REVIEW).toEqual({ mode: "agent", drafts: false, bots: false });
    expect(autoReviewDecision(DEFAULT_AUTO_REVIEW, agentPr())).toEqual({ review: true });
    expect(autoReviewDecision(DEFAULT_AUTO_REVIEW, agentPr({ action: "synchronize" }))).toEqual({ review: true });
    expect(autoReviewDecision(DEFAULT_AUTO_REVIEW, pr())).toMatchObject({ review: false, reason: expect.stringContaining("only pull requests opened by agents") });
  });

  it("parses a mode from a form, falling back to the default", () => {
    for (const m of AUTO_REVIEW_MODES) expect(parseAutoReviewMode(m)).toBe(m);
    expect(parseAutoReviewMode("")).toBe("agent");
    expect(parseAutoReviewMode(null)).toBe("agent");
    expect(parseAutoReviewMode("everything")).toBe("agent");
  });
});

describe("autoReviewDecision", () => {
  it('"all" reviews a person\'s pull request', () => {
    expect(decide({}, pr())).toEqual({ review: true });
    expect(decide({}, pr({ action: "synchronize" }))).toEqual({ review: true });
  });

  it("skips drafts by default and reviews them once they are ready", () => {
    expect(decide({}, pr({ draft: true }))).toMatchObject({ review: false, reason: expect.stringContaining("draft") });
    expect(decide({}, pr({ action: "ready_for_review", draft: false }))).toEqual({ review: true });
    expect(decide({ drafts: true }, pr({ draft: true }))).toEqual({ review: true });
  });

  it("skips bots by default, but not Gustwork's own pull requests", () => {
    expect(decide({}, pr({ authorIsBot: true, headRef: "dependabot/npm/zod-4" }))).toMatchObject({ review: false, reason: expect.stringContaining("bots") });
    expect(decide({ bots: true }, pr({ authorIsBot: true }))).toEqual({ review: true });
    expect(decide({}, agentPr())).toEqual({ review: true });
  });

  it('"agent" reviews only pull requests from agent branches', () => {
    expect(decide({ mode: "agent" }, agentPr())).toEqual({ review: true });
    expect(decide({ mode: "agent" }, pr())).toMatchObject({ review: false });
    expect(decide({ mode: "agent" }, agentPr({ draft: true }))).toMatchObject({ review: false });
  });

  it('"none" reviews nothing', () => {
    expect(decide({ mode: "none", drafts: true, bots: true }, pr())).toMatchObject({ review: false });
    expect(decide({ mode: "none" }, agentPr())).toMatchObject({ review: false });
  });

  it("does not take a fork's gustwork/ branch for agent work", () => {
    expect(isAgentPullRequest(agentPr({ fromFork: true }))).toBe(false);
    expect(decide({ mode: "agent" }, agentPr({ fromFork: true }))).toMatchObject({ review: false });
    expect(decide({}, agentPr({ fromFork: true }))).toMatchObject({ review: false, reason: expect.stringContaining("bots") });
  });
});

describe("autoReviewTarget", () => {
  const now = new Date("2026-12-01T12:00:00Z");
  const providers = [
    { id: "p-1", unitId: null, models: ["small", "large"] },
    { id: "p-2", unitId: null, models: ["other"] },
  ];
  const team = (id: string, models: string[] | null) => ({ id, name: id, access: { models } });
  const pick = (over: Partial<Parameters<typeof autoReviewTarget>[0]> = {}) => autoReviewTarget({ providers, teams: [], budgets: [], workspace: { teamId: null }, chosen: null, now, ...over });

  it("uses the chosen model, or the first enabled one when that is gone", () => {
    expect(pick({ chosen: "p-1::large" })).toEqual({ providerId: "p-1", model: "large" });
    expect(pick({ chosen: "p-gone::large" })).toEqual({ providerId: "p-1", model: "small" });
    expect(pick({ providers: [] })).toMatchObject({ skipped: expect.stringContaining("no model") });
  });

  it("uses only providers the workspace's team may use", () => {
    const teams = [team("payments", ["p-2"]), team("platform", null)];
    expect(pick({ teams, workspace: { teamId: "payments" } })).toEqual({ providerId: "p-2", model: "other" });
    // A model saved before the team's access was narrowed is not used.
    expect(pick({ teams, workspace: { teamId: "payments" }, chosen: "p-1::large" })).toEqual({ providerId: "p-2", model: "other" });
    expect(pick({ teams, workspace: { teamId: "platform" }, chosen: "p-1::large" })).toEqual({ providerId: "p-1", model: "large" });
    expect(pick({ teams: [team("payments", [])], workspace: { teamId: "payments" } })).toMatchObject({ skipped: expect.stringContaining("may not use") });
  });

  it("lets a workspace without a team use only what every team allows", () => {
    expect(pick({ teams: [team("payments", ["p-2"]), team("platform", null)] })).toEqual({ providerId: "p-2", model: "other" });
  });

  it("queues nothing while a blocking budget of the team or the organization is used up", () => {
    const budget = (over: object) => ({ id: "b", scope: "team" as const, scopeId: "payments", name: "Payments", amountUsd: 100, alertAt: [], blocks: true, spentUsd: 100, ...over });
    const teams = [team("payments", null)];
    expect(pick({ teams, workspace: { teamId: "payments" }, budgets: [budget({})] })).toMatchObject({ skipped: expect.stringContaining("Payments") });
    expect(pick({ teams, workspace: { teamId: "payments" }, budgets: [budget({ scope: "org", scopeId: null, name: "Acme" })] })).toHaveProperty("skipped");
    expect(pick({ teams, workspace: { teamId: "payments" }, budgets: [budget({ blocks: false })] })).toHaveProperty("providerId");
    expect(pick({ teams, workspace: { teamId: "payments" }, budgets: [budget({ scopeId: "other-team" })] })).toHaveProperty("providerId");
  });
});

describe("agent pull requests under custom branch prefixes (#183)", () => {
  it("recognises the prefixes in use, or a branch a run is known to have pushed", () => {
    const e = pr({ headRef: "bot/ENG-12-fix-login-3fa9c1" });
    expect(isAgentPullRequest(e)).toBe(false);
    expect(isAgentPullRequest(e, ["gustwork/", "bot/"])).toBe(true);
    expect(isAgentPullRequest(e, ["gustwork/"], true)).toBe(true);
    expect(isAgentPullRequest({ ...e, fromFork: true }, ["bot/"], true)).toBe(false);
    expect(isAgentPullRequest(pr({ headRef: "bot/" }), ["bot/"])).toBe(false);
    expect(isAgentPullRequest(pr({ headRef: "main" }), [""])).toBe(false);
  });

  it("lets the caller decide for the review", () => {
    const settings: AutoReviewSettings = { mode: "agent", drafts: false, bots: false };
    const e = pr({ headRef: "bot/fix-3fa9c1", authorIsBot: true });
    expect(autoReviewDecision(settings, e).review).toBe(false);
    expect(autoReviewDecision(settings, e, true)).toEqual({ review: true });
  });
});
