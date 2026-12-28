/**
 * The review inbox's actions against a real Postgres (PGlite with Gustwork's migrations and
 * row-level security) with the app's own permission checks, run as a signed-in person
 * (test/admin-actions.ts).
 */
import { beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

const queue = vi.hoisted(() => ({ asked: [] as string[] }));

vi.mock("server-only", () => ({}));
vi.mock("next/cache", () => ({ revalidatePath: () => {} }));
vi.mock("next/headers", async () => (await import("@/test/admin-actions")).nextHeaders());
vi.mock("next/navigation", async () => (await import("@/test/admin-actions")).nextNavigation());
vi.mock("@/lib/db", async () => (await import("@/test/admin-actions")).requestDb());
/** The worker's answer, at once: the code host took it out of draft. */
vi.mock("@/lib/queue", () => ({
  enqueuePullRequestReady: async (id: string) => {
    queue.asked.push(id);
    const { s, system } = await import("@/test/admin-actions");
    const { eq } = await import("drizzle-orm");
    await system().update(s.pullRequests).set({ draft: false, readyRequestedAt: null }).where(eq(s.pullRequests.id, id));
  },
}));

const { expectForbidden, resetDb, s, signInAs, startDb, system } = await import("@/test/admin-actions");
const { eq } = await import("drizzle-orm");
const { markReadyForReview } = await import("./actions");
const { workDenial, workspaceForPage } = await import("@/lib/access");

let acme: Awaited<ReturnType<typeof resetDb>>["acme"];
let ws: { id: string };
let pr: { id: string };

/** The member sees the workspace only through a guest team with this level (gustwork#221). */
const asGuest = async (level: "view" | "hand_off") => {
  await system().update(s.workspaceGuests).set({ level }).where(eq(s.workspaceGuests.workspaceId, ws.id));
  await signInAs(acme.member);
};
const pullRequest = async () => (await system().select().from(s.pullRequests).where(eq(s.pullRequests.id, pr.id)))[0]!;

beforeAll(startDb, 120_000);

beforeEach(async () => {
  ({ acme } = await resetDb());
  queue.asked = [];
  const o = acme.org.id;
  const [own, guest] = await system().insert(s.teams).values([{ organizationId: o, name: "Ledger team" }, { organizationId: o, name: "Visitors" }]).returning();
  await system().insert(s.teamMembers).values({ organizationId: o, teamId: guest!.id, userId: acme.member.id });
  ws = (await system().insert(s.workspaces).values({ organizationId: o, name: "Ledger", repo: "acme/ledger", teamId: own!.id }).returning())[0]!;
  await system().insert(s.workspaceGuests).values({ organizationId: o, workspaceId: ws.id, teamId: guest!.id, level: "view" });
  const [run] = await system().insert(s.runs).values({ organizationId: o, workspaceId: ws.id, blueprint: "implement-stack", model: "m", harness: "auto", status: "succeeded", createdBy: acme.admin.id, inputs: {} }).returning();
  pr = (
    await system()
      .insert(s.pullRequests)
      .values({ organizationId: o, runId: run!.id, workspaceId: ws.id, repo: "acme/ledger", number: 7, url: "https://github.com/acme/ledger/pull/7", title: "Add refunds", base: "main", head: "gustwork/refunds", draft: true, authorId: acme.admin.id })
      .returning()
  )[0]!;
});

describe("Mark ready for review", { timeout: 30_000 }, () => {
  it("refuses a guest whose team can only view the workspace (gustwork#416)", async () => {
    await asGuest("view");
    const r = await markReadyForReview(pr.id);
    await expectForbidden(r);
    expect(r).toMatchObject({ error: expect.stringContaining("with View access, so you can read and comment but not start work") });
    expect(queue.asked).toEqual([]);
    expect(await pullRequest()).toMatchObject({ draft: true, readyRequestedAt: null, readyRequestedBy: null });
  });

  it("does it for a guest whose team may hand off, and for the workspace's own people", async () => {
    await asGuest("hand_off");
    expect(await markReadyForReview(pr.id)).toMatchObject({ ok: true, data: { pending: false } });
    expect(queue.asked).toEqual([pr.id]);
    expect(await pullRequest()).toMatchObject({ draft: false, readyRequestedBy: acme.member.id });

    await system().update(s.pullRequests).set({ draft: true, readyRequestedBy: null }).where(eq(s.pullRequests.id, pr.id));
    await signInAs(acme.admin);
    expect(await markReadyForReview(pr.id)).toMatchObject({ ok: true });
    expect((await pullRequest()).readyRequestedBy).toBe(acme.admin.id);
  });
});

describe("why a page offers no work (workDenial)", { timeout: 30_000 }, () => {
  const why = async (permission: "hand_off" | "write_plans") => workDenial(permission, (await workspaceForPage(ws.id))!.ws);

  it("names the guest team's level, or what the role lacks; nothing for people who may work here", async () => {
    await asGuest("view");
    expect(await why("hand_off")).toMatch(/with View access/);
    await asGuest("hand_off");
    expect(await why("hand_off")).toBeNull();
    await signInAs(acme.admin);
    expect(await why("write_plans")).toBeNull();
    // A Viewer's own role comes first, whatever their team may do.
    const [own] = await system().select({ id: s.workspaces.teamId }).from(s.workspaces).where(eq(s.workspaces.id, ws.id));
    await system().insert(s.teamMembers).values({ organizationId: acme.org.id, teamId: own!.id!, userId: acme.viewer.id });
    await signInAs(acme.viewer);
    expect(await why("hand_off")).toMatch(/Hand off to agents/i);
  });
});
