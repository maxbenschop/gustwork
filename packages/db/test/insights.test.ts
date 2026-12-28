/** HALL-64: the rows behind Insights, on PGlite with Gustwork's schema (docs/insights.md). */
import { computeInsights } from "@gustwork/core";
import { beforeAll, describe, expect, it } from "vitest";
import { loadInsightsData } from "../src/insights";
import { migratedPglite, pgliteSystemDb } from "../src/testing";
import { messages, modelCalls, organizations, planReviews, plans, planVersions, pullRequests, runEvents, runs, sessions, takeovers, teams, users, workspaces } from "../src/schema";
import type { Db } from "../src/index";

const at = (s: string) => new Date(`${s}Z`);
const from = at("2026-11-01T00:00:00");
const to = at("2026-12-01T00:00:00");

describe("loadInsightsData (Postgres)", () => {
  let db: Db;
  let wsA: string;
  let wsB: string;
  let teamA: string;

  beforeAll(async () => {
    db = pgliteSystemDb(await migratedPglite());
    const [org] = await db.insert(organizations).values({ name: "Acme" }).returning();
    const organizationId = org!.id;
    const [sam] = await db.insert(users).values({ organizationId, name: "Sam", email: "sam@example.com" }).returning();
    const [ana] = await db.insert(users).values({ organizationId, name: "Ana", email: "ana@example.com" }).returning();
    const [t] = await db.insert(teams).values({ organizationId, name: "Payments" }).returning();
    teamA = t!.id;
    const [a] = await db.insert(workspaces).values({ name: "API", repo: "acme/api", teamId: teamA }).returning();
    const [b] = await db.insert(workspaces).values({ name: "Web", repo: "acme/web" }).returning();
    wsA = a!.id;
    wsB = b!.id;

    const [session] = await db.insert(sessions).values({ workspaceId: wsA, title: "Rate limits", createdBy: sam!.id }).returning();
    const [run] = await db
      .insert(runs)
      .values({ workspaceId: wsA, sessionId: session!.id, blueprint: "implement-plan", model: "m", harness: "auto", createdBy: sam!.id, createdAt: at("2026-11-10T09:00:00"), sandboxMs: 3_600_000, sandboxRateUsd: 1 })
      .returning();
    await db.insert(runs).values({ workspaceId: wsB, blueprint: "fix-ci", model: "m", harness: "auto", createdBy: ana!.id, createdAt: at("2026-11-12T09:00:00"), status: "needs_human" });
    // Outside the period.
    await db.insert(runs).values({ workspaceId: wsA, blueprint: "implement-plan", model: "m", harness: "auto", createdAt: at("2026-10-01T09:00:00") });

    await db.insert(modelCalls).values([
      { runId: run!.id, model: "m", requestedModel: "m", path: "/v1/messages", status: 200, latencyMs: 1, costUsd: 1.5 },
      { runId: run!.id, model: "m", requestedModel: "m", path: "/v1/messages", status: 200, latencyMs: 1, costUsd: null },
    ]);
    await db.insert(runEvents).values([
      { runId: run!.id, event: { type: "log", step: "implement", message: "CI round 1: failed" } },
      { runId: run!.id, event: { type: "log", step: "implement", message: "CI round 2: passed" } },
      { runId: run!.id, event: { type: "log", step: "implement", message: "Pushed" } },
    ]);
    await db.insert(messages).values([
      { sessionId: session!.id, role: "assistant", kind: "question", content: "Which header?", runId: run!.id },
      { sessionId: session!.id, role: "user", content: "X-RateLimit", authorId: ana!.id, createdAt: at("2026-11-10T10:00:00") },
    ]);
    await db.insert(takeovers).values({ runId: run!.id, userName: "Sam", endedAt: at("2026-11-10T11:00:00") });
    await db.insert(pullRequests).values([
      {
        runId: run!.id,
        workspaceId: wsA,
        repo: "acme/api",
        number: 10,
        url: "u10",
        title: "Add rate limits",
        base: "main",
        head: "g/1",
        files: ["src/limits.ts"],
        createdAt: at("2026-11-10T10:00:00"),
        firstReviewedAt: at("2026-11-10T12:00:00"),
        mergedAt: at("2026-11-11T10:00:00"),
        closedAt: at("2026-11-11T10:00:00"),
        state: "merged",
      },
      { runId: run!.id, workspaceId: wsA, repo: "acme/api", number: 11, url: "u11", title: "Fix limits", base: "main", head: "g/2", files: ["src/limits.ts"], createdAt: at("2026-11-12T10:00:00") },
    ]);
    const [plan] = await db.insert(plans).values({ sessionId: session!.id, title: "Plan" }).returning();
    const [v1] = await db.insert(planVersions).values({ planId: plan!.id, version: 1, content: "x", createdAt: at("2026-11-09T10:00:00") }).returning();
    await db.insert(planReviews).values({ planVersionId: v1!.id, reviewerId: ana!.id, reviewerName: "Ana", state: "approved", updatedAt: at("2026-11-09T12:00:00") });
  }, 60_000);

  it("loads every workspace, with costs, CI rounds, questions, take-overs and activity", async () => {
    const data = await loadInsightsData(db, { from, to, workspaceIds: null, followUpDays: 7 });
    expect(data.runs).toHaveLength(2);
    const run = data.runs.find((r) => r.workspaceId === wsA)!;
    expect(run).toMatchObject({ teamId: teamA, ciRounds: 2, questions: 1, takeovers: 1 });
    expect(run.costUsd).toBeCloseTo(2.5);
    expect(data.prs.map((p) => p.number).sort()).toEqual([10, 11]);
    expect(data.candidates.map((c) => c.number).sort()).toEqual([10, 11]);
    expect(new Set(data.activity.map((a) => a.userId)).size).toBe(2);
    expect(data.planVersions).toHaveLength(1);
    expect(data.planApprovals).toHaveLength(1);

    const r = computeInsights(data, { from, to, now: to, slaHours: 4 });
    expect(r).toMatchObject({ runsStarted: 2, prsOpened: 2, prsMerged: 1, runsNeedingHuman: 2, activeUsers: 2, plansWritten: 1, plansApproved: 1 });
    expect(r.followUps.map((f) => [f.pr.number, f.reason, f.by?.number])).toEqual([[10, "fixed", 11]]);
  });

  it("narrows to workspaces and blueprints", async () => {
    const onlyB = await loadInsightsData(db, { from, to, workspaceIds: [wsB], followUpDays: 7 });
    expect(onlyB.runs.map((r) => r.blueprint)).toEqual(["fix-ci"]);
    expect(onlyB.prs).toHaveLength(0);
    expect(onlyB.planVersions).toHaveLength(0);
    const fixCi = await loadInsightsData(db, { from, to, workspaceIds: null, blueprint: "fix-ci", followUpDays: 7 });
    expect(fixCi.runs).toHaveLength(1);
    expect(fixCi.prs).toHaveLength(0);
    expect(await loadInsightsData(db, { from, to, workspaceIds: [], followUpDays: 7 })).toMatchObject({ runs: [], prs: [], activity: [] });
  });

  // Runs last: it adds rows the tests above don't expect.
  it("counts a merged PR without merged_at (missed webhook) as merged at its closed_at", async () => {
    const [c] = await db.insert(workspaces).values({ name: "Docs", repo: "acme/docs" }).returning();
    const [run] = await db.insert(runs).values({ workspaceId: c!.id, blueprint: "implement-plan", model: "m", harness: "auto", createdAt: at("2026-11-20T09:00:00") }).returning();
    await db.insert(pullRequests).values({
      runId: run!.id,
      workspaceId: c!.id,
      repo: "acme/docs",
      number: 5,
      url: "u5",
      title: "Document limits",
      base: "main",
      head: "g/5",
      createdAt: at("2026-11-20T10:00:00"),
      closedAt: at("2026-11-21T10:00:00"),
      state: "merged",
    });
    const data = await loadInsightsData(db, { from, to, workspaceIds: [c!.id], followUpDays: 7 });
    expect(data.prs[0]!.mergedAt).toEqual(at("2026-11-21T10:00:00"));
    const r = computeInsights(data, { from, to, now: to, slaHours: 4 });
    expect(r).toMatchObject({ prsOpened: 1, prsMerged: 1, prsClosedUnmerged: 0, mergeRate: 1 });
    expect(r.prToMerge?.medianMs).toBe(86_400_000);
    expect(r.costPerMergedPr).toBe(0);
  });
});
