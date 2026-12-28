/**
 * gustwork#213: one change across several repositories. When a leg's run has opened its pull
 * requests, the worker starts the next repository's run and links the pull requests both ways.
 * Runs on PGlite (in process) with Gustwork's schema.
 */
import { asc, eq } from "drizzle-orm";
import { beforeEach, describe, expect, it } from "vitest";
import type { ChangeInput } from "@gustwork/core";
import { linkChange, relatedPullRequests, startNextLeg } from "../src/change";
import { messages, organizations, planVersions, plans, pullRequests, runEvents, runs, sessions, teamMembers, teams, users, workspaces } from "../src/schema";
import { migratedPglite, pgliteSystemDb } from "../src/testing";
import type { Db } from "../src/index";

const PLAN = "# Add a field\n\n## PR stack\n\n### PR 1 — Serve the field\n- Repository: acme/api\n\n### PR 2 — Read the field\n- Repository: acme/client\n";

describe("a change across repositories (Postgres)", () => {
  let db: Db;
  let ids: { ana: string; api: string; client: string; session: string; version: string };
  let change: ChangeInput;
  let first: typeof runs.$inferSelect;

  const pr = (run: { id: string; workspaceId: string }, repo: string, number: number, head: string, state: "open" | "closed" = "open") =>
    db.insert(pullRequests).values({ runId: run.id, workspaceId: run.workspaceId, repo, number, url: `https://github.test/${repo}/pull/${number}`, title: `Change ${repo}`, base: "main", head, state });
  const said = async () => (await db.select().from(messages).where(eq(messages.sessionId, ids.session)).orderBy(asc(messages.createdAt))).map((m) => m.content);
  const reload = async (id: string) => (await db.select().from(runs).where(eq(runs.id, id)))[0]!;

  beforeEach(async () => {
    db = pgliteSystemDb(await migratedPglite());
    const [org] = await db.insert(organizations).values({ name: "Test" }).returning();
    const [ana] = await db.insert(users).values({ organizationId: org!.id, name: "Ana", email: "ana@test.dev" }).returning();
    const [api] = await db.insert(workspaces).values({ name: "API", repo: "acme/api" }).returning();
    // Ana is a member: she opens the client workspace through its team.
    const [team] = await db.insert(teams).values({ organizationId: org!.id, name: "Client" }).returning();
    await db.insert(teamMembers).values({ teamId: team!.id, userId: ana!.id });
    const [client] = await db.insert(workspaces).values({ name: "Client", repo: "acme/client", baseBranch: "develop", teamId: team!.id }).returning();
    await db.update(workspaces).set({ linkedWorkspaces: [client!.id] }).where(eq(workspaces.id, api!.id));
    const [s] = await db.insert(sessions).values({ workspaceId: api!.id, title: "Add a field", createdBy: ana!.id }).returning();
    const [p] = await db.insert(plans).values({ sessionId: s!.id, title: "Add a field" }).returning();
    const [v] = await db.insert(planVersions).values({ planId: p!.id, version: 1, content: PLAN, createdBy: ana!.id }).returning();
    ids = { ana: ana!.id, api: api!.id, client: client!.id, session: s!.id, version: v!.id };
    change = {
      id: "c1",
      home: "acme/api",
      leg: 0,
      legs: [
        { workspaceId: api!.id, repo: "acme/api", steps: [1], branch: "gustwork/add-a-field-aaaaaa", branchPrefix: "gustwork/", environmentId: null },
        { workspaceId: client!.id, repo: "acme/client", steps: [2], branch: "gustwork/add-a-field-bbbbbb", branchPrefix: "gustwork/", environmentId: null },
      ],
    };
    [first] = (await db
      .insert(runs)
      .values({ workspaceId: api!.id, sessionId: s!.id, planVersionId: v!.id, blueprint: "implement-stack", inputs: { plan: PLAN, title: "Add the field", instructions: "Add a field", base: "release", change }, model: "m", harness: "auto", status: "succeeded", branch: change.legs[0]!.branch, branchPrefix: "gustwork/", createdBy: ana!.id })
      .returning()) as [typeof runs.$inferSelect];
    await pr(first, "acme/api", 12, `${change.legs[0]!.branch}/pr-1`);
  }, 60_000);

  it("starts the next repository's run in its own workspace, on its own branch and base", async () => {
    const started = await startNextLeg(db, first);
    expect(started).toEqual({ runId: expect.any(String), repo: "acme/client", waiting: null });
    const next = await reload(started!.runId);
    expect(next).toMatchObject({ workspaceId: ids.client, sessionId: ids.session, planVersionId: ids.version, blueprint: "implement-stack", status: "queued", branch: "gustwork/add-a-field-bbbbbb", branchPrefix: "gustwork/", createdBy: ids.ana, model: "m" });
    // The base picked at hand-off was the first repository's: the next one builds on its own workspace's.
    expect(next.inputs).toMatchObject({ plan: PLAN, title: "Add the field", base: "develop", change: { id: "c1", leg: 1 } });
    expect(await said()).toEqual(["Started on acme/client, repository 2 of 2 in this change across acme/api and acme/client, on `gustwork/add-a-field-bbbbbb`."]);
    expect(await relatedPullRequests(db, next)).toEqual([{ repo: "acme/api", number: 12, url: "https://github.test/acme/api/pull/12", title: "Change acme/api", branch: "gustwork/add-a-field-aaaaaa/pr-1" }]);
  });

  it("starts the plan's own repository on the base picked at hand-off when it comes second (gustwork#207)", async () => {
    const legs = change.legs.map((l, i) => (i === 1 ? { ...l, base: "release/2.4" } : l));
    await db.update(runs).set({ inputs: { ...first.inputs, change: { ...change, legs } } }).where(eq(runs.id, first.id));
    const started = await startNextLeg(db, await reload(first.id));
    expect((await reload(started!.runId)).inputs).toMatchObject({ base: "release/2.4" });
  });

  it("starts a leg once, and only after a run that succeeded", async () => {
    await startNextLeg(db, first);
    expect(await startNextLeg(db, first)).toBeNull();
    // A run that continued the first leg's stack (a question answered) and succeeded later: the leg is already there.
    const [again] = await db.insert(runs).values({ workspaceId: ids.api, sessionId: ids.session, blueprint: "implement-stack", inputs: first.inputs, model: "m", harness: "auto", status: "succeeded", branch: first.branch }).returning();
    expect(await startNextLeg(db, again!)).toBeNull();
    expect(await db.select().from(runs).where(eq(runs.workspaceId, ids.client))).toHaveLength(1);
  });

  it("starts nothing for a run that needs a person, the last leg, a restack, or a run outside a change", async () => {
    await db.update(runs).set({ status: "needs_human" }).where(eq(runs.id, first.id));
    expect(await startNextLeg(db, first)).toBeNull();
    await db.update(runs).set({ status: "succeeded" }).where(eq(runs.id, first.id));
    expect(await startNextLeg(db, { ...first, blueprint: "restack-stack" })).toBeNull();
    expect(await startNextLeg(db, { ...first, inputs: { plan: PLAN } })).toBeNull();
    expect(await startNextLeg(db, { ...first, inputs: { ...first.inputs, change: { ...change, leg: 1 } } })).toBeNull();
    expect(await db.select().from(runs).where(eq(runs.workspaceId, ids.client))).toEqual([]);
  });

  it("says so in the session when the next repository's workspace is gone", async () => {
    await db.delete(workspaces).where(eq(workspaces.id, ids.client));
    expect(await startNextLeg(db, first)).toBeNull();
    expect(await said()).toEqual(["Not started: the workspace on acme/client is gone, so the steps there (PR 2) were not handed off."]);
  });

  it("reads the person and the link again when the next repository starts", async () => {
    const none = async (why: string) => {
      expect(await startNextLeg(db, first)).toBeNull();
      expect((await said()).at(-1)).toBe(`Not started: ${why}, so the steps there (PR 2) were not handed off.`);
      expect(await db.select().from(runs).where(eq(runs.workspaceId, ids.client))).toEqual([]);
    };
    // An owner unlinked the client workspace while the API leg ran.
    await db.update(workspaces).set({ linkedWorkspaces: [] }).where(eq(workspaces.id, ids.api));
    await none("the workspace on acme/client is no longer linked to this one");
    await db.update(workspaces).set({ linkedWorkspaces: [ids.client] }).where(eq(workspaces.id, ids.api));
    // Ana may no longer hand off.
    await db.update(users).set({ role: "viewer" }).where(eq(users.id, ids.ana));
    await none("the person who handed this plan off can no longer hand off to agents");
    // Ana left the client workspace's team.
    await db.update(users).set({ role: "member" }).where(eq(users.id, ids.ana));
    const membership = await db.delete(teamMembers).where(eq(teamMembers.userId, ids.ana)).returning();
    await none("the person who handed this plan off can no longer open the workspace on acme/client");
    await db.insert(teamMembers).values(membership);
    // Ana was removed from the organization.
    await db.update(users).set({ status: "removed" }).where(eq(users.id, ids.ana));
    await none("the person who handed this plan off is no longer in the organization");
    await db.update(users).set({ status: "active" }).where(eq(users.id, ids.ana));
    expect(await startNextLeg(db, first)).toEqual({ runId: expect.any(String), repo: "acme/client", waiting: null });
  });

  it("starts nothing in a workspace on another code host: the pull requests are linked through one host (gustwork#212)", async () => {
    const host = (ws: { codeHost: string | null }) => ws.codeHost ?? "github";
    await db.update(workspaces).set({ codeHost: "gitlab" }).where(eq(workspaces.id, ids.client));
    expect(await startNextLeg(db, first, { host })).toBeNull();
    expect((await said()).at(-1)).toBe("Not started: the workspace on acme/client is on another code host than this one, so the steps there (PR 2) were not handed off.");
    expect(await db.select().from(runs).where(eq(runs.workspaceId, ids.client))).toEqual([]);
    // Pinned to the default host, or naming none: the same host.
    await db.update(workspaces).set({ codeHost: "github" }).where(eq(workspaces.id, ids.client));
    expect(await startNextLeg(db, first, { host })).toMatchObject({ repo: "acme/client" });
  });

  it("holds the next repository's run at its workspace's cap on open agent pull requests (gustwork#214)", async () => {
    await db.update(workspaces).set({ reviewCap: 1 }).where(eq(workspaces.id, ids.client));
    const [done] = await db.insert(runs).values({ workspaceId: ids.client, blueprint: "implement-plan", inputs: {}, model: "m", harness: "auto", status: "succeeded", branch: "gustwork/done" }).returning();
    await pr(done!, "acme/client", 3, "gustwork/done");
    const started = await startNextLeg(db, first);
    expect(started).toEqual({ runId: expect.any(String), repo: "acme/client", waiting: expect.stringMatching(/^Waiting for review capacity: 1 agent pull request is open/) });
    const next = await reload(started!.runId);
    expect(next).toMatchObject({ status: "queued", workspaceId: ids.client });
    expect(next.heldForReviewAt).not.toBeNull();
    const told = await said();
    expect(told).toHaveLength(2);
    expect(told).toContain("Handed off the steps in acme/client, repository 2 of 2 in this change across acme/api and acme/client, on `gustwork/add-a-field-bbbbbb`.");
    expect(told.some((m) => m.startsWith(started!.waiting!))).toBe(true);
    // The API workspace's own cap says nothing about the client leg.
    expect(await startNextLeg(db, first)).toBeNull();
  });

  it("takes the next repository's steps from the plan the finished run was given", async () => {
    // Version 2 added a step to each repository and was accepted on the first leg's stack: its run carries the new plan.
    const plan2 = `${PLAN}\n### PR 3 — Document the field\n- Repository: acme/api\n\n### PR 4 — Show the field\n- Repository: acme/client\n`;
    const [v2] = await db.insert(planVersions).values({ planId: (await db.select().from(plans))[0]!.id, version: 2, content: plan2, createdBy: ids.ana }).returning();
    const accepted = { ...change, legs: change.legs.map((l, i) => (i === 0 ? { ...l, steps: [1, 3] } : l)) };
    const [second] = await db
      .insert(runs)
      .values({ workspaceId: ids.api, sessionId: ids.session, planVersionId: v2!.id, blueprint: "implement-stack", inputs: { plan: plan2, instructions: "Add a field", change: accepted }, model: "m", harness: "auto", status: "succeeded", branch: first.branch, branchPrefix: "gustwork/", createdBy: ids.ana })
      .returning();
    const next = await reload((await startNextLeg(db, second!))!.runId);
    expect(next.planVersionId).toBe(v2!.id);
    expect((next.inputs.change as ChangeInput).legs.map((l) => l.steps)).toEqual([[1, 3], [2, 4]]);
  });

  it("comments on the earlier pull requests once, naming the ones the next leg opened", async () => {
    const started = await startNextLeg(db, first);
    const next = await reload(started!.runId);
    const posted: { repo: string; pr: number; body: string }[] = [];
    const forge = { kind: "github" as const, postReview: async (input: { repo: string; pr: number; body: string }) => void posted.push(input) };
    // Nothing opened yet: nothing to say.
    expect(await linkChange(db, next, forge)).toBe(0);
    await pr(next, "acme/client", 7, `${next.branch}/pr-2`);
    expect(await linkChange(db, next, forge)).toBe(1);
    expect(posted).toEqual([
      {
        repo: "acme/api",
        pr: 12,
        body: "Gustwork opened a related pull request for the same change across acme/api and acme/client:\n- [acme/client#7](https://github.test/acme/client/pull/7): Change acme/client",
      },
    ]);
    // The leg's stack is continued in a new run, which finishes again: the same pull request is not announced twice.
    const [again] = await db.insert(runs).values({ workspaceId: ids.client, sessionId: ids.session, blueprint: "implement-stack", inputs: next.inputs, model: "m", harness: "auto", status: "succeeded", branch: next.branch }).returning();
    expect(await linkChange(db, again!, forge)).toBe(0);
    expect(posted).toHaveLength(1);
    expect((await db.select().from(runEvents).where(eq(runEvents.runId, next.id))).map((e) => e.event)).toContainEqual({ type: "change.linked", prs: ["acme/client#7"], on: ["acme/api#12"] });
  });

  it("leaves out pull requests that were closed, and keeps going when the host refuses a comment", async () => {
    await pr(first, "acme/api", 13, `${change.legs[0]!.branch}/pr-9`, "closed");
    const next = await reload((await startNextLeg(db, first))!.runId);
    await pr(next, "acme/client", 7, `${next.branch}/pr-2`);
    const logged: string[] = [];
    const forge = { kind: "gitlab" as const, postReview: async () => Promise.reject(new Error("403 Forbidden")) };
    expect(await linkChange(db, next, forge, (m) => logged.push(m))).toBe(0);
    expect(logged).toEqual(["Couldn't link acme/api#12 to the related merge requests: 403 Forbidden"]);
  });
});
