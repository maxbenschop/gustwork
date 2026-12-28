import { describe, expect, it } from "vitest";
import { atReviewCap, MAX_REVIEW_CAP, parseReviewCap, reviewBacklogByWorkspace, reviewCapReason, reviewUnits, type ReviewLoad } from "../src/review-cap";

const pr = (stack: string, number: number) => ({ stack, url: `https://github.com/acme/app/pull/${number}`, repo: "acme/app", number, title: `PR ${number}` });

describe("review cap (gustwork#214)", () => {
  it("reads the setting: empty is off, otherwise a whole number in range", () => {
    expect(parseReviewCap("")).toBeNull();
    expect(parseReviewCap(" 3 ")).toBe(3);
    for (const bad of ["0", "-1", "2.5", "x", String(MAX_REVIEW_CAP + 1)]) expect(() => parseReviewCap(bad), bad).toThrow(/whole number from 1 to/);
  });

  it("counts a stack once, and a hand-off still opening its pull request", () => {
    const load: ReviewLoad = {
      prs: [pr("gustwork/a", 1), pr("gustwork/a", 2), pr("gustwork/b", 3)],
      // One continues stack a (counted already), one is new.
      running: [
        { stack: "gustwork/a", runId: "r1" },
        { stack: "gustwork/c", runId: "r2" },
      ],
    };
    expect(reviewUnits(load)).toEqual({ open: 2, starting: 1, total: 3 });
    expect(atReviewCap(3, load)).toBe(true);
    expect(atReviewCap(4, load)).toBe(false);
    expect(atReviewCap(null, load)).toBe(false);
  });

  it("says why a hand-off waits, for a workspace and for a team", () => {
    const load = { prs: [pr("a", 1), pr("b", 2), pr("c", 3)], running: [] };
    expect(reviewCapReason({ kind: "workspace", cap: 3 }, load)).toBe("Waiting for review capacity: 3 agent pull requests are open in this workspace (the cap is 3).");
    expect(reviewCapReason({ kind: "team", cap: 2, name: "Payments" }, { prs: [pr("a", 1)], running: [{ stack: "b", runId: "r" }] })).toBe(
      "Waiting for review capacity: 1 agent pull request is open and 1 hand-off is opening one across the Payments team's workspaces (the cap is 2).",
    );
  });

  it("charts the backlog at the end of each week, per workspace", () => {
    const mon = (d: string) => new Date(`${d}T00:00:00Z`);
    const weeks = [mon("2026-11-23"), mon("2026-11-30"), mon("2026-12-07")];
    const now = new Date("2026-12-09T12:00:00Z");
    const rows = reviewBacklogByWorkspace(
      [
        { workspaceId: "w1", createdAt: new Date("2026-11-24T10:00:00Z"), endedAt: null },
        { workspaceId: "w1", createdAt: new Date("2026-11-25T10:00:00Z"), endedAt: new Date("2026-12-02T10:00:00Z") },
        // Opened after `now`'s cut-off for the current week: not counted yet.
        { workspaceId: "w2", createdAt: new Date("2026-12-10T10:00:00Z"), endedAt: null },
      ],
      weeks,
      now,
    );
    expect(rows).toEqual([{ workspaceId: "w1", weeks: [2, 1, 1] }]);
  });
});
