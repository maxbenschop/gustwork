import { parseBlueprint } from "@gustwork/core";
import { claimQuestion, dispatchQueued, dropQueuedMessages, environments, lockTurns, messages, organizations, queueAnswer, runs, sessions, startNextTurn, roles, teamMembers, teams, users, workspaceGuests, workspaces, type QueuedRequest } from "@gustwork/db";
import { and, asc, eq, inArray, sql } from "drizzle-orm";
import { afterAll, beforeEach, describe, expect, it } from "vitest";
import { durableRuns, STALE_MS } from "../src/durable";
import { testDb, truncateOrganizations } from "./db";

/*
 * "One agent turn at a time" against a real Postgres (PGlite by default, see ./db.ts): the
 * database half of the message queue (dispatchQueued, startNextTurn), the first answer to an
 * agent's question winning, and the reaper handing the turn on when it fails a run.
 *
 * PGlite runs one transaction at a time, so the "at once" tests prove the checks there (the busy
 * check, the conditional claim). Set WORKER_TEST_DATABASE_URL to a throwaway database to run them
 * on a real server, where the transactions overlap and the per-session lock is what holds.
 */

const db = await testDb();
afterAll(async () => {
  await (db.$client as { end?: () => Promise<void>; close?: () => Promise<void> }).end?.();
});

let workspaceId: string;
let sessionId: string;
let ana: string;
let ben: string;
let teamId: string;
let orgId: string;
beforeEach(async () => {
  await db.reset();
  await truncateOrganizations(db);
  const [org] = await db.insert(organizations).values({ name: "Acme" }).returning();
  orgId = org!.id;
  const people = await db
    .insert(users)
    .values([
      { organizationId: org!.id, name: "Ana", email: "ana@acme.com" },
      { organizationId: org!.id, name: "Ben", email: "ben@acme.com" },
    ])
    .returning();
  [ana, ben] = [people[0]!.id, people[1]!.id];
  // Members see a workspace through its team: both are in Checkout, which owns it.
  const [team] = await db.insert(teams).values({ organizationId: org!.id, name: "Checkout" }).returning();
  teamId = team!.id;
  await db.insert(teamMembers).values([
    { organizationId: org!.id, teamId, userId: ana },
    { organizationId: org!.id, teamId, userId: ben },
  ]);
  const [ws] = await db.insert(workspaces).values({ name: "Gustwork", repo: "acme/gustwork", teamId }).returning();
  workspaceId = ws!.id;
  const [s] = await db.insert(sessions).values({ workspaceId, title: "Turns", createdBy: ana }).returning();
  sessionId = s!.id;
});

const request: QueuedRequest = { mode: "research", providerId: null, model: "m" };

/** PGlite's clock ticks in milliseconds; messages sent one after another here get distinct times, as real ones have. */
let sentAt = 0;

/** A message waiting for the agent, as `queueMessage` in the web app saves it. */
async function queue(authorId: string, content: string, over: Partial<QueuedRequest> = {}) {
  sentAt = Math.max(sentAt + 1, Date.now());
  const [m] = await db
    .insert(messages)
    .values({ sessionId, role: "user", content, authorId, status: "queued", meta: { queued: { ...request, ...over } }, createdAt: new Date(sentAt) })
    .returning();
  return m!;
}
const run = async (id: string) => (await db.select().from(runs).where(eq(runs.id, id)))[0]!;
const allRuns = () => db.select().from(runs).where(eq(runs.sessionId, sessionId)).orderBy(asc(runs.createdAt));
const message = async (id: string) => (await db.select().from(messages).where(eq(messages.id, id)))[0]!;
const waiting = () => db.select().from(messages).where(and(eq(messages.sessionId, sessionId), eq(messages.status, "queued")));
const events = async () => (await db.select().from(messages).where(and(eq(messages.sessionId, sessionId), eq(messages.kind, "event")))).map((m) => m.content);
const finish = (id: string, status: "succeeded" | "failed" | "cancelled" = "succeeded") => db.update(runs).set({ status, finishedAt: new Date() }).where(eq(runs.id, id));

/** A question the agent asked in a finished run. */
async function question(blueprint: "research" | "plan" | "implement-plan", inputs: Record<string, unknown> = { question: "How do retries work?" }) {
  const [asker] = await db.insert(runs).values({ workspaceId, sessionId, blueprint, status: "needs_human", inputs, model: "m", harness: "auto", createdBy: ana }).returning();
  const [q] = await db.insert(messages).values({ sessionId, role: "assistant", kind: "question", content: "Which queue?", runId: asker!.id }).returning();
  return { asker: asker!, q: q! };
}

describe("dispatchQueued", () => {
  it("starts one run for a waiting message and makes it part of the conversation", async () => {
    const m = await queue(ana, "How do retries work?");
    const runId = (await dispatchQueued(db, sessionId))!;
    expect(await run(runId)).toMatchObject({ blueprint: "research", status: "queued", createdBy: ana, model: "m", harness: "auto", inputs: { question: "How do retries work?" } });
    expect(await message(m.id)).toMatchObject({ status: "sent", meta: {} });
  });

  it("leaves out what a run in another repository of the change said (gustwork#213)", async () => {
    // Everyone who can open this session reads the agent's answers; the other repository may belong to a team they aren't in.
    const [ledger] = await db.insert(workspaces).values({ name: "Ledger", repo: "acme/ledger" }).returning();
    const leg = { sessionId, blueprint: "implement-stack", status: "needs_human", inputs: {}, model: "m", harness: "auto", createdBy: ana } as const;
    const [here] = await db.insert(runs).values({ ...leg, workspaceId }).returning();
    const [there] = await db.insert(runs).values({ ...leg, workspaceId: ledger!.id }).returning();
    await db.insert(messages).values([
      { sessionId, role: "assistant", content: "Opened 2 pull requests.", runId: here!.id },
      { sessionId, role: "assistant", kind: "question", content: "Keep the audit_secret column?", runId: there!.id },
    ]);
    await queue(ana, "What is left to do?");
    const history = String((await run((await dispatchQueued(db, sessionId))!)).inputs.history);
    expect(history).toContain("Opened 2 pull requests.");
    expect(history).not.toContain("audit_secret");
  });

  it("starts nothing when nothing waits", async () => {
    expect(await dispatchQueued(db, sessionId)).toBeNull();
    expect(await allRuns()).toHaveLength(0);
  });

  it.each(["queued", "running"] as const)("holds messages back while a turn is %s, and sends them together when it ends", async (status) => {
    await queue(ana, "first");
    const first = (await dispatchQueued(db, sessionId))!;
    await db.update(runs).set({ status }).where(eq(runs.id, first));
    await queue(ana, "Use the jobs table");
    await queue(ben, "Write it as a plan", { mode: "plan" });

    expect(await dispatchQueued(db, sessionId)).toBeNull();
    expect(await waiting()).toHaveLength(2);
    expect(await allRuns()).toHaveLength(1);

    await finish(first);
    const next = await run((await dispatchQueued(db, sessionId))!);
    expect(next).toMatchObject({ blueprint: "plan", createdBy: ana });
    expect(String(next.inputs.question)).toContain("2 messages were sent while you were working");
    expect(String(next.inputs.question)).toMatch(/Ana \(\d\d:\d\d UTC\):\nUse the jobs table[\s\S]*Ben \(\d\d:\d\d UTC\):\nWrite it as a plan/);
    expect(await waiting()).toHaveLength(0);
  });

  it("does not wait for an implementation run: it works in the background", async () => {
    await db.insert(runs).values({ workspaceId, sessionId, blueprint: "implement-stack", status: "running", model: "m", harness: "auto" });
    await queue(ana, "How is it going?");
    expect(await dispatchQueued(db, sessionId)).not.toBeNull();
  });

  it("starts one turn when two processes dispatch at once", async () => {
    await queue(ana, "one");
    await queue(ben, "two");
    const started = await Promise.all([dispatchQueued(db, sessionId), dispatchQueued(db, sessionId), dispatchQueued(db, sessionId)]);
    expect(started.filter(Boolean)).toHaveLength(1);
    expect(await allRuns()).toHaveLength(1);
  });

  it("waits for another process that is starting a turn in the same session, and then sees its run", async () => {
    await queue(ana, "one");
    let dispatched: string | null | undefined;
    let pending: Promise<unknown> = Promise.resolve();
    await db.transaction(async (tx) => {
      await lockTurns(tx, sessionId);
      pending = dispatchQueued(db, sessionId).then((id) => void (dispatched = id));
      await new Promise((r) => setTimeout(r, 200));
      // Still waiting for the lock: without it, it would have started a second turn by now.
      expect(dispatched).toBeUndefined();
      await tx.insert(runs).values({ workspaceId, sessionId, blueprint: "research", status: "queued", model: "m", harness: "auto" });
    });
    await pending;
    expect(dispatched).toBeNull();
    expect(await allRuns()).toHaveLength(1);
  });

  it("gives the agent the conversation with each author named, without timeline notes or waiting messages", async () => {
    await db.insert(messages).values([
      { sessionId, role: "user", content: "Earlier question", authorId: ben, createdAt: new Date(Date.now() - 3000) },
      { sessionId, role: "assistant", content: "Earlier answer", createdAt: new Date(Date.now() - 2000) },
      { sessionId, role: "user", kind: "event", content: "Review of Version 1 requested from Ben.", authorId: ana, createdAt: new Date(Date.now() - 1000) },
    ]);
    await queue(ana, "And now?");
    const started = await run((await dispatchQueued(db, sessionId))!);
    expect(started.inputs.history).toBe("User (Ben): Earlier question\n\nAssistant: Earlier answer");
  });

  it("runs a plan revision as a turn of its own, with its plan and threads", async () => {
    await queue(ana, "Revise the plan with 1 open thread.", { mode: "plan", prompt: "Revise the plan below…", planId: "plan-1", threadIds: ["t1"] });
    await queue(ben, "Unrelated");
    const revision = await run((await dispatchQueued(db, sessionId))!);
    expect(revision).toMatchObject({ blueprint: "plan", inputs: { question: "Revise the plan below…", planId: "plan-1", threadIds: ["t1"] } });
    expect(await waiting()).toHaveLength(1);
  });
});

describe("startNextTurn", () => {
  it("enqueues the run it starts", async () => {
    await queue(ana, "hello");
    const enqueued: string[] = [];
    const runId = await startNextTurn(db, sessionId, async (id) => void enqueued.push(id));
    expect(enqueued).toEqual([runId]);
  });

  it("fails a run it could not enqueue, so the run never holds the turn", async () => {
    await queue(ana, "first");
    await expect(
      startNextTurn(db, sessionId, async () => {
        throw new Error("queue is down");
      }),
    ).rejects.toThrow("queue is down");
    const [stuck] = await allRuns();
    expect(stuck).toMatchObject({ status: "failed", error: "Could not queue the run: queue is down", finishedAt: expect.any(Date) });
    const said = await db.select().from(messages).where(and(eq(messages.sessionId, sessionId), eq(messages.role, "assistant")));
    expect(said.map((m) => m.content)).toEqual(["Run failed: Could not queue the run: queue is down"]);

    // The next message goes straight out: nothing is left holding the turn.
    await queue(ben, "second");
    const enqueued: string[] = [];
    expect(await startNextTurn(db, sessionId, async (id) => void enqueued.push(id))).not.toBeNull();
    expect(enqueued).toHaveLength(1);
  });
});

describe("the reaper", () => {
  const blueprint = parseBlueprint(`
name: research
use: research
steps:
  - { id: provision, kind: provision }
  - { id: answer, kind: agent, prompt: "Answer" }
`);

  it("starts the turn that waited behind a run it fails", async () => {
    await queue(ana, "first");
    const first = (await dispatchQueued(db, sessionId))!;
    // The worker that ran it died long ago, before workers recorded who they were: it can't be resumed.
    await db.update(runs).set({ status: "running", startedAt: new Date(Date.now() - 10 * STALE_MS), heartbeatAt: null, workerId: null }).where(eq(runs.id, first));
    const behind = await queue(ben, "Is anyone there?");
    expect(await dispatchQueued(db, sessionId)).toBeNull();

    const enqueued: string[] = [];
    const reaper = durableRuns({
      db,
      workerId: "reaper",
      blueprints: new Map([[blueprint.name, blueprint]]),
      sandboxes: { list: async () => [], remove: async () => {} },
      log: () => {},
      enqueue: async (id) => void enqueued.push(id),
    });
    await reaper.reap();

    expect((await run(first)).status).toBe("failed");
    expect(await message(behind.id)).toMatchObject({ status: "sent" });
    const [, next] = await allRuns();
    expect(next).toMatchObject({ status: "queued", createdBy: ben, inputs: { question: "Is anyone there?" } });
    expect(enqueued).toEqual([next!.id]);
  });

  /* gustwork#376: a worker writes how a run ended, and dies before it starts the turn that waited behind it. */
  describe("finds messages nobody is going to send", () => {
    const reapers = (n: number) => {
      const enqueued: string[] = [];
      const all = Array.from({ length: n }, (_, i) =>
        durableRuns({ db, workerId: `reaper-${i}`, blueprints: new Map(), sandboxes: { list: async () => [], remove: async () => {} }, log: () => {}, enqueue: async (id) => void enqueued.push(id) }),
      );
      return { enqueued, reap: () => Promise.all(all.map((r) => r.reap())) };
    };
    const sent = (id: string, secondsAgo: number) => db.update(messages).set({ createdAt: new Date(Date.now() - secondsAgo * 1000) }).where(eq(messages.id, id));

    it("and starts their turn, once", async () => {
      await queue(ana, "first");
      const first = (await dispatchQueued(db, sessionId))!;
      const behind = await queue(ben, "Is anyone there?");
      await sent(behind.id, 60);
      const { enqueued, reap } = reapers(2);
      // Not while the turn before it still works.
      await reap();
      expect(enqueued).toEqual([]);

      await finish(first);
      await reap();
      expect(await message(behind.id)).toMatchObject({ status: "sent" });
      const [, next] = await allRuns();
      expect(next).toMatchObject({ status: "queued", createdBy: ben, inputs: { question: "Is anyone there?" } });
      expect(enqueued).toEqual([next!.id]);
      await reap();
      expect(await allRuns()).toHaveLength(2);
    });

    it("but leaves one sent just now to whoever sent it, and one from long ago alone", async () => {
      const m = await queue(ana, "How do retries work?");
      const { enqueued, reap } = reapers(1);
      await reap();
      await sent(m.id, 8 * 86_400);
      await reap();
      expect(await waiting()).toHaveLength(1);
      expect(enqueued).toEqual([]);
    });
  });
});

describe("someone removed from the organization", () => {
  const remove = (who: string, cancel: boolean) =>
    db.transaction(async (tx) => {
      await tx.update(users).set({ status: "removed", removedAt: new Date() }).where(eq(users.id, who));
      const dropped = await dropQueuedMessages(tx, who);
      if (cancel) await tx.update(runs).set({ status: "cancelled", finishedAt: new Date() }).where(and(eq(runs.createdBy, who), inArray(runs.status, ["queued", "running"])));
      return dropped;
    });

  it("starts nothing in their name when their runs are cancelled: only what others queued goes out", async () => {
    await queue(ana, "first");
    const current = (await dispatchQueued(db, sessionId))!;
    await db.update(runs).set({ status: "running" }).where(eq(runs.id, current));
    await queue(ana, "and one more thing");
    await queue(ben, "what about retries?");

    expect(await remove(ana, true)).toEqual([{ sessionId }]);
    expect((await run(current)).status).toBe("cancelled");
    const next = await run((await startNextTurn(db, sessionId, async () => {}))!);
    expect(next.createdBy).toBe(ben);
    expect(next.inputs.question).toBe("what about retries?");
    expect(await waiting()).toEqual([]);
    expect((await allRuns()).filter((r) => r.createdBy === ana).map((r) => r.status)).toEqual(["cancelled"]);
  });

  it("starts nothing in their name when their run is left to finish", async () => {
    await queue(ana, "first");
    const current = (await dispatchQueued(db, sessionId))!;
    await queue(ana, "and one more thing");
    await remove(ana, false);
    expect((await run(current)).status).toBe("queued");
    await finish(current);
    expect(await dispatchQueued(db, sessionId)).toBeNull();
    expect(await allRuns()).toHaveLength(1);
  });

  it("takes back their waiting messages in every session, and nobody else's", async () => {
    const [other] = await db.insert(sessions).values({ workspaceId, title: "Other", createdBy: ben }).returning();
    await queue(ana, "here");
    await queue(ben, "mine stays");
    await db.insert(messages).values({ sessionId: other!.id, role: "user", content: "there", authorId: ana, status: "queued", meta: { queued: request } });
    await db.insert(messages).values({ sessionId, role: "user", content: "already sent", authorId: ana });

    const dropped = await remove(ana, false);
    expect(dropped.map((d) => d.sessionId).sort()).toEqual([sessionId, other!.id].sort());
    const left = await db.select().from(messages).where(eq(messages.authorId, ana));
    expect(left.map((m) => m.content)).toEqual(["already sent"]);
    expect((await waiting()).map((m) => m.content)).toEqual(["mine stays"]);
  });

  it("reopens a question whose answer from them never went out", async () => {
    const { q } = await question("research");
    await queue(ben, "Meanwhile: what does the scheduler do?");
    const meanwhile = (await dispatchQueued(db, sessionId))!;
    expect(await queueAnswer(db, { questionId: q.id, sessionId, authorId: ana, answer: "The jobs queue", request: { ...request, prompt: "p" } })).toBe(true);

    await remove(ana, false);
    expect((await message(q.id)).meta).toEqual({});
    await finish(meanwhile);
    expect(await dispatchQueued(db, sessionId)).toBeNull();
    // Someone else can answer it now.
    expect(await queueAnswer(db, { questionId: q.id, sessionId, authorId: ben, answer: "The mail queue", request: { ...request, prompt: "p" } })).toBe(true);
  });

  it("drops a message of theirs that is still waiting, without holding up the others", async () => {
    // As if it was saved beside the removal, after their waiting messages were taken back.
    await queue(ana, "slipped in");
    await db.update(users).set({ status: "removed" }).where(eq(users.id, ana));
    expect(await dispatchQueued(db, sessionId)).toBeNull();
    expect(await waiting()).toEqual([]);
    expect(await events()).toEqual(["A message from Ana was not sent to the agent: they are no longer in the organization."]);
    await queue(ben, "what about retries?");
    const next = await run((await dispatchQueued(db, sessionId))!);
    expect(next.createdBy).toBe(ben);
    expect(next.inputs.question).toBe("what about retries?");
  });
});

describe("someone who lost access while their message waited", () => {
  it("starts no run for a message whose author left the workspace's team, and says why", async () => {
    await queue(ana, "first");
    const current = (await dispatchQueued(db, sessionId))!;
    await queue(ana, "and one more thing");
    await queue(ben, "what about retries?");
    // An admin takes Ana out of Checkout while the agent works.
    await db.delete(teamMembers).where(eq(teamMembers.userId, ana));
    await finish(current);

    const next = await run((await startNextTurn(db, sessionId, async () => {}))!);
    expect(next.createdBy).toBe(ben);
    expect(next.inputs.question).toBe("what about retries?");
    expect((await allRuns()).filter((r) => r.createdBy === ana)).toHaveLength(1);
    expect(await waiting()).toEqual([]);
    expect(await events()).toEqual(["A message from Ana was not sent to the agent: they can no longer open this workspace."]);
  });

  it("drops a message whose author was made Viewer", async () => {
    await queue(ana, "how do retries work?");
    await db.update(users).set({ role: "viewer" }).where(eq(users.id, ana));
    expect(await dispatchQueued(db, sessionId)).toBeNull();
    expect(await allRuns()).toEqual([]);
    expect(await events()).toEqual(["A message from Ana was not sent to the agent: they can no longer start sessions."]);
  });

  it("checks the permission the message needs: a plan revision needs Write and revise plans", async () => {
    const [writer] = await db.insert(roles).values({ organizationId: (await db.select().from(organizations))[0]!.id, name: "Asker", basedOn: "viewer", permissions: ["start_sessions"] }).returning();
    await db.update(users).set({ role: writer!.id }).where(eq(users.id, ana));
    await queue(ana, "Revise the plan.", { mode: "plan", prompt: "Revise it" });
    await queue(ana, "And how do retries work?");
    const next = await run((await dispatchQueued(db, sessionId))!);
    expect(next).toMatchObject({ blueprint: "research", createdBy: ana, inputs: { question: "And how do retries work?" } });
    expect(await events()).toEqual(["A message from Ana was not sent to the agent: they can no longer write and revise plans."]);
  });

  it("reopens a question whose answer can no longer go out", async () => {
    const { q } = await question("research");
    expect(await queueAnswer(db, { questionId: q.id, sessionId, authorId: ana, answer: "The jobs queue", request: { ...request, prompt: "p" } })).toBe(true);
    await db.delete(teamMembers).where(eq(teamMembers.userId, ana));
    expect(await dispatchQueued(db, sessionId)).toBeNull();
    expect((await message(q.id)).meta).toEqual({});
    expect(await queueAnswer(db, { questionId: q.id, sessionId, authorId: ben, answer: "The mail queue", request: { ...request, prompt: "p" } })).toBe(true);
  });
});

describe("answering the agent's question", () => {
  it("lets one of two answers sent at once claim the question", async () => {
    const { q } = await question("implement-plan");
    const claims = await Promise.all([ana, ben].map((who) => db.transaction((tx) => claimQuestion(tx, q.id, who))));
    expect(claims.filter(Boolean)).toHaveLength(1);
    expect((await message(q.id)).meta.answeredById).toBe(claims[0] ? ana : ben);
    // And nobody can claim it afterwards.
    expect(await db.transaction((tx) => claimQuestion(tx, q.id, ana))).toBe(false);
  });

  const answer = (who: string, text: string, questionId: string) =>
    queueAnswer(db, { questionId, sessionId, authorId: who, answer: text, request: { ...request, prompt: `How do retries work?\n\nThe agent asked: Which queue?\nAnswer: ${text}` } });

  it("sends the first of two answers and writes nothing for the second", async () => {
    const { q } = await question("research");
    const sent = await Promise.all([answer(ana, "The jobs queue", q.id), answer(ben, "The mail queue", q.id)]);
    expect(sent.filter(Boolean)).toHaveLength(1);
    const queued = await waiting();
    expect(queued).toHaveLength(1);
    expect(queued[0]).toMatchObject({ authorId: sent[0] ? ana : ben, content: sent[0] ? "The jobs queue" : "The mail queue" });
  });

  it("continues at once when the agent is free, and records the run on the question", async () => {
    const { q } = await question("research");
    expect(await answer(ben, "The jobs queue", q.id)).toBe(true);
    const next = await run((await dispatchQueued(db, sessionId))!);
    expect(next).toMatchObject({ blueprint: "research", createdBy: ben, inputs: { question: "How do retries work?\n\nThe agent asked: Which queue?\nAnswer: The jobs queue" } });
    expect((await message(q.id)).meta).toMatchObject({ answeredById: ben, answeredBy: next.id });
  });

  it("waits for a turn someone else started after the question, instead of running beside it", async () => {
    const { q } = await question("plan", { question: "Plan the retry work" });
    // The asker's run ended with the question; Ana's queued message became the next turn.
    await queue(ana, "Meanwhile: what does the scheduler do?");
    const meanwhile = (await dispatchQueued(db, sessionId))!;
    await db.update(runs).set({ status: "running" }).where(eq(runs.id, meanwhile));

    expect(await answer(ben, "The jobs queue", q.id)).toBe(true);
    expect(await dispatchQueued(db, sessionId)).toBeNull();
    const live = (await allRuns()).filter((r) => r.status === "queued" || r.status === "running");
    expect(live.map((r) => r.id)).toEqual([meanwhile]);
    // Answered already, by Ben; the run that continues with it doesn't exist yet.
    expect((await message(q.id)).meta).toEqual({ answeredById: ben });

    await finish(meanwhile);
    const next = await run((await dispatchQueued(db, sessionId))!);
    expect(String(next.inputs.question)).toContain("Answer: The jobs queue");
    expect((await message(q.id)).meta.answeredBy).toBe(next.id);
  });
});

describe("the environment of a turn (gustwork#323)", () => {
  it("a question and a plan get the team's default, else the organization's; feedback keeps its pull request's", async () => {
    const [org] = await db.insert(environments).values({ name: "locked-down", image: "img", isDefault: true }).returning();
    const [own] = await db.insert(environments).values({ name: "payments", image: "img" }).returning();
    const start = async (over: Partial<QueuedRequest>) => {
      await queue(ana, "Go", over);
      const id = (await dispatchQueued(db, sessionId))!;
      await db.update(runs).set({ status: "succeeded" }).where(eq(runs.id, id));
      return (await run(id)).environmentId;
    };
    expect(await start({ mode: "research" })).toBe(org!.id);
    await db.update(teams).set({ defaults: { environmentId: own!.id } }).where(eq(teams.id, teamId));
    expect(await start({ mode: "plan" })).toBe(own!.id);
    expect(await start({ mode: "address", address: { pr: 7, branch: "gustwork/x", environmentId: org!.id } })).toBe(org!.id);
    // A default the team may no longer use is skipped for one it may.
    await db.update(teams).set({ access: { environments: [org!.id] } }).where(eq(teams.id, teamId));
    expect(await start({ mode: "plan" })).toBe(org!.id);
  });

  it("someone working through a guest team gets that team's default", async () => {
    const [env] = await db.insert(environments).values({ name: "guest", image: "img" }).returning();
    await db.insert(environments).values({ name: "default", image: "img", isDefault: true });
    const [guest] = await db.insert(teams).values({ organizationId: orgId, name: "Guests", defaults: { environmentId: env!.id } }).returning();
    const [cy] = await db.insert(users).values({ organizationId: orgId, name: "Cy", email: "cy@acme.com" }).returning();
    await db.insert(teamMembers).values({ organizationId: orgId, teamId: guest!.id, userId: cy!.id });
    await db.insert(workspaceGuests).values({ workspaceId, teamId: guest!.id, level: "hand_off" });
    await queue(cy!.id, "Go");
    expect(await run((await dispatchQueued(db, sessionId))!)).toMatchObject({ teamId: guest!.id, environmentId: env!.id });
  });
});
