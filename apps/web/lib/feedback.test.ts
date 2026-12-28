/**
 * `/gustwork fix` on a pull request an agent opened, and "Address feedback" on a stack step
 * (#180), against the real schema (PGlite): one run starts, a second request waits in the queue,
 * the rounds per pull request are capped, and a comment from someone who may not push is ignored
 * and recorded in the audit log.
 */
import { ADDRESS_BLUEPRINT, addressLimitReason, PermissionUnknown, resolveRole, type FixTrigger } from "@gustwork/core";
import { and, asc, eq } from "drizzle-orm";
import { beforeEach, describe, expect, it, vi } from "vitest";

const state = vi.hoisted(() => ({ enqueued: [] as string[], models: ["m"] as string[], provider: "" }));

vi.mock("server-only", () => ({}));
vi.mock("./db", async () => {
  const { migratedPglite, pgliteSystemDb } = await import("@gustwork/db/testing");
  return { db: pgliteSystemDb(await migratedPglite()) };
});
vi.mock("./queue", () => ({ enqueueRun: async (id: string) => void state.enqueued.push(id) }));
vi.mock("./redaction", () => ({ redaction: async () => ({ text: (s: string) => s.replaceAll("hunter2", "[redacted]"), json: <T,>(v: T) => v }) }));
vi.mock("./policy", () => ({
  enabledProviders: async () => [{ id: state.provider, unitId: null, models: state.models }],
  teamAccess: async () => [],
  budgetState: async () => [],
  runTarget: async (_a: unknown, _ws: unknown, m: { providerId: string | null; model: string }) => ({ providerId: m.providerId, model: m.model }),
}));
vi.mock("./access", () => ({
  assertWorkspace: async (_actor: unknown, id: string) => (await db.select().from(workspaces).where(eq(workspaces.id, id)))[0],
  workspaceOfRun: async (runId: string) => (await db.select({ id: runs.workspaceId }).from(runs).where(eq(runs.id, runId)))[0]?.id ?? null,
}));
vi.mock("./audit", () => ({
  audit: async (who: { organizationId: string; id: string; name: string }, input: Parameters<typeof auditEvent>[0], tx: typeof db) => {
    await tx.insert(auditEvents).values(auditEvent(input, { organizationId: who.organizationId, actor: { id: who.id, name: who.name, kind: "person" }, source: "web" }));
  },
}));

const { auditEvent } = await import("@gustwork/core");
const { auditEvents, messages, organizations, providers, pullRequests, runs, sessions, stackItems, teamMembers, teams, users, workspaces } = await import("@gustwork/db");
const { db } = await import("./db");
type FixForge = import("./feedback").FixForge;
const { addressFeedbackFor, fixFromComment } = await import("./feedback");
const { sql } = await import("drizzle-orm");

let org: string;
let workspaceId: string;
let sessionId: string;
let stackRun: string;
let ana: { id: string; name: string; email: string; organizationId: string; role: ReturnType<typeof resolveRole>; teams: string[]; leads: string[] };

beforeEach(async () => {
  await db.execute(sql`set session_replication_role = replica`);
  await db.execute(sql`truncate organizations cascade`);
  await db.execute(sql`set session_replication_role = origin`);
  state.enqueued = [];
  state.models = ["m"];
  const [o] = await db.insert(organizations).values({ name: "Acme" }).returning();
  org = o!.id;
  const [u] = await db.insert(users).values({ organizationId: org, name: "Ana", email: "ana@acme.com" }).returning();
  ana = { id: u!.id, name: "Ana", email: "ana@acme.com", organizationId: org, role: resolveRole("member"), teams: [], leads: [] };
  const [p] = await db.insert(providers).values({ name: "Anthropic", protocol: "anthropic", baseUrl: "https://api.anthropic.com", models: ["m"] } as typeof providers.$inferInsert).returning();
  state.provider = p!.id;
  // Ana is in the team that owns the workspace: her queued request still goes out when it is dispatched.
  const [team] = await db.insert(teams).values({ organizationId: org, name: "API" }).returning();
  await db.insert(teamMembers).values({ organizationId: org, teamId: team!.id, userId: u!.id });
  const [ws] = await db.insert(workspaces).values({ name: "API", repo: "acme/api", teamId: team!.id }).returning();
  workspaceId = ws!.id;
  const [s] = await db.insert(sessions).values({ workspaceId, title: "Refunds", createdBy: ana.id }).returning();
  sessionId = s!.id;
  const [r] = await db
    .insert(runs)
    .values({ workspaceId, sessionId, blueprint: "implement-stack", status: "succeeded", inputs: {}, providerId: p!.id, model: "m", harness: "auto", branch: "gustwork/refunds-abc", createdBy: ana.id, finishedAt: new Date() })
    .returning();
  stackRun = r!.id;
  await db.insert(stackItems).values({ runId: stackRun, position: 1, number: 1, title: "Add the refund table", branch: "gustwork/refunds-abc/pr-1", state: "changes_requested", prNumber: 12, prUrl: "https://github.com/acme/api/pull/12" });
  await db.insert(pullRequests).values({ runId: stackRun, workspaceId, repo: "acme/api", number: 12, url: "https://github.com/acme/api/pull/12", title: "Add the refund table", base: "main", head: "gustwork/refunds-abc/pr-1", state: "changes_requested" });
});

const trigger = (over: Partial<FixTrigger> = {}): FixTrigger => ({ repo: "acme/api", pr: 12, sender: "sam", instructions: "", ...over });
const yes = async () => true;
const no = async () => false;
const addressRuns = () => db.select().from(runs).where(eq(runs.blueprint, ADDRESS_BLUEPRINT)).orderBy(asc(runs.createdAt));
const waiting = () => db.select().from(messages).where(and(eq(messages.sessionId, sessionId), eq(messages.status, "queued")));
const audits = async () => (await db.select().from(auditEvents).orderBy(asc(auditEvents.createdAt))).map((e) => ({ action: e.action, actor: e.actorName, kind: e.actorKind, reason: e.data.reason }));
const step = async () => (await db.select().from(stackItems).where(eq(stackItems.runId, stackRun)))[0]!;
const finish = (id: string) => db.update(runs).set({ status: "succeeded", finishedAt: new Date() }).where(eq(runs.id, id));

describe("/gustwork fix on an agent's pull request", { timeout: 60_000 }, () => {
  it("starts one run on the pull request's branch, with the model of the run that opened it", async () => {
    const result = await fixFromComment(trigger({ instructions: "keep the old column, token hunter2" }), "GitHub", yes);
    const [run] = await addressRuns();
    expect(result).toEqual({ started: "address-feedback", runId: run!.id, sessionId });
    expect(run).toMatchObject({ status: "queued", branch: "gustwork/refunds-abc/pr-1", createdBy: null, model: "m", inputs: { prNumber: 12, instructions: "keep the old column, token [redacted]" } });
    expect(state.enqueued).toEqual([run!.id]);
    const [m] = await db.select().from(messages).where(and(eq(messages.sessionId, sessionId), eq(messages.role, "user")));
    expect(m!.content).toBe("@sam asked on #12 to address the review feedback: keep the old column, token [redacted]");
    expect(await audits()).toEqual([{ action: "run.feedback_requested", actor: "GitHub @sam", kind: "system", reason: undefined }]);
  });

  it("makes a second comment wait in the queue while the first run works", async () => {
    const first = await fixFromComment(trigger(), "GitHub", yes);
    const second = await fixFromComment(trigger({ sender: "kim" }), "GitHub", yes);
    expect(second).toEqual({ started: "address-feedback", runId: null, sessionId });
    expect(await addressRuns()).toHaveLength(1);
    expect((await waiting()).map((m) => m.content)).toEqual(["@kim asked on #12 to address the review feedback."]);
    expect("runId" in first && first.runId).toBeTruthy();
  });

  it("ignores a comment from someone who may not push, and records it", async () => {
    expect(await fixFromComment(trigger({ sender: "mallory" }), "GitHub", no)).toEqual({ ignored: "@mallory may not push to acme/api" });
    expect(await addressRuns()).toHaveLength(0);
    expect(await waiting()).toHaveLength(0);
    expect(await audits()).toEqual([{ action: "run.feedback_refused", actor: "GitHub @mallory", kind: "system", reason: "@mallory may not push to acme/api" }]);
  });

  it("treats a code host that won't answer as no", async () => {
    expect(await fixFromComment(trigger(), "GitHub", () => Promise.reject(new Error("502")))).toEqual({ ignored: "@sam may not push to acme/api" });
    expect(await addressRuns()).toHaveLength(0);
  });

  it("doesn't take a code host that couldn't say for a no: nothing is refused or recorded (gustwork#464)", async () => {
    await expect(fixFromComment(trigger(), "GitHub", () => Promise.reject(new PermissionUnknown("GitHub answered 502")))).rejects.toThrow(PermissionUnknown);
    expect(await addressRuns()).toHaveLength(0);
    expect(await audits()).toEqual([]);
  });

  it("ignores a pull request Gustwork did not open, without asking the code host", async () => {
    const asked = vi.fn(yes);
    expect(await fixFromComment(trigger({ pr: 99 }), "GitHub", asked)).toEqual({ ignored: "acme/api#99 was not opened by a Gustwork agent" });
    expect(asked).not.toHaveBeenCalled();
    expect(await audits()).toEqual([]);
  });

  it("finds the pull request whatever the case of the repository's name", async () => {
    expect(await fixFromComment(trigger({ repo: "Acme/API" }), "GitHub", yes)).toMatchObject({ started: "address-feedback" });
  });

  it("stops after the limit of rounds: the step needs a person, with the reason", async () => {
    for (let i = 0; i < 2; i++) {
      const r = await fixFromComment(trigger(), "GitHub", yes);
      await finish((r as { runId: string }).runId);
    }
    const reason = addressLimitReason(2);
    expect(await fixFromComment(trigger(), "GitHub", yes)).toEqual({ ignored: reason });
    expect(await addressRuns()).toHaveLength(2);
    expect(await step()).toMatchObject({ state: "needs_you", detail: reason });
    expect((await audits()).at(-1)).toMatchObject({ action: "run.feedback_limit", reason });
  });

  it("starts nothing on a merged pull request, or when no model may be used", async () => {
    state.models = [];
    expect(await fixFromComment(trigger(), "GitHub", yes)).toEqual({ ignored: "no model is enabled (add one under Admin → Models)" });
    state.models = ["m"];
    await db.update(pullRequests).set({ state: "merged" });
    expect(await fixFromComment(trigger(), "GitHub", yes)).toEqual({ ignored: "the pull request is merged" });
    expect(await addressRuns()).toHaveLength(0);
  });
});

describe("answering a /gustwork fix comment on the pull request", { timeout: 60_000 }, () => {
  const comment = (id: string) => ({ comment: { id, thread: `comment:${id}` } });
  /** A host that records what it was asked to say. `reactions`: whether it has them, or refuses them. */
  function host(reactions: "yes" | "none" | "refused" = "yes") {
    const said: string[] = [];
    const forge: FixForge = {
      ...(reactions === "none"
        ? {}
        : {
            acknowledgeComment: async ({ comment }) => {
              if (reactions === "refused") throw new Error("403");
              said.push(`eyes ${comment}`);
            },
          }),
      replyToReviewThread: async ({ thread, body }) => void said.push(`${thread}: ${body.split("\n")[0]}`),
    };
    return { said, forge: async () => forge };
  }
  const ask = (h: ReturnType<typeof host>, id: string, may: () => Promise<boolean | null> = yes, over: Partial<FixTrigger> = {}) => fixFromComment(trigger({ ...comment(id), ...over }), "GitHub", may, undefined, h.forge);

  it("reacts when the run starts, replies when it waits, and keeps the comment on the run", async () => {
    await db.update(organizations).set({ baseUrl: "https://gustwork.acme.com" });
    const h = host();
    await ask(h, "1");
    await ask(h, "2");
    expect(h.said[0]).toBe("eyes 1");
    expect(h.said[1]).toMatch(/^comment:2: Queued: the agent is finishing something else/);
    expect(h.said[1]).toContain(`https://gustwork.acme.com/w/${workspaceId}/s/${sessionId}`);
    expect(h.said).toHaveLength(2);
    expect((await addressRuns())[0]!.inputs).toMatchObject({ fixComment: { id: "1", thread: "comment:1" } });
    expect((await waiting())[0]!.meta.queued!.address!.comment).toEqual({ id: "2", thread: "comment:2" });
  });

  it.each(["none", "refused"] as const)("replies instead when reactions are %s", async (reactions) => {
    const h = host(reactions);
    await ask(h, "1");
    expect(h.said).toEqual([expect.stringMatching(/^comment:1: Picked up\./)]);
  });

  it("tells someone who may not push once, and records every refusal", async () => {
    const h = host();
    await ask(h, "1", no, { sender: "mallory" });
    await ask(h, "2", no, { sender: "mallory" });
    expect(h.said).toEqual([expect.stringMatching(/^comment:1: Not started: `\/gustwork fix` needs push access/)]);
    expect(await audits()).toHaveLength(2);
    await ask(h, "3", no, { sender: "sam" });
    expect(h.said).toHaveLength(2);
  });

  it("says what to do instead where the host never says who may push, and starts nothing (gustwork#393)", async () => {
    const h = host();
    const unknown = async () => null;
    expect(await fixFromComment(trigger(comment("1")), "Bitbucket", unknown, undefined, h.forge)).toEqual({ ignored: "Bitbucket doesn't say whether @sam may push to acme/api" });
    await fixFromComment(trigger(comment("2")), "Bitbucket", unknown, undefined, h.forge);
    expect(h.said).toEqual([expect.stringMatching(/^comment:1: Not started: Bitbucket doesn't tell Gustwork who may push .* Choose “Address feedback” next to this pull request in Gustwork instead\.$/)]);
    expect(await addressRuns()).toHaveLength(0);
    expect(await waiting()).toHaveLength(0);
    expect((await audits()).map((a) => a.action)).toEqual(["run.feedback_refused", "run.feedback_refused"]);
  });

  it("tells commenters the host gives no name for once too", async () => {
    const h = host();
    await ask(h, "1", no, { sender: "" });
    await ask(h, "2", no, { sender: "" });
    expect(h.said).toEqual([expect.stringMatching(/^comment:1: Not started:/)]);
    expect(await audits()).toHaveLength(2);
  });

  it("says why when the limit is reached, and keeps policy reasons out of the reply", async () => {
    const h = host();
    for (const id of ["1", "2"]) await finish(((await ask(h, id)) as { runId: string }).runId);
    await ask(h, "3");
    expect(h.said.at(-1)).toContain(`comment:3: Not started: ${addressLimitReason(2)}`);
    state.models = [];
    await ask(h, "4");
    expect(h.said.at(-1)).toContain("comment:4: Not started: Gustwork can't run an agent for this workspace right now.");
    expect(h.said.at(-1)).not.toContain("no model");
  });

  it("starts the run even when the host takes no answer, and says nothing on other pull requests", async () => {
    const broken = async () => Promise.reject(new Error("502"));
    expect(await fixFromComment(trigger(comment("1")), "GitHub", yes, undefined, broken)).toMatchObject({ started: "address-feedback" });
    const h = host();
    await ask(h, "2", no, { pr: 99 });
    expect(h.said).toEqual([]);
  });
});

describe("Address feedback on a stack step", { timeout: 60_000 }, () => {
  it("queues the request as the person who asked, and records it", async () => {
    expect(await addressFeedbackFor(ana, stackRun, 1)).toEqual({ sessionId, workspaceId });
    const [run] = await addressRuns();
    expect(run).toMatchObject({ branch: "gustwork/refunds-abc/pr-1", createdBy: ana.id, inputs: { prNumber: 12 } });
    expect(await audits()).toEqual([{ action: "run.feedback_requested", actor: "Ana", kind: "person", reason: undefined }]);
  });

  it("refuses a step whose pull request isn't in review", async () => {
    await db.update(stackItems).set({ state: "merged" });
    await expect(addressFeedbackFor(ana, stackRun, 1)).rejects.toThrow("Feedback can be addressed once the step's pull request is open and in review.");
    await expect(addressFeedbackFor(ana, stackRun, 7)).rejects.toThrow("This step has no pull request to address feedback on.");
  });

  it("says so when the limit is reached", async () => {
    for (let i = 0; i < 2; i++) {
      await addressFeedbackFor(ana, stackRun, 1);
      await db.update(runs).set({ status: "succeeded", finishedAt: new Date() }).where(eq(runs.blueprint, ADDRESS_BLUEPRINT));
      await db.update(stackItems).set({ state: "in_review", detail: null });
    }
    await expect(addressFeedbackFor(ana, stackRun, 1)).rejects.toThrow(`${addressLimitReason(2)} The step is marked “Needs you”.`);
    expect((await step()).state).toBe("needs_you");
  });
});
