import { describe, expect, it } from "vitest";
import { buildMyWork, countChanges, signature, type MyWorkInput, type WorkRun, type WorkSession } from "./my-work";
import { startOfDay } from "./time";

const ME = "me";
const PRIYA = "priya";
const NOW = new Date("2026-12-01T15:00:00Z");
const DAY = new Date("2026-12-01T00:00:00Z");
const at = (minutesAgo: number) => new Date(NOW.getTime() - minutesAgo * 60_000);

const session = (id: string, over: Partial<WorkSession> = {}): WorkSession => ({
  id,
  workspaceId: "ws1",
  workspaceName: "Payments API",
  title: `Session ${id}`,
  createdBy: ME,
  createdAt: at(600),
  ...over,
});

let n = 0;
const run = (over: Partial<WorkRun> = {}): WorkRun => ({
  id: `run${++n}`,
  startedAt: over.createdAt ?? at(120),
  workspaceId: "ws1",
  workspaceName: "Payments API",
  sessionId: null,
  blueprint: "research",
  status: "succeeded",
  createdBy: ME,
  createdAt: at(120),
  finishedAt: at(110),
  branch: null,
  prUrl: null,
  error: null,
  ...over,
});

const build = (over: Partial<MyWorkInput>) => buildMyWork({ userId: ME, now: NOW, dayStart: DAY, sessions: [], runs: [], questions: [], plans: [], prEvents: [], ...over });

describe("My work", () => {
  it("lists only my sessions and runs, across workspaces", () => {
    const mine = session("a");
    const other = session("b", { createdBy: PRIYA, workspaceId: "ws2", workspaceName: "Dashboard" });
    const joined = session("c", { createdBy: PRIYA, workspaceId: "ws2", workspaceName: "Dashboard" });
    const w = build({
      sessions: [mine, other, joined],
      runs: [
        run({ sessionId: "a", status: "running", finishedAt: null }),
        run({ sessionId: "b", status: "running", finishedAt: null, createdBy: PRIYA }),
        run({ sessionId: "c", status: "queued", startedAt: null, finishedAt: null }),
        run({ status: "running", blueprint: "review-pr", finishedAt: null }),
        run({ status: "running", blueprint: "review-pr", finishedAt: null, createdBy: PRIYA }),
      ],
    });
    expect(w.inFlight.map((r) => r.name).sort()).toEqual(["PR review", "Session a", "Session c"]);
    expect(w.figures.running).toBe(3);
    expect(new Set(w.inFlight.map((r) => r.workspaceName))).toEqual(new Set(["Payments API", "Dashboard"]));
  });

  it("shows a hand-off waiting for review capacity as waiting on review (gustwork#214)", () => {
    const w = build({
      sessions: [session("a")],
      runs: [run({ id: "held", sessionId: "a", status: "queued", blueprint: "implement-plan", startedAt: null, finishedAt: null, heldForReviewAt: at(5) })],
    });
    expect(w.inFlight).toHaveLength(1);
    expect(w.inFlight[0]).toMatchObject({ state: "waiting", waitingOn: "Review" });
    expect(w.inFlight[0]!.runs[0]).toMatchObject({ id: "held", state: "waiting", waitingOn: "Review" });
    expect(w.needsYou).toEqual([]);
  });

  it("puts what waits on me first, oldest first, with the action inline", () => {
    const w = build({
      sessions: [session("a"), session("b"), session("c")],
      runs: [
        run({ id: "asked", sessionId: "a", status: "needs_human", blueprint: "implement-plan", finishedAt: at(30) }),
        run({ id: "broke", sessionId: "b", status: "failed", error: "\nCI still failing after 2 rounds\nmore", finishedAt: at(90) }),
      ],
      questions: [{ id: "q1", sessionId: "a", runId: "asked", content: "Keep the endpoint?\n\nDetails", createdAt: at(30) }],
      plans: [{ planId: "p1", sessionId: "c", title: "Payout plan", version: 2, openComments: 3, oldestAt: at(200) }],
    });
    expect(w.needsYou.map((i) => [i.reasonText, i.action.label])).toEqual([
      ["Plan has 3 comments", "Review comments"],
      ["Research failed", "See what failed"],
      ["Agent asked a question", "Answer"],
    ]);
    expect(w.needsYou[1]!.detail).toBe("CI still failing after 2 rounds");
    expect(w.needsYou[2]!.action.href).toBe("/w/ws1/s/a#question-q1");
    expect(w.figures.needsYou).toBe(3);
    // The question's run is one row, not a question and a "handed back".
    expect(w.needsYou.filter((i) => i.sessionId === "a")).toHaveLength(1);
    expect(w.inFlight.find((r) => r.key === "s:a")).toMatchObject({ state: "needs_you", waitingOn: "You" });
  });

  it("drops a question once a newer run in the session replaces its run", () => {
    const w = build({
      sessions: [session("a")],
      runs: [
        run({ id: "old", sessionId: "a", status: "needs_human", blueprint: "implement-plan", createdAt: at(65 * 60), finishedAt: at(65 * 60 - 5) }),
        run({ id: "new", sessionId: "a", status: "running", createdAt: at(10), finishedAt: null }),
      ],
      questions: [{ id: "q1", sessionId: "a", runId: "old", content: "Keep the endpoint?", createdAt: at(65 * 60 - 5) }],
    });
    expect(w.needsYou).toEqual([]);
    expect(w.figures.needsYou).toBe(0);
    expect(w.inFlight.find((r) => r.key === "s:a")).toMatchObject({ state: "running", waitingOn: "Agent" });
  });

  it("forgets an unanswered question after a week", () => {
    const w = build({
      sessions: [session("a")],
      runs: [run({ id: "asked", sessionId: "a", status: "needs_human", createdAt: at(8 * 1440), finishedAt: at(8 * 1440 - 5) })],
      questions: [{ id: "q1", sessionId: "a", runId: "asked", content: "Still there?", createdAt: at(8 * 1440 - 5) }],
    });
    expect(w.needsYou).toEqual([]);
  });

  it("stops waiting on me once a newer run continues the work", () => {
    const w = build({
      sessions: [session("a")],
      runs: [
        run({ sessionId: "a", status: "failed", createdAt: at(100), finishedAt: at(95) }),
        run({ sessionId: "a", status: "running", createdAt: at(10), finishedAt: null }),
        run({ status: "needs_human", blueprint: "implement-plan", branch: "gustwork/x", createdAt: at(300), finishedAt: at(290) }),
        run({ status: "running", blueprint: "implement-plan", branch: "gustwork/x", createdAt: at(20), finishedAt: null }),
      ],
    });
    expect(w.needsYou).toEqual([]);
    expect(w.inFlight.find((r) => r.key === "s:a")).toMatchObject({ state: "running", waitingOn: "Agent" });
  });

  it("forgets failures older than a week", () => {
    const w = build({ runs: [run({ status: "failed", createdAt: at(60 * 24 * 9), finishedAt: at(60 * 24 * 8) })] });
    expect(w.needsYou).toEqual([]);
    expect(w.inFlight).toEqual([]);
  });

  it("shows stack progress and counts PRs this week and today", () => {
    const stack = run({ id: "stack", sessionId: "a", blueprint: "implement-stack", status: "running", finishedAt: null, createdAt: at(60 * 20) });
    const w = build({
      sessions: [session("a")],
      runs: [stack],
      prEvents: [
        { runId: "stack", kind: "stack", total: 5, at: at(60 * 20) },
        { runId: "stack", kind: "opened", at: at(60 * 19) },
        { runId: "stack", kind: "opened", at: at(60) },
        { runId: "stack", kind: "opened", at: at(30) },
      ],
    });
    expect(w.inFlight[0]!.progress).toEqual({ opened: 3, total: 5 });
    expect(w.inFlight[0]!.runs[0]!.progress).toEqual({ opened: 3, total: 5 });
    expect(w.figures.prsThisWeek).toBe(3);
    expect(w.today.prsOpened).toBe(2);
  });

  it("counts a PR a continued run reused once, and still shows it in the stack's progress", () => {
    // Run 1 opened the PR and paused on a question; the answer started run 2, which found it again.
    const first = run({ id: "first", sessionId: "a", blueprint: "implement-plan", status: "needs_human", createdAt: at(120), finishedAt: at(90) });
    const continued = run({ id: "continued", sessionId: "a", blueprint: "implement-plan", status: "running", finishedAt: null, createdAt: at(60) });
    // A continued stack reuses the two PRs the last run opened and opens the third.
    const stack = run({ id: "stack2", sessionId: "b", blueprint: "implement-stack", status: "running", finishedAt: null, createdAt: at(50) });
    const w = build({
      sessions: [session("a"), session("b")],
      runs: [first, continued, stack],
      prEvents: [
        { runId: "first", kind: "opened", at: at(100) },
        { runId: "continued", kind: "opened", reused: true, at: at(55) },
        { runId: "stack2", kind: "stack", total: 3, at: at(50) },
        { runId: "stack2", kind: "opened", reused: true, at: at(45) },
        { runId: "stack2", kind: "opened", reused: true, at: at(40) },
        { runId: "stack2", kind: "opened", at: at(35) },
      ],
    });
    expect(w.figures.prsThisWeek).toBe(2);
    expect(w.today.prsOpened).toBe(2);
    expect(w.inFlight.find((r) => r.key === "s:b")!.progress).toEqual({ opened: 3, total: 3 });
  });

  it("marks implementations with a PR as waiting on review, and research finished today as done today", () => {
    const w = build({
      sessions: [session("a"), session("b"), session("old", { createdAt: at(60 * 21) })],
      runs: [
        run({ sessionId: "a", blueprint: "implement-plan", prUrl: "https://x/pull/1", finishedAt: at(60 * 30), createdAt: at(60 * 31) }),
        run({ sessionId: "b", finishedAt: at(10) }),
        run({ sessionId: "old", finishedAt: at(60 * 20), createdAt: at(60 * 20) }),
        run({ status: "failed", finishedAt: at(5), blueprint: "review-pr", branch: "refs/pull/9/head" }),
      ],
    });
    const byKey = Object.fromEntries(w.inFlight.map((r) => [r.key, r]));
    expect(byKey["s:a"]).toMatchObject({ state: "in_review", waitingOn: "Review", doneToday: false });
    expect(byKey["s:b"]).toMatchObject({ state: "done", doneToday: true });
    expect(byKey["s:old"]).toBeUndefined();
    expect(w.figures.waitingOnReview).toBe(1);
    expect(w.today.runsFailed).toBe(1);
  });

  it("indents only the runs worth seeing under a session", () => {
    const w = build({
      sessions: [session("a")],
      runs: [
        run({ id: "old", sessionId: "a", createdAt: at(60 * 40), finishedAt: at(60 * 39) }),
        run({ id: "now", sessionId: "a", status: "running", finishedAt: null, createdAt: at(5) }),
      ],
    });
    expect(w.inFlight[0]!.runs.map((r) => r.id)).toEqual(["now"]);
  });

  it("reports changed rows between two polls, ignoring time passing", () => {
    const input = { sessions: [session("a")], runs: [run({ id: "r", sessionId: "a", status: "running" as const, finishedAt: null })] };
    const before = signature(build(input));
    const later = buildMyWork({ userId: ME, now: new Date(NOW.getTime() + 60_000), dayStart: DAY, questions: [], plans: [], prEvents: [], ...input });
    expect(countChanges(before, signature(later))).toBe(0);
    const after = signature(build({ ...input, runs: [{ ...input.runs[0]!, status: "succeeded", finishedAt: at(0) }], plans: [{ planId: "p", sessionId: "a", title: "P", version: 1, openComments: 1, oldestAt: at(1) }] }));
    expect(countChanges(before, after)).toBe(2);
  });
});

describe("My work: deploys (docs/deploys.md)", () => {
  it("lists a rolled-back change as needing you, linked to the run to investigate it", () => {
    const w = build({
      sessions: [session("a")],
      deploys: [
        { runId: "r9", workspaceName: "Payments API", sessionId: "a", sessionHref: "/w/ws1/s/a", sessionTitle: "Session a", blueprint: "implement-plan", status: "rolled_back", environment: "production", at: at(5) },
      ],
    });
    expect(w.needsYou).toEqual([
      expect.objectContaining({ reason: "deploy", title: "Session a", reasonText: "Rolled back in production", action: { label: "Investigate", href: "/runs/r9" }, sessionId: "a" }),
    ]);
    expect(w.figures.needsYou).toBe(1);
  });

  it("names a failed deploy outside a session after its run", () => {
    const w = build({
      deploys: [{ runId: "r8", workspaceName: "Payments API", sessionId: null, sessionHref: null, sessionTitle: null, blueprint: "implement-plan", status: "failure", environment: "staging", at: at(5) }],
    });
    expect(w.needsYou[0]).toMatchObject({ reasonText: "Deploy failed in staging", href: "/runs/r8" });
  });
});

describe("startOfDay", () => {
  it("uses the viewer's calendar day", () => {
    // 23:30 in New York on Nov 30 is already Dec 1 in UTC.
    const now = new Date("2026-12-01T04:30:00Z");
    expect(startOfDay(now, "America/New_York").toISOString()).toBe("2026-11-30T05:00:00.000Z");
    expect(startOfDay(now, "Europe/Amsterdam").toISOString()).toBe("2026-11-30T23:00:00.000Z");
    expect(startOfDay(now, "UTC").toISOString()).toBe("2026-12-01T00:00:00.000Z");
  });

  it("handles daylight-saving days and bad zone names", () => {
    // Clocks went forward in Amsterdam at 02:00 on Mar 29 2026; midnight was still UTC+1.
    expect(startOfDay(new Date("2026-03-29T12:00:00Z"), "Europe/Amsterdam").toISOString()).toBe("2026-03-28T23:00:00.000Z");
    expect(startOfDay(new Date("2026-12-01T12:00:00Z"), "Not/AZone").toISOString()).toBe("2026-12-01T00:00:00.000Z");
  });
});
