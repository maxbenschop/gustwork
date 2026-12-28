import { describe, expect, it } from "vitest";
import {
  activeUsersByTeam,
  computeInsights,
  digestText,
  duration,
  followUpOf,
  isSharedFile,
  forTeam,
  insightsPeriod,
  previousMonth,
  trendWeeks,
  weekStart,
  weeklyTrend,
  type FollowUpCandidate,
  type InsightPr,
  type InsightRun,
  type InsightsData,
} from "../src/insights";

const H = 3_600_000;
const at = (s: string) => new Date(`${s}Z`);
const from = at("2026-11-01T00:00:00");
const to = at("2026-12-01T00:00:00");
const now = at("2026-12-03T12:00:00");

const run = (o: Partial<InsightRun> = {}): InsightRun => ({
  id: "r1",
  createdAt: at("2026-11-10T09:00:00"),
  createdBy: "u1",
  workspaceId: "w1",
  teamId: "t1",
  blueprint: "implement-plan",
  status: "succeeded",
  costUsd: 2,
  ciRounds: 0,
  questions: 0,
  takeovers: 0,
  ...o,
});

const pr = (o: Partial<InsightPr> = {}): InsightPr => ({
  id: "p1",
  runId: "r1",
  workspaceId: "w1",
  teamId: "t1",
  blueprint: "implement-plan",
  repo: "acme/api",
  number: 10,
  url: "https://github.com/acme/api/pull/10",
  title: "Add rate limits",
  files: ["src/limits.ts"],
  handedOffAt: at("2026-11-10T09:00:00"),
  createdAt: at("2026-11-10T10:00:00"),
  firstReviewedAt: at("2026-11-10T12:00:00"),
  mergedAt: at("2026-11-11T10:00:00"),
  closedAt: at("2026-11-11T10:00:00"),
  state: "merged",
  deployStatus: null,
  ...o,
});

const cand = (o: Partial<FollowUpCandidate> = {}): FollowUpCandidate => ({
  id: "c1",
  workspaceId: "w1",
  repo: "acme/api",
  number: 11,
  title: "Fix rate limit off-by-one",
  url: "https://github.com/acme/api/pull/11",
  files: ["src/limits.ts"],
  createdAt: at("2026-11-12T10:00:00"),
  ...o,
});

const data = (o: Partial<InsightsData> = {}): InsightsData => ({ runs: [], prs: [], candidates: [], activity: [], planVersions: [], planApprovals: [], ...o });
const report = (d: InsightsData) => computeInsights(d, { from, to, now, slaHours: 4 });

describe("computeInsights", () => {
  it("counts PRs by their own events, like GitHub shows them", () => {
    const r = report(
      data({
        prs: [
          pr(),
          // Opened before the period, merged in it.
          pr({ id: "p2", number: 2, createdAt: at("2026-10-30T10:00:00"), handedOffAt: at("2026-10-30T09:00:00"), firstReviewedAt: at("2026-10-30T11:00:00"), mergedAt: at("2026-11-02T10:00:00") }),
          // Opened in the period, closed without merge.
          pr({ id: "p3", number: 3, mergedAt: null, state: "closed", closedAt: at("2026-11-20T10:00:00"), firstReviewedAt: null }),
          // Opened in the period, still open.
          pr({ id: "p4", number: 4, mergedAt: null, closedAt: null, state: "open", firstReviewedAt: null, createdAt: at("2026-11-30T23:00:00") }),
        ],
      }),
    );
    expect(r.prsOpened).toBe(3);
    expect(r.prsMerged).toBe(2);
    expect(r.prsClosedUnmerged).toBe(1);
    expect(r.mergeRate).toBeCloseTo(2 / 3);
  });

  it("measures hand-off to PR, PR to first review and PR to merge as medians", () => {
    const r = report(data({ prs: [pr(), pr({ id: "p2", number: 2, createdAt: at("2026-11-10T12:00:00"), firstReviewedAt: at("2026-11-10T20:00:00"), mergedAt: null, state: "open", closedAt: null })] }));
    expect(r.handoffToPr).toEqual({ count: 2, medianMs: 1 * H, p75Ms: 3 * H });
    expect(r.prToFirstReview).toEqual({ count: 2, medianMs: 2 * H, p75Ms: 8 * H });
    expect(r.prToMerge).toEqual({ count: 1, medianMs: 24 * H, p75Ms: 24 * H });
  });

  it("counts review SLA breaches, including PRs still waiting", () => {
    const r = report(
      data({
        prs: [
          pr(), // reviewed after 2 h
          pr({ id: "p2", number: 2, firstReviewedAt: at("2026-11-10T15:00:00") }), // 5 h
          pr({ id: "p3", number: 3, firstReviewedAt: null, mergedAt: null, closedAt: null, state: "open", createdAt: at("2026-11-29T10:00:00") }), // still waiting
        ],
      }),
    );
    expect(r.slaBreaches).toBe(2);
  });

  it("adds up run figures for runs handed off in the period", () => {
    const r = report(
      data({
        runs: [
          run({ ciRounds: 2 }),
          run({ id: "r2", ciRounds: 1, questions: 1 }),
          run({ id: "r3", takeovers: 1 }),
          run({ id: "r4", status: "needs_human" }),
          run({ id: "r5", createdAt: at("2026-10-01T00:00:00"), takeovers: 3 }),
        ],
        prs: [pr()],
      }),
    );
    expect(r.runsStarted).toBe(4);
    expect(r.ciRounds).toBe(3);
    expect(r.ciRoundsPerRun).toBe(1.5);
    expect(r.runsNeedingHuman).toBe(3);
    expect(r.takeovers).toBe(1);
    expect(r.questions).toBe(1);
    expect(r.costUsd).toBe(8);
    expect(r.costPerMergedPr).toBe(8);
  });

  it("counts active people and plans once each", () => {
    const r = report(
      data({
        activity: [
          { userId: "u1", day: "2026-11-02", workspaceId: "w1", teamId: "t1" },
          { userId: "u1", day: "2026-11-03", workspaceId: "w2", teamId: null },
          { userId: "u2", day: "2026-11-30", workspaceId: "w1", teamId: "t1" },
          { userId: "u3", day: "2026-12-01", workspaceId: "w1", teamId: "t1" },
        ],
        planVersions: [
          { planId: "a", at: at("2026-11-02T00:00:00"), workspaceId: "w1", teamId: "t1" },
          { planId: "a", at: at("2026-11-03T00:00:00"), workspaceId: "w1", teamId: "t1" },
          { planId: "b", at: at("2026-11-04T00:00:00"), workspaceId: "w1", teamId: "t1" },
        ],
        planApprovals: [{ planId: "a", at: at("2026-11-05T00:00:00"), workspaceId: "w1", teamId: "t1" }],
      }),
    );
    expect(r.activeUsers).toBe(2);
    expect(r.plansWritten).toBe(2);
    expect(r.plansApproved).toBe(1);
  });

  it("splits by team", () => {
    const d = data({ runs: [run(), run({ id: "r2", teamId: null })], prs: [pr(), pr({ id: "p2", teamId: "t2" })] });
    expect(report(forTeam(d, "t1"))).toMatchObject({ runsStarted: 1, prsMerged: 1 });
    expect(report(forTeam(d, null))).toMatchObject({ runsStarted: 1, prsMerged: 0 });
  });
});

describe("followUpOf", () => {
  it("flags a rolled-back or failed deploy first", () => {
    expect(followUpOf(pr({ deployStatus: "rolled_back" }), [])?.reason).toBe("rolled_back");
    expect(followUpOf(pr({ deployStatus: "failure" }), [])?.reason).toBe("deploy_failed");
    expect(followUpOf(pr({ deployStatus: "success" }), [])).toBeNull();
  });

  it("finds a revert by title or number", () => {
    expect(followUpOf(pr(), [cand({ title: 'Revert "Add rate limits"', files: [] })])?.reason).toBe("reverted");
    expect(followUpOf(pr(), [cand({ title: "Revert #10", files: [] })])?.reason).toBe("reverted");
    expect(followUpOf(pr(), [cand({ title: "Revert #100", files: [] })])).toBeNull();
  });

  it("finds a fix that touches the same files within the window", () => {
    const f = followUpOf(pr(), [cand()]);
    expect(f?.reason).toBe("fixed");
    expect(f?.by?.number).toBe(11);
    expect(followUpOf(pr(), [cand({ files: ["src/other.ts"] })])).toBeNull();
    expect(followUpOf(pr(), [cand({ repo: "acme/web" })])).toBeNull();
    expect(followUpOf(pr(), [cand({ createdAt: at("2026-11-19T10:00:00") })])).toBeNull();
    expect(followUpOf(pr(), [cand({ createdAt: at("2026-11-19T10:00:00") })], 10)?.reason).toBe("fixed");
    expect(followUpOf(pr(), [cand({ title: "Tune rate limits" })])).toBeNull();
  });

  it("doesn't count lockfiles, manifests or changelogs as touching the same files", () => {
    const merged = pr({ title: "Add dark mode", files: ["src/theme.ts", "pnpm-lock.yaml", "package.json", "CHANGELOG.md"] });
    expect(followUpOf(merged, [cand({ title: "Fix flaky login test", files: ["pnpm-lock.yaml", "apps/web/package.json", "CHANGELOG.md", "e2e/login.spec.ts"] })])).toBeNull();
    expect(followUpOf(merged, [cand({ title: "Fix theme contrast", files: ["pnpm-lock.yaml", "src/theme.ts"] })])?.reason).toBe("fixed");
    expect(isSharedFile("packages/x/yarn.lock")).toBe(true);
    expect(isSharedFile("src/lockfile.ts")).toBe(false);
  });

  it("ignores PRs that weren't merged", () => {
    expect(followUpOf(pr({ mergedAt: null, deployStatus: "rolled_back" }), [cand()])).toBeNull();
  });
});

describe("weeks and trends", () => {
  it("starts weeks on Monday, UTC", () => {
    expect(weekStart(at("2026-12-03T12:00:00")).toISOString()).toBe("2026-11-30T00:00:00.000Z");
    expect(weekStart(at("2026-11-30T00:00:00")).toISOString()).toBe("2026-11-30T00:00:00.000Z");
    expect(weekStart(at("2026-12-06T23:59:00")).toISOString()).toBe("2026-11-30T00:00:00.000Z");
  });

  it("ends the trend in the period's last week", () => {
    const weeks = trendWeeks(to, 3);
    expect(weeks.map((w) => w.toISOString().slice(0, 10))).toEqual(["2026-11-16", "2026-11-23", "2026-11-30"]);
  });

  it("counts per week", () => {
    const weeks = trendWeeks(to, 2);
    const t = weeklyTrend(data({ runs: [run({ createdAt: at("2026-11-24T00:00:00") })], prs: [pr({ mergedAt: at("2026-11-30T10:00:00") })] }), weeks, now, 4);
    expect(t.map((p) => [p.runsStarted, p.prsMerged])).toEqual([
      [1, 0],
      [0, 1],
    ]);
  });

  it("counts distinct active people per team and week", () => {
    const weeks = trendWeeks(to, 2);
    const rows = activeUsersByTeam(
      [
        { userId: "u1", day: "2026-11-24", workspaceId: "w1", teamId: "t1" },
        { userId: "u1", day: "2026-11-25", workspaceId: "w1", teamId: "t1" },
        { userId: "u2", day: "2026-11-30", workspaceId: "w1", teamId: "t1" },
        { userId: "u3", day: "2026-11-30", workspaceId: "w2", teamId: null },
        { userId: "u4", day: "2026-10-01", workspaceId: "w2", teamId: "t9" },
      ],
      weeks,
    );
    expect(rows).toEqual([
      { teamId: "t1", weeks: [1, 1] },
      { teamId: null, weeks: [0, 1] },
    ]);
  });
});

describe("periods and the digest", () => {
  it("defaults to the last 30 days and knows recent months", () => {
    expect(insightsPeriod(undefined, now).key).toBe("30d");
    expect(insightsPeriod("nonsense", now).key).toBe("30d");
    const nov = insightsPeriod("2026-11", now);
    expect([nov.from.toISOString(), nov.to.toISOString(), nov.label]).toEqual(["2026-11-01T00:00:00.000Z", "2026-12-01T00:00:00.000Z", "November 2026"]);
    // This month ends now, not in the future.
    expect(insightsPeriod("2026-12", now).to).toEqual(now);
  });

  it("digests the month before", () => {
    expect(previousMonth(now).key).toBe("2026-11");
    expect(previousMonth(at("2027-01-01T07:00:00")).key).toBe("2026-12");
    const r = report(data({ runs: [run()], prs: [pr()] }));
    const text = digestText(r, { ...r, runsStarted: 3 });
    expect(text).toContain("Runs handed off: 1 (-2 on the month before)");
    expect(text).toContain("Merge rate: 100%");
    expect(text).toContain("Cost per merged PR: $2.00");
  });

  it("keeps durations to the non-negative ones", () => {
    expect(duration([])).toBeNull();
    expect(duration([-5, 10])).toEqual({ count: 1, medianMs: 10, p75Ms: 10 });
  });
});
