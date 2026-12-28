/**
 * A session's live updates (the event stream) against a real Postgres: PGlite with Gustwork's
 * migrations and row-level security. Access is checked at connect and again on every ping, so the
 * stream closes within one ping after its listener loses access.
 */
import type { PGlite } from "@electric-sql/pglite";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

const state = vi.hoisted(() => ({ org: "", user: "", pg: null as unknown }));

vi.mock("server-only", () => ({}));
vi.mock("@/lib/auth", () => ({ currentUser: async () => ({ id: state.user }), denial: async () => null }));
vi.mock("@/lib/access", () => ({ inVisibleWorkspaces: async () => undefined }));
vi.mock("@/lib/live", () => ({ subscribe: () => () => {}, presenceOf: () => ({ type: "presence", viewers: [], now: 0 }) }));
vi.mock("@/lib/db", async () => {
  const { contextDb } = await import("@gustwork/db");
  const { pglitePool } = await import("@gustwork/db/testing");
  const pool = { connect: () => pglitePool(state.pg as PGlite).connect() };
  return { db: contextDb(() => state.org, pool), currentOrganizationId: async () => state.org };
});

const { migratedPglite, pgliteSystemDb } = await import("@gustwork/db/testing");
const { schema: s } = await import("@gustwork/db");
const { eq } = await import("drizzle-orm");
const { GET } = await import("./route");

let system: ReturnType<typeof pgliteSystemDb>;
let sessionId: string;

beforeAll(async () => {
  const pg = await migratedPglite();
  state.pg = pg;
  system = pgliteSystemDb(pg);
}, 120_000);

beforeEach(async () => {
  await system.delete(s.organizations);
  const [org] = await system.insert(s.organizations).values({ name: "Acme", setupCompletedAt: new Date() }).returning();
  state.org = org!.id;
  const [ana] = await system.insert(s.users).values({ organizationId: org!.id, name: "Ana", email: "ana@acme.com" }).returning();
  state.user = ana!.id;
  const [team] = await system.insert(s.teams).values({ organizationId: org!.id, name: "Checkout" }).returning();
  await system.insert(s.teamMembers).values({ organizationId: org!.id, teamId: team!.id, userId: ana!.id });
  const [ws] = await system.insert(s.workspaces).values({ organizationId: org!.id, name: "web", repo: "acme/web", teamId: team!.id }).returning();
  const [session] = await system.insert(s.sessions).values({ organizationId: org!.id, workspaceId: ws!.id, title: "Live", createdBy: ana!.id }).returning();
  sessionId = session!.id;
  // Only the ping's timer: PGlite keeps its own.
  vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
});

afterEach(() => {
  vi.useRealTimers();
});

async function open() {
  const res = await GET(new Request(`http://g.acme.com/api/sessions/${sessionId}/events`), { params: Promise.resolve({ sessionId }) });
  expect(res.status).toBe(200);
  const reader = res.body!.getReader();
  const decoder = new TextDecoder();
  let text = "";
  let done = false;
  void (async () => {
    for (;;) {
      const r = await reader.read();
      if (r.done) break;
      text += decoder.decode(r.value);
    }
    done = true;
  })();
  /** Runs one ping and waits for its access check to finish. */
  const ping = async () => {
    await vi.advanceTimersByTimeAsync(25_000);
    await vi.waitFor(() => expect(done || text.includes(": ping")).toBe(true));
  };
  return { ping, text: () => text, done: () => done, cancel: () => reader.cancel() };
}

describe("session event stream", { timeout: 30_000 }, () => {
  it("keeps pinging while the listener may open the session", async () => {
    const stream = await open();
    await stream.ping();
    expect(stream.text()).toContain(": ping");
    expect(stream.done()).toBe(false);
    await stream.cancel();
  });

  it("closes on the next ping after the listener leaves the workspace's team", async () => {
    const stream = await open();
    await system.delete(s.teamMembers).where(eq(s.teamMembers.userId, state.user));
    await stream.ping();
    expect(stream.done()).toBe(true);
    expect(stream.text()).not.toContain(": ping");
  });

  it("closes on the next ping after the listener is removed from the organization", async () => {
    const stream = await open();
    await system.update(s.users).set({ status: "removed" }).where(eq(s.users.id, state.user));
    await stream.ping();
    expect(stream.done()).toBe(true);
  });
});
