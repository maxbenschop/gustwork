import type { IssueRef, IssueTracker, RunEvent } from "@gustwork/core";
import { runs, sessions, trackerProjects, workspaces } from "@gustwork/db";
import { afterAll, beforeEach, describe, expect, it } from "vitest";
import { issues, movesIssue, type IssuesDeps } from "../src/issues";
import { goesAway, testDb } from "./db";

/* The issue a session started from: moving it and reporting on it, against a real Postgres (PGlite by default, see ./db.ts). */

const db = await testDb();
afterAll(async () => {
  await (db.$client as { end?: () => Promise<void>; close?: () => Promise<void> }).end?.();
});

let workspaceId: string;
beforeEach(async () => {
  await db.reset();
  workspaceId = (await db.insert(workspaces).values({ name: "Gustwork", repo: "acme/gustwork" }).returning())[0]!.id;
});

const ticket: IssueRef = { tracker: "linear", key: "ENG-12", id: "lin-1", project: "eng", url: "https://linear.app/acme/issue/ENG-12" };
const repoIssue: IssueRef = { tracker: "gitlab", repo: "acme/gustwork", number: 4, url: "https://gitlab.com/acme/gustwork/-/issues/4" };

/** A tracker that records what it was asked to do. */
function fakeTracker(fail?: string) {
  const did: string[] = [];
  const tracker: Required<IssueTracker> = {
    comment: async (_i, body) => {
      if (fail) throw new Error(fail);
      did.push(`comment: ${body}`);
    },
    link: async (_i, url, title) => void did.push(`link: ${url} ${title}`),
    setStatus: async (i, state) => void did.push(`status: ${"key" in i ? i.key : ""} ${state}`),
  };
  return { tracker, did };
}

function make(opts: { db?: typeof db; tickets?: IssueTracker | null; forge?: IssueTracker; connected?: boolean; base?: string } = {}) {
  const hosts = {
    kinds: () => ["github", "gitlab"],
    connected: () => opts.connected ?? true,
    forgeFor: () => opts.forge ?? fakeTracker().tracker,
  } as unknown as IssuesDeps["hosts"];
  return issues({
    db: opts.db ?? db,
    hosts,
    notifications: { configuredBaseUrl: async () => opts.base },
    ticketTracker: () => (opts.tickets === undefined ? null : opts.tickets),
  });
}

async function sessionRun(issue: IssueRef | null, blueprint = "implement-plan") {
  const [s] = await db.insert(sessions).values({ workspaceId, title: "Fix it", issue }).returning();
  const [r] = await db.insert(runs).values({ workspaceId, sessionId: s!.id, blueprint, inputs: {}, model: "m", harness: "auto" }).returning();
  return r!;
}
const collect = () => {
  const events: RunEvent[] = [];
  return { events, emit: async (e: RunEvent) => void events.push(e), logs: () => events.flatMap((e) => (e.type === "log" ? [e.message] : [])) };
};

describe("movesIssue", () => {
  it("is false only for research, which answers a question about the issue", () => {
    expect(movesIssue("research")).toBe(false);
    expect(movesIssue("plan")).toBe(true);
  });
});

describe("trackerFor", () => {
  it("is null for an issue on a code host this install doesn't reach", () => {
    expect(make({ connected: false }).trackerFor(repoIssue)).toBeNull();
    expect(make().trackerFor({ ...repoIssue, tracker: "bitbucket" })).toBeNull();
  });

  it("is the code host's forge for a repository issue, and the ticket tracker for Linear or Jira", () => {
    const forge = fakeTracker().tracker;
    const linear = fakeTracker().tracker;
    expect(make({ forge }).trackerFor(repoIssue)).toBe(forge);
    expect(make({ tickets: linear }).trackerFor(ticket)).toBe(linear);
    expect(make({ tickets: null }).trackerFor(ticket)).toBeNull();
  });
});

describe("sessionIssue", () => {
  it("is the session's issue for runs that work on it, and undefined for research", async () => {
    expect(await make().sessionIssue(await sessionRun(ticket))).toEqual(ticket);
    expect(await make().sessionIssue(await sessionRun(ticket, "research"))).toBeUndefined();
  });
});

describe("move", () => {
  it("moves the issue to the state its project maps the status to", async () => {
    await db.insert(trackerProjects).values({ tracker: "linear", project: "ENG", workspaceId, statuses: { in_progress: " Doing ", in_review: "In Review" } });
    const { tracker, did } = fakeTracker();
    const { emit, logs } = collect();
    await make({ tickets: tracker }).move(await sessionRun(ticket), "in_progress", emit);
    expect(did).toEqual(["status: ENG-12 Doing"]);
    expect(logs()).toEqual(["Moved ENG-12 to Doing"]);
  });

  it("leaves the issue alone for an unmapped status, a repository issue and research", async () => {
    await db.insert(trackerProjects).values({ tracker: "linear", project: "ENG", workspaceId, statuses: { in_review: "In Review" } });
    const { tracker, did } = fakeTracker();
    const { emit, events } = collect();
    const m = make({ tickets: tracker, forge: tracker });
    await m.move(await sessionRun(ticket), "done", emit);
    await m.move(await sessionRun(repoIssue), "in_review", emit);
    await m.move(await sessionRun(ticket, "research"), "in_review", emit);
    expect(did).toEqual([]);
    expect(events).toEqual([]);
  });

  it("never fails the run, not even when it can't read which issue it is about (gustwork#377)", async () => {
    const run = await sessionRun(ticket);
    const { emit, logs } = collect();
    await make({ db: goesAway(db, { away: true }) }).move(run, "in_progress", emit);
    expect(logs()).toEqual([expect.stringContaining("Could not move the issue: connect ECONNREFUSED")]);
  });
});

describe("report", () => {
  it("links the PRs, comments with links to the session, and moves the issue to in review", async () => {
    await db.insert(trackerProjects).values({ tracker: "linear", project: "ENG", workspaceId, statuses: { in_review: "In Review" } });
    const { tracker, did } = fakeTracker();
    const { emit, logs } = collect();
    const r = await sessionRun(ticket);
    await make({ tickets: tracker, base: "https://gustwork.acme.com" }).report(r, { status: "succeeded", question: false, prs: [{ number: 7, url: "https://github.com/acme/gustwork/pull/7" }] }, emit);
    expect(did[0]).toBe("link: https://github.com/acme/gustwork/pull/7 Pull request #7");
    expect(did[1]).toMatch(/^comment: .*https:\/\/github\.com\/acme\/gustwork\/pull\/7/s);
    expect(did[2]).toBe("status: ENG-12 In Review");
    expect(logs()).toEqual([`Posted the result on ${ticket.url}`, "Moved ENG-12 to In Review"]);
  });

  it("says so in the run's log when the tracker isn't connected", async () => {
    const { emit, logs } = collect();
    await make({ tickets: null }).report(await sessionRun(ticket), { status: "succeeded", question: false, prs: [] }, emit);
    expect(logs()).toEqual([`Could not report to ${ticket.url}: Linear isn't connected`]);
  });

  it("never fails the run when the comment does", async () => {
    const { tracker } = fakeTracker("403 Forbidden");
    const { emit, logs } = collect();
    await make({ forge: tracker }).report(await sessionRun(repoIssue), { status: "failed", question: false, prs: [] }, emit);
    expect(logs()).toEqual(["Could not comment on the issue: 403 Forbidden"]);
  });

  it("does nothing for a session without an issue", async () => {
    const { emit, events } = collect();
    await make().report(await sessionRun(null), { status: "succeeded", question: false, prs: [] }, emit);
    expect(events).toEqual([]);
  });
});
