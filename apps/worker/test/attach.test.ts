import { newAttachToken } from "@gustwork/attach";
import type { Sandbox } from "@gustwork/core";
import { auditEvents, organizations, runEvents, runs, sandboxSessions, takeovers, users, workspaces } from "@gustwork/db";
import { asc, eq, sql } from "drizzle-orm";
import { afterAll, beforeEach, describe, expect, it } from "vitest";
import { LiveSandboxes } from "../src/attach";
import { Stop } from "../src/durable";
import { goesAway, testDb, truncateOrganizations } from "./db";

/*
 * LiveSandboxes against a real Postgres (PGlite by default, see ./db.ts) and a fake sandbox:
 * which credentials the terminal and SSH gateways accept, the take-over state machine the
 * worker runs from `takeovers` rows, and what happens to a sandbox when its run ends.
 * (scripts/check-attach.ts covers the same ground end to end, with Docker.)
 */

const db = await testDb();
afterAll(async () => {
  await (db.$client as { end?: () => Promise<void>; close?: () => Promise<void> }).end?.();
});

const ENDPOINTS = { terminal: "ws://worker:3200", ssh: { host: "worker", port: 2222, fingerprint: "SHA256:x" } };
const LINGER_MS = 15 * 60_000;
const CLIENT = { ip: "10.0.0.7" };

let orgId: string;
let max: typeof users.$inferSelect;
let ana: typeof users.$inferSelect;
let runId: string;
let live: LiveSandboxes;
const postgres = { away: false };

beforeEach(async () => {
  postgres.away = false;
  await truncateOrganizations(db);
  await db.reset();
  const [org] = await db.insert(organizations).values({ name: "Acme" }).returning();
  orgId = org!.id;
  [max, ana] = (await db
    .insert(users)
    .values([
      { organizationId: orgId, name: "Max", email: "max@acme.com" },
      { organizationId: orgId, name: "Ana", email: "ana@acme.com" },
    ])
    .returning()) as [typeof users.$inferSelect, typeof users.$inferSelect];
  const [ws] = await db.insert(workspaces).values({ name: "Gustwork", repo: "acme/gustwork" }).returning();
  const [run] = await db
    .insert(runs)
    .values({ workspaceId: ws!.id, blueprint: "implement-plan", model: "m", harness: "claude-code", branch: "gustwork/x", status: "running", workerId: "w1", createdBy: max.id })
    .returning();
  runId = run!.id;
  live = new LiveSandboxes(goesAway(db, postgres), {
    endpoints: ENDPOINTS,
    lingerMs: LINGER_MS,
    // The resolver's function, on the test database (production asks it through the app's own pool).
    organizationOf: async (hash) => (await db.execute<{ organization_id: string }>(sql`select organization_id from gustwork_resolve('sandbox_session', ${hash})`)).rows[0]?.organization_id ?? null,
  });
});

/** A sandbox that records what happens to it. */
function fakeSandbox(id: string) {
  const state = { destroyed: 0 };
  const sandbox: Sandbox = {
    id,
    exec: async () => ({ exitCode: 0, stdout: "", stderr: "" }),
    readFile: async () => "",
    writeFile: async () => {},
    destroy: async () => void state.destroyed++,
  };
  return Object.assign(state, { sandbox });
}

/** A run this worker has started: its sandbox exists and the engine holds the wrapped one. */
async function started(opts: { stopped?: AbortSignal; id?: string } = {}) {
  const box = fakeSandbox(opts.id ?? "sb-1");
  const cleaned = { n: 0 };
  const watched = live.begin(runId, { secrets: ["sk-model"], cleanup: () => void cleaned.n++, stopped: opts.stopped });
  const engineSandbox = await watched.provide({ create: async () => box.sandbox }).create({});
  return { ...watched, box, cleaned, engineSandbox };
}

/** A credential as the web app issues it. */
async function credential(via: "terminal" | "ssh", user = max, over: Partial<typeof sandboxSessions.$inferInsert> = {}) {
  const { token, hash } = newAttachToken();
  const [row] = await db
    .insert(sandboxSessions)
    .values({ runId, userId: user.id, userName: user.name, userEmail: user.email, via, tokenHash: hash, expiresAt: new Date(Date.now() + 60_000), ...over })
    .returning();
  return { token, id: row!.id };
}

const run = async () => (await db.select().from(runs).where(eq(runs.id, runId)))[0]!;
const session = async (id: string) => (await db.select().from(sandboxSessions).where(eq(sandboxSessions.id, id)))[0]!;
const takeover = async (id: string) => (await db.select().from(takeovers).where(eq(takeovers.id, id)))[0]!;
const events = async () => (await db.select().from(runEvents).where(eq(runEvents.runId, runId)).orderBy(asc(runEvents.id))).map((e) => e.event);

/** "Take over" in the web app, then the worker's next poll. */
async function requestTakeover(user = max) {
  const [row] = await db.insert(takeovers).values({ runId, userId: user.id, userName: user.name }).returning();
  await live.watchTakeovers();
  return row!.id;
}
/** The engine reports that the agent has stopped for the take-over. */
const paused = (w: Awaited<ReturnType<typeof started>>, by = "Max") => w.onEvent({ type: "takeover.started", step: "build", by });

describe("credentials", () => {
  it("refuses a token nobody issued, and a token for the other gateway", async () => {
    await started();
    const ssh = await credential("ssh");
    expect(await live.authorize("0".repeat(40), "ssh", CLIENT)).toBeUndefined();
    expect(await live.authorize(ssh.token, "terminal", CLIENT)).toBeUndefined();
    expect((await session(ssh.id)).connections).toBe(0);
  });

  it("refuses an expired credential", async () => {
    await started();
    const old = await credential("ssh", max, { expiresAt: new Date(Date.now() - 1_000) });
    expect(await live.authorize(old.token, "ssh", CLIENT)).toBeUndefined();
    expect(await session(old.id)).toMatchObject({ connections: 0, connectedAt: null });
  });

  it("refuses a credential for a run whose sandbox this worker does not hold", async () => {
    const c = await credential("ssh");
    expect(await live.authorize(c.token, "ssh", CLIENT)).toBeUndefined();
    // Begun, but the sandbox does not exist yet.
    live.begin(runId, { secrets: [], cleanup: () => {} });
    expect(await live.authorize(c.token, "ssh", CLIENT)).toBeUndefined();
    expect((await session(c.id)).connections).toBe(0);
  });

  it("accepts a browser terminal token once", async () => {
    const w = await started();
    await requestTakeover();
    await paused(w);
    const c = await credential("terminal");
    expect(await live.authorize(c.token, "terminal", CLIENT)).toBeDefined();
    expect(await live.authorize(c.token, "terminal", CLIENT)).toBeUndefined();
    expect((await session(c.id)).connections).toBe(1);
  });

  it("gives one shell when two connections present the same terminal token at the same moment", async () => {
    const w = await started();
    await requestTakeover();
    await paused(w);
    const c = await credential("terminal");
    const grants = await Promise.all([live.authorize(c.token, "terminal", CLIENT), live.authorize(c.token, "terminal", CLIENT), live.authorize(c.token, "terminal", CLIENT)]);
    expect(grants.filter(Boolean)).toHaveLength(1);
    expect((await session(c.id)).connections).toBe(1);
    expect((await events()).filter((e) => e.type === "sandbox.session")).toHaveLength(1);
  });

  it("lets an SSH token reconnect until it expires", async () => {
    await started();
    const c = await credential("ssh");
    expect(await live.authorize(c.token, "ssh", CLIENT)).toBeDefined();
    expect(await live.authorize(c.token, "ssh", CLIENT)).toBeDefined();
    expect((await session(c.id)).connections).toBe(2);
    await db.update(sandboxSessions).set({ expiresAt: new Date(Date.now() - 1) }).where(eq(sandboxSessions.id, c.id));
    expect(await live.authorize(c.token, "ssh", CLIENT)).toBeUndefined();
    expect((await session(c.id)).connections).toBe(2);
  });

  it("records the first connection: on the session, in the run's activity and in the audit log", async () => {
    await started();
    const c = await credential("ssh");
    const grant = (await live.authorize(c.token, "ssh", CLIENT))!;
    await live.authorize(c.token, "ssh", CLIENT);
    expect(await session(c.id)).toMatchObject({ connectedAt: expect.any(Date), clientIp: "10.0.0.7", endedAt: null });
    expect(await events()).toEqual([{ type: "sandbox.session", by: "Max", via: "ssh" }]);
    const audit = await db.select().from(auditEvents);
    expect(audit).toHaveLength(1);
    expect(audit[0]).toMatchObject({
      organizationId: orgId,
      action: "run.sandbox_opened",
      category: "runs",
      summary: "Opened an SSH session in the sandbox of the implement-plan run",
      actorId: max.id,
      actorName: "Max",
      targetType: "run",
      targetId: runId,
      source: "cli",
      ip: "10.0.0.7",
    });
    // The token never reaches either record.
    expect(JSON.stringify([audit, await events()])).not.toContain(c.token);
    expect(grant.env).toMatchObject({ GUSTWORK_RUN_ID: runId, GIT_AUTHOR_NAME: "Max", GIT_COMMITTER_EMAIL: "max@acme.com" });
    expect(grant.secrets).toEqual(["sk-model"]);
  });

  it("notes when the connection closed", async () => {
    await started();
    const c = await credential("ssh");
    const grant = (await live.authorize(c.token, "ssh", CLIENT))!;
    grant.release();
    grant.release();
    await expect.poll(async () => (await session(c.id)).endedAt).toBeInstanceOf(Date);
  });
});

describe("the browser shell while the run is going", () => {
  it("is refused while the agent works", async () => {
    await started();
    const c = await credential("terminal");
    expect(await live.authorize(c.token, "terminal", CLIENT)).toBeUndefined();
    // Not used up: the refusal did not count as a connection.
    expect((await session(c.id)).connections).toBe(0);
  });

  it("is refused after the take-over is requested but before the agent has stopped", async () => {
    await started();
    await requestTakeover();
    const c = await credential("terminal");
    expect(await live.authorize(c.token, "terminal", CLIENT)).toBeUndefined();
    expect((await session(c.id)).connections).toBe(0);
  });

  it("opens for the driver once the agent has stopped, and for nobody else", async () => {
    const w = await started();
    await requestTakeover(max);
    await paused(w);
    const [mine, theirs] = [await credential("terminal", max), await credential("terminal", ana)];
    expect(await live.authorize(theirs.token, "terminal", CLIENT)).toBeUndefined();
    const grant = await live.authorize(mine.token, "terminal", CLIENT);
    expect(grant?.revoked?.aborted).toBe(false);
  });

  it("closes on hand-back, and a new one is refused while the agent works again", async () => {
    const w = await started();
    const id = await requestTakeover();
    await paused(w);
    const grant = (await live.authorize((await credential("terminal")).token, "terminal", CLIENT))!;
    await db.update(takeovers).set({ handedBackAt: new Date(), note: "done" }).where(eq(takeovers.id, id));
    await live.watchTakeovers();
    expect(grant.revoked?.aborted).toBe(true);
    expect(await live.authorize((await credential("terminal")).token, "terminal", CLIENT)).toBeUndefined();
    await w.onEvent({ type: "takeover.ended", step: "build", by: "Max", note: "done", filesChanged: 0 });
    expect(await live.authorize((await credential("terminal")).token, "terminal", CLIENT)).toBeUndefined();
  });

  it("does not stand in the way of SSH, which may connect without pausing the agent", async () => {
    await started();
    expect(await live.authorize((await credential("ssh")).token, "ssh", CLIENT)).toBeDefined();
  });
});

describe("taking over", () => {
  it("publishes the sandbox on the run so the web app can offer Attach", async () => {
    await started();
    expect(await run()).toMatchObject({ sandboxId: "sb-1", sandboxEndpoints: ENDPOINTS, sandboxExpiresAt: null });
  });

  it("tells the engine, marks the run taken over when the agent stops, and resumes it with the note on hand-back", async () => {
    const w = await started();
    let asked = 0;
    w.control.onTakeover(() => void asked++);
    expect(w.control.takeover()).toBeUndefined();

    const id = await requestTakeover();
    expect(asked).toBe(1);
    const t = w.control.takeover()!;
    expect(t.by).toBe("Max");
    // Requested, but the agent is still finishing: the run is not taken over yet.
    expect((await run()).status).toBe("running");
    expect((await takeover(id)).startedAt).toBeNull();

    await paused(w);
    expect((await run()).status).toBe("taken_over");
    expect((await takeover(id)).startedAt).toBeInstanceOf(Date);
    // Polling again changes nothing while the person drives.
    await live.watchTakeovers();
    expect(asked).toBe(1);

    await db.update(takeovers).set({ handedBackAt: new Date(), note: "bumped the timeout" }).where(eq(takeovers.id, id));
    await live.watchTakeovers();
    expect(await t.handback).toEqual({ by: "Max", note: "bumped the timeout" });
    expect(w.control.takeover()).toBeUndefined();

    await w.onEvent({ type: "takeover.ended", step: "build", by: "Max", note: "bumped the timeout", filesChanged: 3 });
    expect((await run()).status).toBe("running");
    expect(await takeover(id)).toMatchObject({ endedAt: expect.any(Date), filesChanged: 3 });
    // The finished take-over is not picked up again.
    await live.watchTakeovers();
    expect(w.control.takeover()).toBeUndefined();
  });

  it("calls a listener that subscribes after the request", async () => {
    const w = await started();
    await requestTakeover();
    let asked = 0;
    w.control.onTakeover(() => void asked++);
    await Promise.resolve();
    expect(asked).toBe(1);
  });

  it("ends a take-over that was handed back before the run noticed, without pausing", async () => {
    const w = await started();
    const [row] = await db.insert(takeovers).values({ runId, userId: max.id, userName: "Max", handedBackAt: new Date() }).returning();
    await live.watchTakeovers();
    expect(w.control.takeover()).toBeUndefined();
    expect((await takeover(row!.id)).endedAt).toBeInstanceOf(Date);
  });

  it("allows one open take-over per run in the database", async () => {
    await started();
    await requestTakeover(max);
    await expect(db.insert(takeovers).values({ runId, userId: ana.id, userName: "Ana" })).rejects.toThrow();
    // Once Max has handed back, Ana may ask.
    await db.update(takeovers).set({ handedBackAt: new Date() }).where(eq(takeovers.runId, runId));
    await expect(db.insert(takeovers).values({ runId, userId: ana.id, userName: "Ana" })).resolves.toBeDefined();
  });

  it("leaves a cancelled run cancelled when the engine's events arrive late", async () => {
    const w = await started();
    await requestTakeover();
    await db.update(runs).set({ status: "cancelled" }).where(eq(runs.id, runId));
    await paused(w);
    expect((await run()).status).toBe("cancelled");
    await w.onEvent({ type: "takeover.ended", step: "build", by: "Max", note: "", filesChanged: 0 });
    expect((await run()).status).toBe("cancelled");
  });
});

describe("when the run ends", () => {
  it("keeps the engine from removing the sandbox, then removes it itself when nothing is kept", async () => {
    const w = await started();
    await w.engineSandbox.destroy();
    expect(w.box.destroyed).toBe(0);
    await w.end(false);
    expect(w.box.destroyed).toBe(1);
    expect(w.cleaned.n).toBe(1);
    expect(await run()).toMatchObject({ sandboxId: null, sandboxEndpoints: null, sandboxExpiresAt: null });
    expect(await live.authorize((await credential("ssh")).token, "ssh", CLIENT)).toBeUndefined();
  });

  it("removes the sandbox at once when the run is stopped, so the agent dies with it", async () => {
    const stop = new AbortController();
    const w = await started({ stopped: stop.signal });
    stop.abort();
    await w.engineSandbox.destroy();
    expect(w.box.destroyed).toBe(1);
    expect(w.cleaned.n).toBe(1);
    expect((await run()).sandboxId).toBeNull();
    // The worker's `finally` still runs; it must not fail or remove anything twice.
    await w.end(true);
    expect(w.box.destroyed).toBe(1);
  });

  it("ends a take-over that was still open", async () => {
    const w = await started();
    const id = await requestTakeover();
    await paused(w);
    await w.end(false);
    expect(await takeover(id)).toMatchObject({ endedAt: expect.any(Date), handedBackAt: expect.any(Date) });
  });

  it("in an execution that lost it, removes that one's sandbox and leaves what the other execution has (gustwork#375)", async () => {
    const stop = new AbortController();
    const first = await started({ stopped: stop.signal });
    // This worker was given the run a second time, and a person has taken that one over.
    const second = await started({ id: "sb-2" });
    const id = await requestTakeover();
    await paused(second);
    stop.abort(new Stop("lost", "This worker started the run again"));
    await first.end(false);
    expect(first.box.destroyed).toBe(1);
    expect(first.cleaned.n).toBe(1);
    expect(second.box.destroyed).toBe(0);
    expect(await run()).toMatchObject({ status: "taken_over", sandboxId: "sb-2", sandboxEndpoints: ENDPOINTS });
    expect((await takeover(id)).endedAt).toBeNull();
    expect(await live.authorize((await credential("terminal")).token, "terminal", CLIENT)).toBeDefined();
    await second.end(false);
    expect(second.box.destroyed).toBe(1);
    expect(await run()).toMatchObject({ sandboxId: null, sandboxEndpoints: null });
  });

  it("while Postgres is away, still removes the sandbox once it is back", async () => {
    const w = await started();
    postgres.away = true;
    await expect(w.end(false)).rejects.toThrow("ECONNREFUSED");
    postgres.away = false;
    await live.sweep();
    expect(w.box.destroyed).toBe(1);
    expect(w.cleaned.n).toBe(1);
    expect((await run()).sandboxId).toBeNull();
  });

  it("keeps the sandbox for a while, with a shell for whoever was issued a credential", async () => {
    const w = await started();
    await db.update(runs).set({ status: "needs_human" }).where(eq(runs.id, runId));
    await w.end(true);
    expect(w.box.destroyed).toBe(0);
    const expires = (await run()).sandboxExpiresAt!.getTime();
    expect(expires - Date.now()).toBeGreaterThan(LINGER_MS - 5_000);
    expect(expires - Date.now()).toBeLessThanOrEqual(LINGER_MS);
    // No take-over is needed any more: the agent is gone.
    expect(await live.authorize((await credential("terminal", ana)).token, "terminal", CLIENT)).toBeDefined();
  });

  it("removes a kept sandbox when its time is up, but not while someone is connected", async () => {
    const w = await started();
    await w.end(true);
    await live.sweep();
    expect(w.box.destroyed).toBe(0);

    const c = await credential("ssh");
    const grant = (await live.authorize(c.token, "ssh", CLIENT))!;
    await db.update(runs).set({ sandboxExpiresAt: new Date(Date.now() - 1_000) }).where(eq(runs.id, runId));
    await live.sweep();
    expect(w.box.destroyed).toBe(0);
    // Written down, so the reaper (which only sees the row) leaves it alone too.
    expect((await run()).sandboxExpiresAt!.getTime()).toBeGreaterThan(Date.now() + LINGER_MS - 5_000);

    // Leaving starts the clock again; wait for that write before moving the clock past it.
    grant.release();
    await expect.poll(async () => (await session(c.id)).endedAt).toBeInstanceOf(Date);
    await expect.poll(async () => (await run()).sandboxExpiresAt!.getTime()).toBeGreaterThan(Date.now());
    await db.update(runs).set({ sandboxExpiresAt: new Date(Date.now() - 1_000) }).where(eq(runs.id, runId));
    await live.sweep();
    expect(w.box.destroyed).toBe(1);
    expect(w.cleaned.n).toBe(1);
    expect(await run()).toMatchObject({ sandboxId: null, sandboxExpiresAt: null });
  });
});
