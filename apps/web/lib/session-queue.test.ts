/**
 * The session page says that a run waits for a free agent until one starts on it (gustwork#24).
 * Against a real database and the web app's own access checks.
 */
import { beforeAll, expect, it, vi } from "vitest";

vi.mock("server-only", () => ({}));
vi.mock("next/cache", () => ({ revalidatePath: () => {} }));
vi.mock("next/headers", async () => (await import("@/test/admin-actions")).nextHeaders());
vi.mock("next/navigation", async () => (await import("@/test/admin-actions")).nextNavigation());
vi.mock("@/lib/db", async () => (await import("@/test/admin-actions")).requestDb());
vi.mock("@/lib/queue", () => ({ enqueueRun: async () => {}, enqueueDocsSync: async () => {}, enqueueBlueprintSync: async () => {}, enqueueEval: async () => {}, enqueueReadiness: async () => {} }));

const { resetDb, s, signInAs, startDb, system } = await import("@/test/admin-actions");
const { default: SessionPage } = await import("@/app/(app)/w/[workspaceId]/s/[sessionId]/page");
const { eq } = await import("drizzle-orm");

beforeAll(startDb, 120_000);

/** A workspace with a session in it, and a way to add rows and to read what the page hands to the browser. */
async function setup() {
  const { acme } = await resetDb();
  const add = async <T extends keyof typeof s>(table: T, values: Record<string, unknown>) => (await system().insert(s[table] as never).values({ organizationId: acme.org.id, ...values } as never).returning())[0] as { id: string };
  const ws = await add("workspaces", { name: "Shop", repo: "acme/shop" });
  const session = await add("sessions", { workspaceId: ws.id, title: "Retries", createdBy: acme.owner.id });
  const run = (values: Record<string, unknown>) => add("runs", { workspaceId: ws.id, blueprint: "research", model: "m", harness: "auto", createdBy: acme.owner.id, ...values });
  const page = async () => {
    const tree = await SessionPage({ params: Promise.resolve({ workspaceId: ws.id, sessionId: session.id }), searchParams: Promise.resolve({}) });
    return JSON.stringify(tree, (key, value) => (key === "type" ? (typeof value === "function" ? value.name : typeof value === "string" ? value : undefined) : key.startsWith("_") || typeof value === "function" ? undefined : value));
  };
  await signInAs(acme.owner);
  return { add, run, page, session };
}

it("shows the place in the queue while the run waits, and the status word once it runs", async () => {
  const { run, page, session } = await setup();
  await run({ status: "running" });
  await run({ status: "queued", createdAt: new Date(Date.now() - 20_000) });
  const r = await run({ sessionId: session.id, status: "queued", createdAt: new Date(Date.now() - 10_000) });

  const waiting = await page();
  expect(waiting).toContain('"WaitingForAgent"');
  expect(waiting).toContain('"ahead":1');
  expect(waiting).toContain('"starting":true');
  expect(waiting).not.toContain('"StatusWord"');

  await system().update(s.runs).set({ status: "running" }).where(eq(s.runs.id, r.id));
  const working = await page();
  expect(working).toContain('"StatusWord"');
  expect(working).toContain('"starting":false');
  expect(working).not.toContain('"WaitingForAgent"');

  await system().update(s.runs).set({ status: "succeeded" }).where(eq(s.runs.id, r.id));
  expect(await page()).not.toMatch(/"StatusWord"|"WaitingForAgent"/);
}, 60_000);
