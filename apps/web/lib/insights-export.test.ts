import { computeInsights, type InsightPr } from "@gustwork/core";
import { describe, expect, it } from "vitest";
import { figures, prJson, prsCsv, summaryCsv } from "./insights-export";

const at = (s: string) => new Date(`${s}Z`);
const pr: InsightPr = {
  id: "p1",
  runId: "r1",
  workspaceId: "w1",
  teamId: "t1",
  blueprint: "implement-plan",
  repo: "acme/api",
  number: 10,
  url: "https://github.com/acme/api/pull/10",
  title: "=Add, \"rate\" limits",
  files: [],
  handedOffAt: at("2026-11-10T09:00:00"),
  createdAt: at("2026-11-10T10:00:00"),
  firstReviewedAt: null,
  mergedAt: at("2026-11-10T16:00:00"),
  closedAt: at("2026-11-10T16:00:00"),
  state: "merged",
  deployStatus: "rolled_back",
};
const report = computeInsights(
  { runs: [], prs: [pr], candidates: [], activity: [], planVersions: [], planApprovals: [] },
  { from: at("2026-11-01T00:00:00"), to: at("2026-12-01T00:00:00"), now: at("2026-12-01T00:00:00"), slaHours: 4 },
);

describe("insights export", () => {
  it("gives hours and empty figures as null", () => {
    expect(figures(report)).toMatchObject({ prsMerged: 1, mergeRate: 1, prToMergeMedianHours: 6, handoffToPrMedianHours: 1, prToFirstReviewMedianHours: null, costPerMergedPrUsd: 0, followUps: 1 });
  });

  it("writes one row per team and a total", () => {
    const lines = summaryCsv(report, [{ name: "Payments", report }]).trimEnd().split("\r\n");
    expect(lines).toHaveLength(3);
    expect(lines[0]!.startsWith("Team,Runs handed off,PRs opened,PRs merged")).toBe(true);
    expect(lines[2]!.startsWith("Total,0,1,1,0,1,1,1,,")).toBe(true);
  });

  it("lists PRs with GitHub's timestamps, escaping titles", () => {
    const followUp = report.followUps[0]!;
    const csv = prsCsv([{ pr, followUp }]);
    expect(csv).toContain(`acme/api,10,https://github.com/acme/api/pull/10,"'=Add, ""rate"" limits",implement-plan,2026-11-10T09:00:00.000Z,2026-11-10T10:00:00.000Z,,2026-11-10T16:00:00.000Z`);
    expect(csv).toContain(",merged,rolled_back,,\r\n");
    expect(prsCsv([{ pr, followUp, host: "gitlab" }])).toContain(",merged,rolled_back,,GitLab\r\n");
    expect(prJson({ pr, followUp, host: "gitlab" }).codeHost).toBe("gitlab");
    expect(prJson({ pr, followUp })).toMatchObject({ number: 10, firstReviewedAt: null, followUp: { reason: "rolled_back", by: null } });
  });
});
