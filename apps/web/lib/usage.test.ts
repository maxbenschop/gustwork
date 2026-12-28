/** The Usage page's figures and cancelling a run, against the real schema (PGlite): both are about the rows a run leaves behind. */
import { resolveRole } from "@gustwork/core";
import { eq, sql } from "drizzle-orm";
import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("server-only", () => ({}));
vi.mock("./db", async () => {
  const { migratedPglite, pgliteSystemDb } = await import("@gustwork/db/testing");
  return { db: pgliteSystemDb(await migratedPglite()) };
});
vi.mock("./queue", () => ({ enqueueRun: async () => {} }));
vi.mock("./access", async (orig) => ({ ...(await orig<typeof import("./access")>()), assertWorkspace: async () => ({}), workspaceOfRun: async () => "w" }));
vi.mock("./auth", async () => {
  const core = await import("@gustwork/core");
  return { enforce: async (_a: unknown, d: Parameters<typeof core.assertAllowed>[0]) => core.assertAllowed(d) };
});
vi.mock("./audit", async () => {
  const { db } = await import("./db");
  return { audit: async () => {}, withAudit: async (_who: unknown, write: (tx: unknown) => Promise<unknown>) => db.transaction((tx) => write(tx)) };
});

const { messages, organizations, providers, runs, sessions, stackItems, users, workspaces } = await import("@gustwork/db");
const { db } = await import("./db");
const { usageForPeriod } = await import("./usage");
const { groupUsage } = await import("./usage-report");
const { cancelRunFor } = await import("./work");

let ids: { ws: string; session: string; provider: string; user: string; org: string };

beforeEach(async () => {
  await db.execute(sql`set session_replication_role = replica`);
  await db.execute(sql`truncate organizations cascade`);
  await db.execute(sql`set session_replication_role = origin`);
  const [org] = await db.insert(organizations).values({ name: "Acme" }).returning();
  const [user] = await db.insert(users).values({ organizationId: org!.id, name: "Ana", email: "ana@acme.test" }).returning();
  const [p] = await db.insert(providers).values({ name: "Anthropic", protocol: "anthropic", baseUrl: "https://api.anthropic.com", models: ["m"] } as typeof providers.$inferInsert).returning();
  const [ws] = await db.insert(workspaces).values({ name: "API", repo: "acme/api" }).returning();
  const [s] = await db.insert(sessions).values({ workspaceId: ws!.id, title: "Percent" }).returning();
  ids = { ws: ws!.id, session: s!.id, provider: p!.id, user: user!.id, org: org!.id };
});

const run = async (o: Partial<typeof runs.$inferInsert> = {}) =>
  (await db.insert(runs).values({ workspaceId: ids.ws, sessionId: ids.session, blueprint: "implement-stack", inputs: {}, providerId: ids.provider, model: "m", harness: "auto", status: "succeeded", createdBy: ids.user, ...o }).returning())[0]!;
const url = (n: number) => `https://github.com/acme/api/pull/${n}`;
const item = (runId: string, position: number, pr: number | null) => ({ runId, position, number: position, title: `PR ${position}`, branch: `b-${position}`, prNumber: pr, prUrl: pr ? url(pr) : null });

describe("pull requests on the Usage page", { timeout: 60_000 }, () => {
  it("counts every pull request of a stack, and each only for the run that opened it", async () => {
    const stack = await run({ prUrl: url(2), createdAt: new Date("2026-12-10T10:00:00Z") });
    await db.insert(stackItems).values([item(stack.id, 1, 1), item(stack.id, 2, 2), item(stack.id, 3, null)]);
    // Goes on with the same stack, and opens the pull request that was missing.
    const next = await run({ prUrl: url(3), createdAt: new Date("2026-12-11T10:00:00Z") });
    await db.insert(stackItems).values([item(next.id, 1, 1), item(next.id, 2, 2), item(next.id, 3, 3)]);
    const single = await run({ blueprint: "implement-plan", prUrl: url(4), createdAt: new Date("2026-12-12T10:00:00Z") });
    const plan = await run({ blueprint: "plan", createdAt: new Date("2026-12-12T11:00:00Z") });
    const usage = await usageForPeriod(new Date("2026-12-01T00:00:00Z"), new Date("2027-01-01T00:00:00Z"));
    expect(Object.fromEntries(usage.runs.map((r) => [r.id, r.prs]))).toEqual({ [stack.id]: 2, [next.id]: 1, [single.id]: 1, [plan.id]: 0 });
    expect(groupUsage(usage.runs, usage.calls, "workspaces")[0]).toMatchObject({ runs: 4, prs: 4 });
  });
});

describe("cancelling a run", { timeout: 60_000 }, () => {
  it("says so in the session, once", async () => {
    const r = await run({ status: "running" });
    const actor = { id: ids.user, name: "Ana", email: "ana@acme.test", organizationId: ids.org, role: resolveRole("owner"), teams: [], leads: [] } as unknown as Parameters<typeof cancelRunFor>[0];
    expect(await cancelRunFor(actor, r.id)).toMatchObject({ cancelled: true });
    expect(await cancelRunFor(actor, r.id)).toMatchObject({ cancelled: false });
    const said = await db.select().from(messages).where(eq(messages.runId, r.id));
    expect(said).toEqual([expect.objectContaining({ kind: "event", authorId: ids.user, content: expect.stringMatching(/^Ana cancelled the .+ run\.$/) })]);
  });
});
