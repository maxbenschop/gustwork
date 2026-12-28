/**
 * "Who can start work from GitHub issues" (gustwork#225): where a workspace, or the organization as
 * its default, asks for a linked Gustwork account, a label or `/gustwork` comment starts work only
 * for an active person who linked that GitHub account, may start work in the workspace and has a
 * role that allows the command; the run is theirs. Against the real schema (PGlite), through
 * `startFromIssue`, so the people, teams and roles are the real rows.
 */
import type { IssueTrigger } from "@gustwork/core";
import { asc, eq } from "drizzle-orm";
import { beforeEach, describe, expect, it, vi } from "vitest";

const state = vi.hoisted(() => ({
  enqueued: [] as string[],
  provider: "",
  /** The approvals the workspace's plans need. */
  required: 0,
  /** Pick the model, environment and budget by the real rules (lib/policy.ts, `autoReviewTarget`) instead of the first provider. */
  realAccess: false,
}));

vi.mock("server-only", () => ({}));
vi.mock("./db", async () => {
  const { migratedPglite, pgliteSystemDb } = await import("@gustwork/db/testing");
  return { db: pgliteSystemDb(await migratedPglite()) };
});
vi.mock("./queue", () => ({ enqueueRun: async (id: string) => void state.enqueued.push(id) }));
vi.mock("./redaction", () => ({ redaction: async () => ({ text: (s: string) => s, json: <T,>(v: T) => v }) }));
vi.mock("./approvals", () => ({ approvalState: async () => ({ status: { met: true } }), ruleInputs: async () => ({ rule: { required: state.required } }) }));
vi.mock("./branches", () => ({ runBranch: async (_ws: unknown, title: string) => ({ branch: `gustwork/${title.toLowerCase().replace(/\W+/g, "-")}`, branchPrefix: "gustwork/" }) }));
vi.mock("./policy", async (orig) => {
  const real = await orig<typeof import("./policy")>();
  return {
    ...real,
    budgetState: async () => (state.realAccess ? real.budgetState() : []),
    enabledProviders: async () => (state.realAccess ? real.enabledProviders() : []),
    teamAccess: async () => (state.realAccess ? real.teamAccess() : []),
  };
});
vi.mock("@gustwork/core", async (orig) => {
  const real = await orig<typeof import("@gustwork/core")>();
  return { ...real, autoReviewTarget: (input: Parameters<typeof real.autoReviewTarget>[0]) => (state.realAccess ? real.autoReviewTarget(input) : { providerId: state.provider, model: "m" }) };
});

const { auditEvents, budgets, environments, messages, organizations, planVersions, plans, providers, roles, runs, sessions, teamMembers, teams, users, workspaceGuests, workspaces } = await import("@gustwork/db");
const { db } = await import("./db");
const { startFromIssue } = await import("./issues");
const { sql } = await import("drizzle-orm");

/** sam's GitHub account, as GitHub numbers it. */
const SAM = 4242;

const trigger = (o: Partial<IssueTrigger> & { number?: number } = {}): IssueTrigger => ({
  command: "fix-flaky",
  issue: { tracker: "github", repo: "acme/api", number: o.number ?? 12, url: `https://github.com/acme/api/issues/${o.number ?? 12}`, title: "Checkout test is flaky", body: "Fails one run in ten." },
  sender: "sam",
  senderId: String(SAM),
  instructions: "",
  ...o,
});

let orgId: string;
let workspaceId: string;
let teamId: string;

beforeEach(async () => {
  await db.execute(sql`set session_replication_role = replica`);
  await db.execute(sql`truncate organizations cascade`);
  await db.execute(sql`set session_replication_role = origin`);
  state.enqueued = [];
  state.required = 0;
  state.realAccess = false;
  const [org] = await db.insert(organizations).values({ name: "Acme", baseUrl: "https://gustwork.acme.test", issueStarters: "linked" }).returning();
  orgId = org!.id;
  const [p] = await db.insert(providers).values({ name: "Anthropic", protocol: "anthropic", baseUrl: "https://api.anthropic.com", models: ["m"] } as typeof providers.$inferInsert).returning();
  state.provider = p!.id;
  const [team] = await db.insert(teams).values({ organizationId: orgId, name: "Payments" }).returning();
  teamId = team!.id;
  const [ws] = await db.insert(workspaces).values({ name: "API", repo: "acme/api", teamId }).returning();
  workspaceId = ws!.id;
});

/** A Gustwork person; `github` links that GitHub account, `inTeam` puts them in the workspace's team (or, given a team's id, in that team instead). */
async function person(o: { role?: string; github?: number | null; login?: string; inTeam?: boolean | string; status?: "active" | "removed" } = {}) {
  const [u] = await db
    .insert(users)
    .values({ organizationId: orgId, name: "Sam Okafor", email: `sam-${Math.random().toString(36).slice(2)}@acme.test`, role: o.role ?? "member", githubUserId: o.github === undefined ? SAM : o.github, githubLogin: o.login ?? null, status: o.status ?? "active" })
    .returning();
  if (o.inTeam !== false) await db.insert(teamMembers).values({ teamId: typeof o.inTeam === "string" ? o.inTeam : teamId, userId: u!.id });
  return u!;
}

const allRuns = () => db.select().from(runs).orderBy(asc(runs.createdAt));
const refusals = () => db.select().from(auditEvents).where(eq(auditEvents.action, "issue.start_refused")).orderBy(asc(auditEvents.createdAt), asc(auditEvents.id));
const nothingStarted = async () => {
  expect(await allRuns()).toEqual([]);
  expect(await db.select().from(messages)).toEqual([]);
  expect(state.enqueued).toEqual([]);
};

describe("starting work from a GitHub issue where a linked Gustwork account is required", { timeout: 60_000 }, () => {
  it("starts nothing for an organization member with no linked account, and tells them once how to link", async () => {
    const first = await startFromIssue(trigger());
    expect(first).toMatchObject({ ignored: "@sam can't start work here: no Gustwork account is linked to this GitHub account" });
    const reply = "reply" in first ? first.reply : undefined;
    expect(reply).toContain("@sam, Gustwork didn't start `fix-flaky`");
    expect(reply).toContain("https://gustwork.acme.test/account");
    await nothingStarted();

    // Asking again, on this issue or another, starts nothing either and gets no second reply.
    for (const again of [trigger(), trigger({ number: 13, command: "plan" })]) {
      const r = await startFromIssue(again);
      expect(r).toHaveProperty("ignored");
      expect(r).not.toHaveProperty("reply");
    }
    await nothingStarted();
    const log = await refusals();
    expect(log.map((e) => e.data.replied)).toEqual([true, false, false]);
    expect(log[0]).toMatchObject({ actorId: null, actorName: "GitHub @sam", targetId: "github:acme/api#12", data: { why: "not_linked", command: "fix-flaky", githubUserId: SAM, repo: "acme/api", workspaceId } });

    // Someone else is told too, and so is sam once a day has passed.
    expect(await startFromIssue(trigger({ sender: "kim", senderId: "777" }))).toHaveProperty("reply");
    const later = Date.now() + 25 * 3_600_000;
    const clock = vi.spyOn(Date, "now").mockReturnValue(later);
    expect(await startFromIssue(trigger())).toHaveProperty("reply");
    clock.mockRestore();
  });

  it("names the page without a link when Gustwork doesn't know its own address", async () => {
    await db.update(organizations).set({ baseUrl: null });
    vi.stubEnv("GUSTWORK_URL", "");
    const r = await startFromIssue(trigger());
    expect("reply" in r && r.reply).toContain("open Your account, choose **Link GitHub**");
    expect("reply" in r && r.reply).not.toContain("/account");
    // GUSTWORK_URL stands in for an organization that never set its address.
    vi.stubEnv("GUSTWORK_URL", "https://gustwork.example.test/");
    const other = await startFromIssue(trigger({ sender: "kim", senderId: "777" }));
    expect("reply" in other && other.reply).toContain("(https://gustwork.example.test/account)");
    vi.unstubAllEnvs();
  });

  it("goes by the account GitHub proved, never by a typed username", async () => {
    await person({ github: null, login: "sam" });
    expect(await startFromIssue(trigger())).toMatchObject({ ignored: expect.stringContaining("no Gustwork account is linked") });
    await nothingStarted();
  });

  it("starts nothing for a linked person who was removed from Gustwork, and doesn't say so on the issue", async () => {
    await person({ status: "removed" });
    const r = await startFromIssue(trigger());
    expect(r).toMatchObject({ ignored: expect.stringContaining("was removed") });
    expect("reply" in r && r.reply).toContain("Link GitHub");
    expect("reply" in r && r.reply).not.toContain("removed");
    await nothingStarted();
    expect((await refusals())[0]!.data).toMatchObject({ why: "removed" });
  });

  it("records a linked Member as the creator of their fix-flaky run", async () => {
    const sam = await person();
    const r = await startFromIssue(trigger());
    const [run] = await allRuns();
    expect(r).toMatchObject({ started: "fix-flaky", runId: run!.id });
    expect(run).toMatchObject({ blueprint: "fix-flaky-test", createdBy: sam.id, workspaceId });
    expect(state.enqueued).toEqual([run!.id]);
    const [asked] = await db.select().from(messages).where(eq(messages.role, "user"));
    expect(asked!.authorId).toBe(sam.id);
    // The audit log names the person, not "GitHub @sam".
    const [started] = await db.select().from(auditEvents).where(eq(auditEvents.action, "run.flaky_fix_started"));
    expect(started).toMatchObject({ actorId: sam.id, actorName: "Sam Okafor", actorKind: "person", data: { via: "github_issue", sender: "sam" } });
    expect(await refusals()).toEqual([]);
  });

  it("makes a linked person the author of a plan request, and the creator of its run", async () => {
    const sam = await person();
    const r = await startFromIssue(trigger({ command: "plan" }));
    expect(r).toMatchObject({ started: "plan" });
    const [run] = await allRuns();
    expect(run).toMatchObject({ blueprint: "plan", createdBy: sam.id });
    expect((await db.select().from(messages).where(eq(messages.role, "user")))[0]!.authorId).toBe(sam.id);
  });

  it("asks the linked person's role and workspace access, as Gustwork itself would", async () => {
    // A Viewer may not hand off, and fix-flaky pushes a branch with no plan and no approval.
    const viewer = await person({ role: "viewer" });
    const denied = await startFromIssue(trigger());
    expect(denied).toMatchObject({ ignored: expect.stringContaining("their Gustwork role doesn't allow this") });
    expect("reply" in denied && denied.reply).toContain("is linked, but it may not start this here");
    expect(await startFromIssue(trigger({ command: "plan" }))).toHaveProperty("ignored");
    await nothingStarted();

    // A Member outside the workspace's team can't open it.
    await db.delete(users).where(eq(users.id, viewer.id));
    await person({ inTeam: false });
    expect(await startFromIssue(trigger())).toMatchObject({ ignored: expect.stringContaining("can't start work in this workspace") });
    await nothingStarted();
    expect((await refusals()).map((e) => e.data.why)).toEqual(["no_permission", "no_permission", "no_access"]);
  });

  it("writes an ordinary plan for `/gustwork fix` from someone who may write plans but not hand off", async () => {
    // Plans need no approval here, so `fix` would go straight to a pull request: only for someone who may hand off.
    const [planner] = await db.insert(roles).values({ organizationId: orgId, name: "Planner", basedOn: "member", permissions: ["write_plans"] }).returning();
    const sam = await person({ role: planner!.id });
    expect(await startFromIssue(trigger({ command: "fix" }))).toMatchObject({ started: "fix" });
    const [run] = await allRuns();
    expect(run).toMatchObject({ blueprint: "plan", createdBy: sam.id });
    expect(run!.inputs.shortPath).toBeUndefined();
    expect(String(run!.inputs.question)).toMatch(/^Write a plan for this GitHub issue\./);
    expect(String(run!.inputs.notShortPath)).toBeTruthy();

    // A Member may hand off, so theirs is the short path.
    await db.delete(users).where(eq(users.id, sam.id));
    const member = await person();
    expect(await startFromIssue(trigger({ command: "fix", number: 15 }))).toMatchObject({ started: "fix" });
    const short = (await allRuns()).find((r) => r.createdBy === member.id);
    expect(short!.inputs).toMatchObject({ shortPath: { issueSender: "sam" } });
    expect(short!.inputs.notShortPath).toBeUndefined();
  });

  it("records a linked person as the creator of the run `/gustwork implement` hands the plan off to", async () => {
    const sam = await person();
    const issue = trigger().issue;
    const [s] = await db.insert(sessions).values({ workspaceId, title: "#12 Checkout test is flaky", issue, issueKey: "github:acme/api#12" }).returning();
    const [p] = await db.insert(plans).values({ sessionId: s!.id, title: "Steady the checkout test" }).returning();
    await db.insert(planVersions).values({ planId: p!.id, version: 1, content: "# Steady the checkout test" });
    const r = await startFromIssue(trigger({ command: "implement" }));
    const [run] = await allRuns();
    expect(r).toMatchObject({ started: "implement", runId: run!.id });
    expect(run).toMatchObject({ blueprint: "implement-stack", createdBy: sam.id });
    const [handedOff] = await db.select().from(auditEvents).where(eq(auditEvents.action, "plan.handed_off"));
    expect(handedOff).toMatchObject({ actorId: sam.id, actorName: "Sam Okafor" });

    // A Viewer's `implement` hands nothing off.
    await db.update(users).set({ role: "viewer" }).where(eq(users.id, sam.id));
    await db.update(runs).set({ status: "failed" }).where(eq(runs.id, run!.id));
    expect(await startFromIssue(trigger({ command: "implement" }))).toMatchObject({ ignored: expect.stringContaining("their Gustwork role doesn't allow this") });
    expect(await allRuns()).toHaveLength(1);
  });

  describe("for someone who works in the workspace through a guest team (gustwork#221)", () => {
    let guestTeamId: string;
    let guestProvider: string;
    let ownEnvironment: string;
    let guestEnvironment: string;

    /** Payments owns the workspace and Checkout is its guest; each team may use only its own provider and environment. */
    beforeEach(async () => {
      state.realAccess = true;
      const [p] = await db.insert(providers).values({ name: "Checkout's models", protocol: "anthropic", baseUrl: "https://api.anthropic.com", models: ["g"] } as typeof providers.$inferInsert).returning();
      guestProvider = p!.id;
      const [own, theirs] = await db
        .insert(environments)
        .values([
          { name: "Payments image", image: "payments:1", isDefault: true },
          { name: "Checkout image", image: "checkout:1" },
        ])
        .returning();
      ownEnvironment = own!.id;
      guestEnvironment = theirs!.id;
      await db.update(teams).set({ access: { models: [state.provider], environments: [ownEnvironment] } }).where(eq(teams.id, teamId));
      const [guest] = await db.insert(teams).values({ organizationId: orgId, name: "Checkout", access: { models: [guestProvider], environments: [guestEnvironment] } }).returning();
      guestTeamId = guest!.id;
      await db.insert(workspaceGuests).values({ workspaceId, teamId: guestTeamId, level: "hand_off" });
    });

    const usedUp = (team: string) => db.insert(budgets).values({ organizationId: orgId, scope: "team", teamId: team, amountUsd: 0, blocks: true });

    it("picks the model and environment the guest team may use, the team the run is billed to", async () => {
      const sam = await person({ inTeam: guestTeamId });
      expect(await startFromIssue(trigger())).toMatchObject({ started: "fix-flaky" });
      const [run] = await allRuns();
      // `team_id` is stamped by the database (the `runs_team` trigger); the worker checks that team's Access and bills it.
      expect(run).toMatchObject({ createdBy: sam.id, teamId: guestTeamId, providerId: guestProvider, model: "g", environmentId: guestEnvironment });

      // The same for a plan, whose run starts from the queued request, and for `fix` on the short path.
      expect(await startFromIssue(trigger({ command: "plan", number: 13 }))).toMatchObject({ started: "plan" });
      expect(await startFromIssue(trigger({ command: "fix", number: 14 }))).toMatchObject({ started: "fix" });
      const [, plan, fix] = await allRuns();
      expect(plan).toMatchObject({ blueprint: "plan", createdBy: sam.id, teamId: guestTeamId, providerId: guestProvider, model: "g" });
      expect(fix).toMatchObject({ createdBy: sam.id, teamId: guestTeamId, providerId: guestProvider, inputs: { shortPath: { environmentId: guestEnvironment } } });
    });

    it("keeps the workspace's team for one of its own members, and for a request nobody is behind", async () => {
      const sam = await person();
      expect(await startFromIssue(trigger())).toMatchObject({ started: "fix-flaky" });
      expect((await allRuns())[0]).toMatchObject({ createdBy: sam.id, teamId: null, providerId: state.provider, model: "m", environmentId: ownEnvironment });

      await db.update(organizations).set({ issueStarters: null });
      expect(await startFromIssue(trigger({ number: 13 }))).toMatchObject({ started: "fix-flaky" });
      expect((await allRuns())[1]).toMatchObject({ createdBy: null, teamId: null, providerId: state.provider, environmentId: ownEnvironment });
    });

    it("asks the guest team's budget, not the owning team's", async () => {
      await person({ inTeam: guestTeamId });
      // The owning team's budget is used up: the guest team pays, so the work starts.
      await usedUp(teamId);
      expect(await startFromIssue(trigger())).toMatchObject({ started: "fix-flaky" });
      // The guest team's is used up too: nothing more starts.
      await usedUp(guestTeamId);
      expect(await startFromIssue(trigger({ number: 13 }))).toMatchObject({ ignored: expect.stringContaining("Checkout") });
      expect(await allRuns()).toHaveLength(1);
    });

    it("asks the person's own budget, which the worker holds their run to (gustwork#224)", async () => {
      const sam = await person({ inTeam: guestTeamId });
      await db.insert(budgets).values({ organizationId: orgId, scope: "person", userId: sam.id, amountUsd: 0, blocks: true });
      expect(await startFromIssue(trigger())).toMatchObject({ ignored: expect.stringContaining("Sam Okafor") });
      await nothingStarted();
    });

    it("starts nothing, and says which team, when the guest team may use no model or no environment", async () => {
      await person({ inTeam: guestTeamId });
      await db.update(teams).set({ access: { models: [guestProvider], environments: [] } }).where(eq(teams.id, guestTeamId));
      expect(await startFromIssue(trigger())).toEqual({ ignored: "the guest team Checkout may not use any environment" });
      await db.update(teams).set({ access: { models: [], environments: [guestEnvironment] } }).where(eq(teams.id, guestTeamId));
      expect(await startFromIssue(trigger())).toEqual({ ignored: "the guest team Checkout may not use any enabled model" });
      await nothingStarted();
    });
  });

  it("starts nothing for a label an app added, and replies to nobody", async () => {
    const r = await startFromIssue(trigger({ sender: "labeler[bot]", senderId: undefined }));
    expect(r).toHaveProperty("ignored");
    expect(r).not.toHaveProperty("reply");
    await nothingStarted();
  });

  it("lets a workspace choose differently from the organization, either way", async () => {
    // The organization asks for a linked account; this workspace takes anyone GitHub trusts, as before.
    await db.update(workspaces).set({ issueStarters: "host" }).where(eq(workspaces.id, workspaceId));
    expect(await startFromIssue(trigger())).toMatchObject({ started: "fix-flaky" });
    expect((await allRuns())[0]).toMatchObject({ createdBy: null });

    // The organization doesn't; this workspace does.
    await db.update(organizations).set({ issueStarters: null });
    await db.update(workspaces).set({ issueStarters: "linked" }).where(eq(workspaces.id, workspaceId));
    expect(await startFromIssue(trigger({ number: 14 }))).toHaveProperty("ignored");
    expect(await allRuns()).toHaveLength(1);
  });

  it("changes nothing while no one asks for a linked account: a linked person's run still has no creator", async () => {
    await db.update(organizations).set({ issueStarters: null });
    await person();
    expect(await startFromIssue(trigger())).toMatchObject({ started: "fix-flaky" });
    expect((await allRuns())[0]).toMatchObject({ createdBy: null });
    expect(await refusals()).toEqual([]);
  });
});
