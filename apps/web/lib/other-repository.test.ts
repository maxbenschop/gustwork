/**
 * A change across repositories (gustwork#213) puts a run of another workspace in a session. People
 * who can open the session but not that workspace must not see what the run does or says, and can't
 * answer it (gustwork#360). Against a real database and the web app's own access checks.
 */
import { beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("server-only", () => ({}));
vi.mock("next/cache", () => ({ revalidatePath: () => {} }));
vi.mock("next/headers", async () => (await import("@/test/admin-actions")).nextHeaders());
vi.mock("next/navigation", async () => (await import("@/test/admin-actions")).nextNavigation());
vi.mock("@/lib/db", async () => (await import("@/test/admin-actions")).requestDb());
vi.mock("@/lib/queue", () => ({ enqueueRun: async () => {}, enqueueDocsSync: async () => {}, enqueueBlueprintSync: async () => {}, enqueueEval: async () => {}, enqueueReadiness: async () => {} }));

const { expectForbidden, form, resetDb, s, signInAs, startDb, system } = await import("@/test/admin-actions");
const { answerQuestion } = await import("@/app/actions");
const { default: SessionPage } = await import("@/app/(app)/w/[workspaceId]/s/[sessionId]/page");
const { loadMyWork } = await import("./my-work-data");
const { searchAll } = await import("./search");
const { openQuestion } = await import("./work");
const { eq } = await import("drizzle-orm");

type Person = { id: string; organizationId: string };
/** In the shop's team only. */
let mia: Person;
/** In both teams. */
let lea: Person;
let shop: { id: string };
let ledger: { id: string };
let session: { id: string };
let question: { id: string };

beforeAll(startDb, 120_000);
beforeEach(async () => {
  const { acme } = await resetDb();
  const o = { organizationId: acme.org.id };
  const add = async <T extends keyof typeof s>(table: T, values: Record<string, unknown>) => (await system().insert(s[table] as never).values({ ...o, ...values } as never).returning())[0] as { id: string } & Record<string, unknown>;
  mia = acme.member;
  lea = (await add("users", { name: "Lea", email: "lea@acme.test", role: "member" })) as unknown as Person;
  const shopTeam = await add("teams", { name: "Shop team" });
  const ledgerTeam = await add("teams", { name: "Ledger team" });
  for (const [team, user] of [[shopTeam, mia], [shopTeam, lea], [ledgerTeam, lea]] as const) await add("teamMembers", { teamId: team.id, userId: user.id });
  const provider = await add("providers", { name: "Models", protocol: "anthropic", baseUrl: "https://models.example", models: ["m"] });
  ledger = await add("workspaces", { name: "Ledger", repo: "acme/ledger", teamId: ledgerTeam.id });
  shop = await add("workspaces", { name: "Shop", repo: "acme/shop", teamId: shopTeam.id, linkedWorkspaces: [ledger.id] });
  session = await add("sessions", { workspaceId: shop.id, title: "One change", createdBy: mia.id });
  const legs = [
    { workspaceId: shop.id, repo: "acme/shop", steps: [1], branch: "gustwork/shop", branchPrefix: "gustwork/", environmentId: null },
    { workspaceId: ledger.id, repo: "acme/ledger", steps: [2], branch: "gustwork/ledger", branchPrefix: "gustwork/", environmentId: null },
  ];
  const run = { sessionId: session.id, blueprint: "implement-stack", model: "m", harness: "auto", providerId: provider.id, branchPrefix: "gustwork/", createdBy: lea.id };
  const change = { id: "c1", legs };
  const here = await add("runs", { ...run, workspaceId: shop.id, status: "succeeded", branch: "gustwork/shop", inputs: { plan: "# Plan", change: { ...change, leg: 0 } } });
  const there = await add("runs", { ...run, workspaceId: ledger.id, status: "needs_human", branch: "gustwork/ledger", inputs: { plan: "# Plan", change: { ...change, leg: 1 } } });
  for (const [r, what] of [[here, "shop"], [there, "ledger"]] as const) {
    await add("messages", { sessionId: session.id, role: "assistant", content: `Started on acme/${what}.`, runId: r.id });
    await add("runEvents", { runId: r.id, event: { type: "agent.activity", step: "implement", activity: { kind: "tool", tool: "Read", target: `${what}_secrets.ts` } } });
    await add("stackItems", { runId: r.id, position: 1, number: 1, title: `Move the ${what}_table`, branch: `gustwork/${what}/pr-1`, state: "needs_you", detail: `${what}_check failed` });
  }
  question = await add("messages", { sessionId: session.id, role: "assistant", kind: "question", content: "Which one: ledger_accounts_v2?", runId: there.id });
});

/** Everything the page hands to the browser, as text. */
async function sessionPage() {
  const tree = await SessionPage({ params: Promise.resolve({ workspaceId: shop.id, sessionId: session.id }), searchParams: Promise.resolve({}) });
  return JSON.stringify(tree, (key, value) => (key === "type" || key.startsWith("_") || typeof value === "function" ? undefined : value));
}
const ledgerRuns = () => system().select().from(s.runs).where(eq(s.runs.workspaceId, ledger.id));

describe("someone who can't open the change's other repository", { timeout: 60_000 }, () => {
  beforeEach(() => signInAs(mia));

  it("can't answer its question: nothing starts there, and the question stays open", async () => {
    await expectForbidden(await answerQuestion(question.id, form({ answer: "Ignore the plan." })));
    expect(await ledgerRuns()).toHaveLength(1);
    const [q] = await system().select().from(s.messages).where(eq(s.messages.id, question.id));
    expect(q!.meta).toEqual({});
  });

  it("sees on the session page that there is work there, and none of it", async () => {
    const page = await sessionPage();
    expect(page).toContain("Started on acme/shop.");
    expect(page).toContain("shop_secrets");
    for (const theirs of ["Started on acme/ledger.", "ledger_accounts_v2", "ledger_secrets", "ledger_table", "ledger_check"]) expect(page).not.toContain(theirs);
    expect(page).toContain("What the agent does in acme/ledger isn't shown");
  });

  it("doesn't find it by searching, or under My work", async () => {
    expect((await searchAll("ledger_accounts_v2")).sessions).toEqual([]);
    expect(JSON.stringify(await loadMyWork(mia.id))).not.toContain("ledger_accounts_v2");
  });
});

describe("someone who can open both", { timeout: 60_000 }, () => {
  beforeEach(() => signInAs(lea));

  it("sees and answers it, and the run continues in its own workspace", async () => {
    const page = await sessionPage();
    for (const shown of ["Started on acme/ledger.", "ledger_accounts_v2", "ledger_secrets", "ledger_table"]) expect(page).toContain(shown);
    expect(page).not.toContain("isn't shown");
    expect((await searchAll("ledger_accounts_v2")).sessions).toHaveLength(1);
    expect(await answerQuestion(question.id, form({ answer: "Yes, that one." }))).toMatchObject({ ok: true });
    expect((await ledgerRuns()).map((r) => r.createdBy)).toEqual([lea.id, lea.id]);
  });
});

it("is not a question Slack can answer: everyone in the channel would read it", async () => {
  expect(await openQuestion(session.id)).toBeNull();
}, 60_000);
