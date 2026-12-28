import { messages, organizations, runs, sessions, slackThreads, workspaces, type Db } from "@gustwork/db";
import { migratedPglite, pgliteSystemDb } from "@gustwork/db/testing";
import { eq } from "drizzle-orm";
import { beforeAll, beforeEach, describe, expect, it } from "vitest";
import { syncThread, type SlackClient, type SlackThread } from "../src/index";

/** What Gustwork posts in the thread a session was started from, against a real database (PGlite). */
let db: Db;
let shop: string;
let ledger: string;
let sessionId: string;
let thread: SlackThread;
let posted: string[];

const slack = {
  postMessage: async (m: { text: string }) => (posted.push(m.text), { ts: "2.2" }),
  update: async (m: { text: string }) => void posted.push(m.text),
} as unknown as SlackClient;

beforeAll(async () => {
  db = pgliteSystemDb(await migratedPglite());
}, 120_000);
beforeEach(async () => {
  await db.delete(organizations);
  posted = [];
  const [org] = await db.insert(organizations).values({ name: "Acme" }).returning();
  const o = { organizationId: org!.id };
  const [a] = await db.insert(workspaces).values({ ...o, name: "Shop", repo: "acme/shop" }).returning();
  const [b] = await db.insert(workspaces).values({ ...o, name: "Ledger", repo: "acme/ledger" }).returning();
  [shop, ledger] = [a!.id, b!.id];
  const [s] = await db.insert(sessions).values({ ...o, workspaceId: shop, title: "Refunds" }).returning();
  sessionId = s!.id;
  const [t] = await db.insert(slackThreads).values({ ...o, channelId: "C1", threadTs: "1.1", startedBySlackId: "U1", sessionId, statusTs: "1.2" }).returning();
  thread = t!;
});

/** The agent stops with a question in `workspaceId`, and the thread is brought up to date. */
async function ask(workspaceId: string) {
  const { organizationId } = (await db.select().from(sessions).where(eq(sessions.id, sessionId)))[0]!;
  const [run] = await db.insert(runs).values({ organizationId, workspaceId, sessionId, blueprint: "implement-stack", status: "needs_human", inputs: {}, model: "m", harness: "auto" }).returning();
  await db.insert(messages).values({ organizationId, sessionId, role: "assistant", kind: "question", content: "Drop ledger_accounts_v2?", runId: run!.id });
  await syncThread(db, slack, thread, { baseUrl: "https://gustwork.test" });
}

describe("a question from the agent", { timeout: 60_000 }, () => {
  it("is quoted, for an answer in the thread", async () => {
    await ask(shop);
    expect(posted).toEqual(["Needs you: Refunds", "<@U1> The agent has a question: Drop ledger_accounts_v2?\nReply in this thread to answer."]);
  });

  it("is only announced when another repository of the change asks it (gustwork#360)", async () => {
    await ask(ledger);
    expect(posted).toEqual(["Needs you: Refunds", `<@U1> The agent has a question about acme/ledger. <https://gustwork.test/w/${shop}/s/${sessionId}|Answer it in Gustwork>.`]);
  });
});
