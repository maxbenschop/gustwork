/**
 * The session page shows what the agent answered once (gustwork#25): as its message, not in the trail above it too.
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

it("shows a finished run's answer once, and the text of one that still works", async () => {
  const { add, run, page, session } = await setup();
  const r = await run({ sessionId: session.id, status: "running", startedAt: new Date() });
  for (const text of ["Looking at the queue.", "It retries twice."]) await add("runEvents", { runId: r.id, event: { type: "agent.activity", step: "research", activity: { kind: "text", text } } });
  const times = async (text: string) => (await page()).split(text).length - 1;
  expect(await times("It retries twice.")).toBe(1);

  await add("messages", { sessionId: session.id, role: "assistant", content: "It retries twice.", runId: r.id });
  await system().update(s.runs).set({ status: "succeeded" }).where(eq(s.runs.id, r.id));
  expect(await times("It retries twice.")).toBe(1);
  expect(await times("Looking at the queue.")).toBe(1);
}, 60_000);
