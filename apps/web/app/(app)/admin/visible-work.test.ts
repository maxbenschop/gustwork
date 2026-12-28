/**
 * Settings pages that show something from workspaces show only what the person can open
 * (gustwork#412): eval sets with their diffs, the code search index, Setup and Integrations.
 * Against a real Postgres (PGlite with Gustwork's migrations and row-level security) with the app's
 * own permission checks; pages are rendered to the text they would send (test/page-text.ts).
 */
import { beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

const queue = vi.hoisted(() => ({ evals: [] as unknown[] }));

vi.mock("server-only", () => ({}));
vi.mock("next/cache", () => ({ revalidatePath: () => {} }));
vi.mock("next/headers", async () => (await import("@/test/admin-actions")).nextHeaders());
vi.mock("next/navigation", async () => ({ ...(await import("@/test/admin-actions")).nextNavigation(), usePathname: () => "/", useRouter: () => ({ refresh: () => {} }), useSearchParams: () => new URLSearchParams() }));
vi.mock("@/lib/db", async () => (await import("@/test/admin-actions")).requestDb());
vi.mock("@/lib/queue", () => ({ enqueueEval: async (job: unknown) => void queue.evals.push(job), enqueueRun: async () => {} }));

const { expectForbidden, form, resetDb, s, signInAs, startDb, system } = await import("@/test/admin-actions");
const { pageText } = await import("@/test/page-text");
const { eq } = await import("drizzle-orm");
const actions = await import("./reviewers/actions");
const { default: EvalSetPage } = await import("./evals/[setId]/(index)/page");
const { default: EvalCasePage } = await import("./evals/[setId]/cases/[caseId]/page");
const { default: EvalRunPage } = await import("./evals/runs/[runId]/page");
const { default: ReviewerPage } = await import("./reviewers/[name]/page");
const { default: CodeSearchPage } = await import("./code-search/page");
const { default: SetupPage } = await import("./setup/page");
const { default: IntegrationsPage } = await import("./integrations/page");

type Row = { id: string };
let acme: Awaited<ReturnType<typeof resetDb>>["acme"];
/** On the Checkout team, with a role that adds only "Manage reviewers" to a Member's. */
let rina: typeof s.users.$inferSelect;
let mine: Row;
let theirs: Row;
let set: Row;
let run: Row;
let myCase: Row;
let theirCase: Row;
let theirResult: Row;

const one = async <T>(rows: Promise<T[]>) => (await rows)[0]!;
const p = <T>(value: T) => Promise.resolve(value);
const diffOf = (text: string) => `diff --git a/pay.ts b/pay.ts\n--- a/pay.ts\n+++ b/pay.ts\n@@ -1,1 +1,2 @@\n const a = 1;\n+${text}\n`;
const evalSet = () => EvalSetPage({ params: p({ setId: set.id }) });
const evalCase = (c: Row) => EvalCasePage({ params: p({ setId: set.id, caseId: c.id }) });
const evalRun = (query: { case?: string } = {}) => EvalRunPage({ params: p({ runId: run.id }), searchParams: p(query) });
const caseRow = async (id: string) => (await system().select().from(s.evalCases).where(eq(s.evalCases.id, id)))[0];

/** Everything of Ledger's that must not reach someone outside its team. */
const SECRETS = ["ledger", "Ledger", "4711", "Round interest up", "secretRounding", "rounds the wrong way", "INC-1042"];
const lacksSecrets = (text: string) => {
  for (const secret of SECRETS) expect(text, `sends "${secret}"`).not.toContain(secret);
};

beforeAll(startDb, 120_000);

beforeEach(async () => {
  ({ acme } = await resetDb());
  queue.evals = [];
  const o = acme.org.id;
  const role = await one(system().insert(s.roles).values({ organizationId: o, name: "Reviewer keeper", basedOn: "member", permissions: ["view_workspaces", "start_sessions", "comment", "write_plans", "hand_off", "manage_reviewers"] }).returning());
  rina = await one(system().insert(s.users).values({ organizationId: o, name: "Rina", email: "rina@acme.test", role: role.id }).returning());
  const checkout = await one(system().insert(s.teams).values({ organizationId: o, name: "Checkout" }).returning());
  const ledger = await one(system().insert(s.teams).values({ organizationId: o, name: "Bookkeeping" }).returning());
  await system().insert(s.teamMembers).values({ organizationId: o, teamId: checkout.id, userId: rina.id });
  // Ledger's is the organization's first workspace, and had the first pull request.
  theirs = await one(system().insert(s.workspaces).values({ organizationId: o, name: "Ledger", repo: "acme/ledger", teamId: ledger.id, createdAt: new Date("2026-01-01") }).returning());
  mine = await one(system().insert(s.workspaces).values({ organizationId: o, name: "Shop", repo: "acme/shop", teamId: checkout.id, createdAt: new Date("2026-02-01") }).returning());

  set = await one(system().insert(s.evalSets).values({ organizationId: o, name: "Payments incidents" }).returning());
  const add = (workspaceId: string, prNumber: number, title: string, line: string, note: string) =>
    one(
      system()
        .insert(s.evalCases)
        .values({ organizationId: o, evalSetId: set.id, workspaceId, prNumber, type: "incident", incidentUrl: `https://incidents.acme.test/${prNumber === 4711 ? "INC-1042" : "INC-7"}`, status: "ready", title, prUrl: `https://github.com/acme/x/pull/${prNumber}`, headSha: "a".repeat(40), diff: diffOf(line), culprit: { path: "pay.ts", startLine: 2, endLine: 2, note } })
        .returning(),
    );
  myCase = await add(mine.id, 12, "Retry the card", "retryCard();", "retries twice");
  theirCase = await add(theirs.id, 4711, "Round interest up", "secretRounding();", "rounds the wrong way");
  run = await one(system().insert(s.evalRuns).values({ organizationId: o, evalSetId: set.id, reviewer: "correctness", versions: [{ key: "builtin", label: "Built-in", prompt: "p" }], model: "m", total: 2, done: 2, status: "finished", finishedAt: new Date() }).returning());
  const comment = (body: string, quote: string) => ({ path: "pay.ts", line: 2, quote, body, severity: "blocking" as const, near: true, judged: true, label: null });
  await system().insert(s.evalResults).values({ organizationId: o, evalRunId: run.id, evalCaseId: myCase.id, versionKey: "builtin", status: "ok", comments: [comment("retries twice", "retryCard();")] });
  theirResult = await one(system().insert(s.evalResults).values({ organizationId: o, evalRunId: run.id, evalCaseId: theirCase.id, versionKey: "builtin", status: "ok", comments: [comment("rounds the wrong way", "secretRounding();")] }).returning());
});

describe("eval sets", { timeout: 30_000 }, () => {
  it("list the pull requests of workspaces the person can open, and count the rest", async () => {
    await signInAs(rina);
    const text = await pageText(await evalSet());
    expect(text).toContain("Retry the card");
    expect(text).toContain("acme/shop");
    lacksSecrets(text);
    expect(text).toContain("2 incident PRs and 0 clean PRs");
    expect(text).toContain("1 more PR is");
    expect(text).toContain("from workspaces you can’t open.");

    await signInAs(acme.admin);
    const all = await pageText(await evalSet());
    for (const secret of ["acme/ledger", "4711", "Round interest up", "rounds the wrong way", "INC-1042"]) expect(all).toContain(secret);
    expect(all).not.toContain("you can’t open");
  });

  it("don't call a set empty when all of it is in other workspaces", async () => {
    await system().delete(s.evalCases).where(eq(s.evalCases.id, myCase.id));
    await signInAs(rina);
    const text = await pageText(await evalSet());
    expect(text).not.toContain("in this set yet");
    expect(text).toContain("1 PR is");
    lacksSecrets(text);
  });

  it("show a diff only to people who can open its workspace", async () => {
    await signInAs(rina);
    expect(await pageText(await evalCase(myCase))).toContain("retryCard");
    lacksSecrets(await pageText(await evalCase(theirCase)));
    await signInAs(acme.viewer);
    lacksSecrets(await pageText(await evalCase(theirCase)));
    await signInAs(acme.admin);
    expect(await pageText(await evalCase(theirCase))).toContain("secretRounding");
  });

  it("score the whole eval, and show the comments of the person's own workspaces", async () => {
    await signInAs(rina);
    for (const text of [await pageText(await evalRun()), await pageText(await evalRun({ case: theirCase.id })), await pageText(await evalRun({ case: myCase.id }))]) {
      lacksSecrets(text);
      expect(text).toContain("Retry the card");
      expect(text).toMatch(/2\s+of\s+2/);
      expect(text).toContain("1 more PR is");
    }
    expect(await pageText(await evalRun({ case: myCase.id }))).toContain("retries twice");
    await signInAs(acme.admin);
    expect(await pageText(await evalRun({ case: theirCase.id }))).toContain("secretRounding");
  });

  it("take, change and replay only pull requests of workspaces the person can open", async () => {
    await signInAs(rina);
    await expectForbidden(await actions.addEvalCases(set.id, form({ workspaceId: theirs.id, prs: "99", type: "clean" })));
    await expectForbidden(await actions.reimportEvalCase(theirCase.id));
    await expectForbidden(await actions.setCulprit(theirCase.id, form({ path: "pay.ts", note: "mine now", startLine: "2", endLine: "2" })));
    await expectForbidden(await actions.labelComment(theirResult.id, 0, "noise"));
    await expectForbidden(await actions.removeEvalCase(theirCase.id));
    expect(await caseRow(theirCase.id)).toMatchObject({ status: "ready", culprit: { note: "rounds the wrong way" } });
    expect((await system().select().from(s.evalResults).where(eq(s.evalResults.id, theirResult.id)))[0]!.comments[0]!.label).toBeNull();
    expect(queue.evals).toEqual([]);

    expect(await actions.addEvalCases(set.id, form({ workspaceId: mine.id, prs: "13", type: "clean" }))).toMatchObject({ ok: true });
    expect(await actions.reimportEvalCase(myCase.id)).toMatchObject({ ok: true });
    expect(queue.evals).toHaveLength(2);
    expect(await actions.removeEvalCase(myCase.id)).toMatchObject({ ok: true });
    expect(await caseRow(myCase.id)).toBeUndefined();
  });

  it("start an eval, which sends every diff to a model, only for someone who can open all of it", async () => {
    const provider = await one(system().insert(s.providers).values({ organizationId: acme.org.id, name: "Cloud", protocol: "openai", baseUrl: "https://models.acme.test/v1", models: ["m"] }).returning());
    const start = () => actions.startEval("correctness", form({ model: `${provider.id}::m`, evalSetId: set.id, versions: "builtin" }));
    await signInAs(rina);
    expect(await start()).toMatchObject({ ok: false, error: expect.stringContaining("from workspaces you can't open") });
    expect(queue.evals).toEqual([]);
    expect(await pageText(await ReviewerPage({ params: p({ name: "correctness" }), searchParams: p({}) }))).not.toMatch(/Payments incidents\s+\(/);
    // Without Ledger's pull request she can.
    await system().delete(s.evalCases).where(eq(s.evalCases.id, theirCase.id));
    expect(await pageText(await ReviewerPage({ params: p({ name: "correctness" }), searchParams: p({}) }))).toMatch(/Payments incidents\s+\(/);
    await expect(start()).rejects.toThrow("NEXT_REDIRECT /admin/evals/runs/");
    expect(queue.evals).toHaveLength(1);
  });
});

describe("names of repositories and workspaces", { timeout: 30_000 }, () => {
  it("code search lists a business unit's repositories to that unit and to who manages it", async () => {
    const o = acme.org.id;
    const unit = await one(system().insert(s.businessUnits).values({ organizationId: o, name: "Finance" }).returning());
    await system().insert(s.repositoryOwners).values({ organizationId: o, unitId: unit.id, pattern: "acme/ledger" });
    await system().insert(s.codeRepos).values([
      { organizationId: o, repo: "acme/ledger", defaultBranch: "main" },
      { organizationId: o, repo: "acme/shop", defaultBranch: "main" },
    ]);
    await signInAs(rina);
    const text = await pageText(await CodeSearchPage());
    expect(text).toContain("acme/shop");
    expect(text).not.toContain("acme/ledger");
    expect(text).toContain("aren’t listed");
    await signInAs(acme.admin);
    expect(await pageText(await CodeSearchPage())).toContain("acme/ledger");
    // An admin of the unit isn't on its teams, and sees what the unit owns.
    await system().update(s.teams).set({ unitId: unit.id }).where(eq(s.teams.name, "Bookkeeping"));
    await system().insert(s.businessUnitAdmins).values({ organizationId: o, unitId: unit.id, userId: acme.viewer.id });
    await signInAs(acme.viewer);
    expect(await pageText(await CodeSearchPage())).toContain("acme/ledger");
  });

  it("Setup names the first workspace and pull request only to people who can open them", async () => {
    const o = acme.org.id;
    await system().insert(s.runs).values({ organizationId: o, workspaceId: theirs.id, blueprint: "implement-plan", model: "m", harness: "auto", status: "succeeded", createdBy: acme.admin.id, inputs: {}, prUrl: "https://github.com/acme/ledger/pull/4711", finishedAt: new Date() });
    const setup = async () => pageText(await SetupPage({ searchParams: p({}) }));
    await signInAs(rina);
    const text = await setup();
    lacksSecrets(text);
    expect(text).toContain("Draft pull request opened.");
    await signInAs(acme.admin);
    const all = await setup();
    expect(all).toContain("Ledger");
    expect(all).toContain("https://github.com/acme/ledger/pull/4711");
    // Before the first pull request, the starter task offers only their own workspaces.
    await system().delete(s.runs);
    await signInAs(rina);
    const start = await setup();
    lacksSecrets(start);
    expect(start).toContain("Shop");
  });

  it("Integrations lists the channels and projects of the person's own workspaces", async () => {
    const o = acme.org.id;
    process.env.GUSTWORK_SLACK_BOT_TOKEN = "xoxb-1";
    process.env.GUSTWORK_SLACK_SIGNING_SECRET = "s";
    process.env.GUSTWORK_LINEAR_API_KEY = "k";
    process.env.GUSTWORK_LINEAR_WEBHOOK_SECRET = "s";
    try {
      await system().insert(s.slackChannels).values([
        { organizationId: o, channelId: "C1", name: "ledger-oncall", workspaceId: theirs.id },
        { organizationId: o, channelId: "C2", name: "shop-oncall", workspaceId: mine.id },
      ]);
      await system().insert(s.trackerProjects).values([
        { organizationId: o, tracker: "linear", project: "LED", workspaceId: theirs.id },
        { organizationId: o, tracker: "linear", project: "SHP", workspaceId: mine.id },
      ]);
      await signInAs(rina);
      const text = await pageText(await IntegrationsPage());
      for (const own of ["shop-oncall", "SHP", "Shop"]) expect(text).toContain(own);
      expect(text).not.toContain("LED ");
      lacksSecrets(text);
      await signInAs(acme.admin);
      const all = await pageText(await IntegrationsPage());
      for (const each of ["ledger-oncall", "LED", "Ledger"]) expect(all).toContain(each);
    } finally {
      for (const k of ["GUSTWORK_SLACK_BOT_TOKEN", "GUSTWORK_SLACK_SIGNING_SECRET", "GUSTWORK_LINEAR_API_KEY", "GUSTWORK_LINEAR_WEBHOOK_SECRET"]) delete process.env[k];
    }
  });
});
