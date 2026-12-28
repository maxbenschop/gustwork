import { parseBlueprint, type IssueRef, type IssueTracker } from "@gustwork/core";
import { messages, notifications as inbox, organizations, runEvents, runs, sessions, slackThreads, users, workspaces, type Db } from "@gustwork/db";
import type { SlackClient } from "@gustwork/slack";
import { eq, sql } from "drizzle-orm";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { durableRuns, STALE_MS } from "../src/durable";
import { issues, type IssuesDeps } from "../src/issues";
import { notifications } from "../src/notifications";
import { failedByReaper, recordEnd, type RunEnd } from "../src/run-end";
import { goesAway, testDb } from "./db";

/* Who hears how a run ended, wherever it ends, against a real Postgres (PGlite by default, see ./db.ts). */

const db = await testDb();
afterAll(async () => {
  await (db.$client as { end?: () => Promise<void>; close?: () => Promise<void> }).end?.();
});

let organizationId: string;
let workspaceId: string;
let sessionId: string;
let ana: string;
const ticket: IssueRef = { tracker: "linear", key: "ENG-12", id: "lin-1", project: "eng", url: "https://linear.app/acme/issue/ENG-12" };

beforeAll(async () => {
  organizationId = (await db.select({ id: organizations.id }).from(organizations).limit(1))[0]!.id;
  await db.execute(sql`select set_config('gustwork.organization_id', ${organizationId}, false)`);
});
beforeEach(async () => {
  await db.reset();
  await db.delete(users);
  // An admin sees a workspace that no team owns, so may be told about it.
  ana = (await db.insert(users).values({ organizationId, name: "Ana", email: "ana@acme.com", role: "admin" }).returning())[0]!.id;
  workspaceId = (await db.insert(workspaces).values({ name: "Gustwork", repo: "acme/gustwork" }).returning())[0]!.id;
  sessionId = (await db.insert(sessions).values({ workspaceId, title: "Refunds", issue: ticket }).returning())[0]!.id;
});

async function newRun(values: Partial<typeof runs.$inferInsert> = {}) {
  const [run] = await db.insert(runs).values({ workspaceId, sessionId, blueprint: "implement-plan", inputs: {}, model: "m", harness: "auto", createdBy: ana, ...values }).returning();
  return run!;
}
const statusOf = async (id: string) => (await db.select({ status: runs.status }).from(runs).where(eq(runs.id, id)))[0]!.status;
/** What the session says, and what is in Ana's inbox. */
const heard = async () => ({
  session: (await db.select({ content: messages.content }).from(messages).where(eq(messages.sessionId, sessionId))).map((m) => m.content),
  inbox: (await db.select({ event: inbox.event, latest: inbox.latest, body: inbox.body }).from(inbox).where(eq(inbox.userId, ana))).map((i) => `${i.event}: ${i.latest} / ${i.body}`),
});
const people = (on: Db = db, slack: SlackClient | null = null) => notifications({ db: on, blueprints: new Map(), slack, env: {}, log: { error: () => {} } });

/** `db` for a worker that dies the moment one of its transactions has been committed. */
function diesAfterCommit(): typeof db {
  const postgres = { away: false };
  return new Proxy(goesAway(db, postgres), {
    get(target, key) {
      const value: unknown = Reflect.get(target, key);
      if (key !== "transaction") return value;
      return async (...args: unknown[]) => {
        const result: unknown = await (value as (...a: unknown[]) => Promise<unknown>)(...args);
        postgres.away = true;
        return result;
      };
    },
  });
}

/** A run whose worker is gone, interrupted while it opened its pull request: it can't be resumed. */
const abandoned = () =>
  newRun({ status: "running", workerId: "gone", startedAt: new Date(Date.now() - 10 * STALE_MS), heartbeatAt: new Date(Date.now() - 2 * STALE_MS), blueprint: blueprint.name, checkpoint: { completed: ["provision"], vars: {}, prs: [{ number: 7, url: "https://github.com/acme/gustwork/pull/7" }] } });
const blueprint = parseBlueprint(`
name: ship
use: implement
steps:
  - { id: provision, kind: provision }
  - { id: pr, kind: open_pr, title: "Done", body: "Done" }
`);

function reaper(on: Db, slack: SlackClient | null = null) {
  const did: string[] = [];
  const tracker: IssueTracker = { comment: async (_i, body) => void did.push(body), link: async (_i, url) => void did.push(url) };
  const told = people(on, slack);
  const deps = { db: on, notifications: told, issues: issues({ db: on, hosts: {} as IssuesDeps["hosts"], notifications: { configuredBaseUrl: async () => undefined }, ticketTracker: () => tracker }) };
  const w = durableRuns({ db: on, workerId: "reaper", blueprints: new Map([[blueprint.name, blueprint]]), sandboxes: { list: async () => [], remove: async () => {} }, log: () => {}, enqueue: async () => {}, onFailed: failedByReaper(deps) });
  return { reap: () => w.reap(), did };
}

describe("what people hear when a run ends", () => {
  const nobody = { session: [], inbox: [] };
  it.each<[string, string, RunEnd, { session: string[]; inbox: string[] }]>([
    ["an answer, which they watch arrive", "research", { status: "succeeded" }, nobody],
    ["work that ran on its own", "review-pr", { status: "succeeded" }, { session: [], inbox: ["run_succeeded: Run finished / "] }],
    ["a pull request", "implement-plan", { status: "succeeded", prUrl: "https://x/7" }, { session: [], inbox: ["run_succeeded: Run finished and opened a pull request / https://x/7"] }],
    ["a question, which was announced when it came", "plan", { status: "needs_human", question: true, error: "The agent has a question" }, nobody],
    ["a run that got stuck", "implement-plan", { status: "needs_human", error: "CI still fails" }, { session: ["Run needs your help: CI still fails"], inbox: ["run_blocked: Run needs your help / CI still fails"] }],
    ["a run that failed", "research", { status: "failed", error: "No model key" }, { session: ["Run failed: No model key"], inbox: ["run_blocked: Run failed / No model key"] }],
  ])("%s", async (_what, blueprintName, end, expected) => {
    const run = await newRun({ blueprint: blueprintName });
    await db.transaction((tx) => recordEnd(tx, people(), run, end));
    expect(await heard()).toEqual(expected);
  });

  /* gustwork#456: the end was written first and people were told after, so nobody heard of it when the worker died in between. */
  it("also when the worker that ran it dies right after it wrote the end", async () => {
    const run = await newRun();
    const on = diesAfterCommit();
    const w = durableRuns({ db: on, workerId: "a", blueprints: new Map(), sandboxes: { list: async () => [], remove: async () => {} }, enqueue: async () => {} });
    const claimed = (await w.claim(run.id))!;
    const end = { status: "failed", error: "The tests fail" } as const;
    expect(await claimed.finish(end, async (tx) => void (await recordEnd(tx, people(on), run, end)))).toBe(true);
    expect(() => on.select()).toThrow("ECONNREFUSED");
    expect(await statusOf(run.id)).toBe("failed");
    expect(await heard()).toEqual({ session: ["Run failed: The tests fail"], inbox: ["run_blocked: Run failed / The tests fail"] });
  });

  it("also when the reaper that gives it up dies right after", async () => {
    const run = await abandoned();
    await expect(reaper(diesAfterCommit()).reap()).rejects.toThrow("ECONNREFUSED");
    expect(await statusOf(run.id)).toBe("failed");
    const { session, inbox: items } = await heard();
    expect(session).toEqual([expect.stringMatching(/^Run failed: .*during step "pr"/)]);
    expect(items).toEqual([expect.stringMatching(/^run_blocked: Run failed \/ .*during step "pr"/)]);
    expect(await db.select().from(runEvents).where(eq(runEvents.runId, run.id))).toHaveLength(1);
  });

  it("on the issue and in the Slack thread it came from, when the reaper gives it up", async () => {
    await db.insert(slackThreads).values({ channelId: "C1", threadTs: "1", statusTs: "2", sessionId, startedBySlackId: "U1", organizationId } as typeof slackThreads.$inferInsert);
    await abandoned();
    const slack: string[] = [];
    const { reap, did } = reaper(db, { update: async (m: { text: string }) => void slack.push(m.text) } as unknown as SlackClient);
    await reap();
    expect(slack).toEqual(["Failed: Refunds"]);
    expect(did).toEqual(["https://github.com/acme/gustwork/pull/7", "Gustwork's ship run failed. Details in Gustwork."]);
  });
});
