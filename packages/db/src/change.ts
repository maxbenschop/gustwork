import { changeOf, check, codeHostTerms, parsePrStack, permissionLabel, relatedComment, repoList, stepsIn, type ChangeInput, type CodeHostKind, type Forge, type RelatedChange } from "@gustwork/core";
import { and, asc, eq, inArray, sql } from "drizzle-orm";
import { actorOf, mayOpenWorkspace } from "./access";
import type { Db } from "./index";
import { holdForReviewCap } from "./review-cap";
import { messages, pullRequests, runEvents, runs, sessions, workspaces } from "./schema";

/*
 * Database side of one change across several repositories (gustwork#213; the rules are in
 * @gustwork/core change.ts). The web app splits the plan into legs at hand-off and starts the
 * first one. When a leg's run has opened its pull requests, the worker calls `startNextLeg`, which
 * starts the next repository's run in its own workspace, and `linkChange`, which tells the pull
 * requests of the earlier legs about the new ones. Every run of a change carries the whole list
 * of legs in `inputs.change`, so a run that continues a stack (a question answered, a retry)
 * stays part of the change without anything else to keep in step.
 */

type Run = typeof runs.$inferSelect;

/** The runs of one leg of a change, oldest first: the one that started it and the ones that continued its stack. */
const legRuns = (db: Db, sessionId: string, change: ChangeInput, leg: number | "earlier") =>
  db
    .select({ id: runs.id, status: runs.status, workspaceId: runs.workspaceId })
    .from(runs)
    .where(
      and(
        eq(runs.sessionId, sessionId),
        sql`${runs.inputs}->'change'->>'id' = ${change.id}`,
        leg === "earlier" ? sql`(${runs.inputs}->'change'->>'leg')::int < ${change.leg}` : sql`(${runs.inputs}->'change'->>'leg')::int = ${leg}`,
      ),
    )
    .orderBy(asc(runs.createdAt));

/**
 * Why the next leg of a change may no longer start in `ws`, in words for the session, or null
 * when it may: the person who handed the plan off must still be in the organization, still be
 * able to open that workspace and to hand off, and the workspace must still be linked to the one
 * the plan was written in (the session's), and be on the same code host as it (`host` says which
 * one a workspace is on): the pull requests of one change are linked through one host.
 */
async function legRefusal(db: Db, run: Pick<Run, "sessionId" | "createdBy">, ws: { id: string; repo: string; codeHost: string | null }, host?: HostOf): Promise<string | null> {
  const [home] = await db
    .select({ id: workspaces.id, linkedWorkspaces: workspaces.linkedWorkspaces, codeHost: workspaces.codeHost })
    .from(sessions)
    .innerJoin(workspaces, eq(sessions.workspaceId, workspaces.id))
    .where(eq(sessions.id, run.sessionId!));
  if (!home) return "the workspace this plan was written in is gone";
  if (home.id !== ws.id && !(home.linkedWorkspaces ?? []).includes(ws.id)) return `the workspace on ${ws.repo} is no longer linked to this one`;
  if (host && host(home) !== host(ws)) return `the workspace on ${ws.repo} is on another code host than this one`;
  const who = "the person who handed this plan off";
  const actor = run.createdBy ? await actorOf(db, run.createdBy) : null;
  if (!actor) return `${who} is no longer in the organization`;
  if (!(await mayOpenWorkspace(db, actor, ws.id))) return `${who} can no longer open the workspace on ${ws.repo}`;
  if (!check(actor, "hand_off").allowed) return `${who} can no longer ${permissionLabel("hand_off").toLowerCase()}`;
  return null;
}

/** The code host a workspace is on (`workspaces.code_host`, null for the install's default), as the caller resolves it. */
export type HostOf = (ws: { codeHost: string | null }) => string;

/** A pull request of a change, with the branch it was opened from. */
export type ChangePullRequest = RelatedChange & { branch: string };

/** The pull requests the change's earlier legs opened and nobody closed, oldest first: what `run`'s own link to. */
export async function relatedPullRequests(db: Db, run: Pick<Run, "sessionId" | "inputs">): Promise<ChangePullRequest[]> {
  const change = changeOf(run.inputs);
  if (!change || !run.sessionId || change.leg === 0) return [];
  const earlier = await legRuns(db, run.sessionId, change, "earlier");
  if (!earlier.length) return [];
  const rows = await db
    .select({ repo: pullRequests.repo, number: pullRequests.number, url: pullRequests.url, title: pullRequests.title, branch: pullRequests.head, state: pullRequests.state })
    .from(pullRequests)
    .where(inArray(pullRequests.runId, earlier.map((r) => r.id)))
    .orderBy(asc(pullRequests.createdAt), asc(pullRequests.number));
  return rows.filter((r) => r.state !== "closed").map(({ state: _state, ...r }) => r);
}

/**
 * Starts the next leg of a change once `run`, a stack run that succeeded, has opened its pull
 * requests. Returns the new run for the caller to enqueue, or null when there is nothing to
 * start: no change, the last leg, or a leg somebody already started. The run row lock makes two
 * calls for one run start one leg. Like every other hand-off, the new run waits when its workspace
 * is at its cap on open agent pull requests (gustwork#214): `waiting` is then why, and the caller
 * enqueues it all the same.
 */
export async function startNextLeg(db: Db, run: Run, o: { host?: HostOf } = {}): Promise<{ runId: string; repo: string; waiting: string | null } | null> {
  const change = changeOf(run.inputs);
  if (!change || !run.sessionId || run.blueprint !== "implement-stack") return null;
  const next = change.legs[change.leg + 1];
  if (!next) return null;
  return db.transaction(async (tx) => {
    const [mine] = await tx.select({ status: runs.status }).from(runs).where(eq(runs.id, run.id)).for("update");
    if (mine?.status !== "succeeded") return null;
    const started = await legRuns(tx as unknown as Db, run.sessionId!, change, change.leg + 1);
    if (started.length) return null;
    // The workspace as it is now: its base branch may have changed since the hand-off, and it may be gone.
    const [ws] = await tx.select({ id: workspaces.id, repo: workspaces.repo, baseBranch: workspaces.baseBranch, codeHost: workspaces.codeHost }).from(workspaces).where(eq(workspaces.id, next.workspaceId));
    const repos = change.legs.map((l) => l.repo);
    const { plan, title, instructions } = run.inputs;
    // The steps as the plan this run was given has them: a newer version accepted on this leg's
    // stack may have added steps to the next repository, which the list stored at hand-off lacks.
    const planned = stepsIn(change, parsePrStack(typeof plan === "string" ? plan : ""), next.repo);
    const steps = planned.length ? planned : next.steps;
    const notStarted = async (why: string) => {
      await tx.insert(messages).values({
        sessionId: run.sessionId!,
        role: "assistant",
        kind: "event",
        content: `Not started: ${why}, so the steps there (${steps.map((n) => `PR ${n}`).join(", ")}) were not handed off.`,
        runId: run.id,
      });
      return null;
    };
    if (!ws) return notStarted(`the workspace on ${next.repo} is gone`);
    // The hand-off checked the person and the link; both may have changed while the earlier
    // repository was worked on. Read them as they are now, as a queued message is (HALL-9).
    const refused = await legRefusal(tx as unknown as Db, run, ws, o.host);
    if (refused) return notStarted(refused);
    const [created] = await tx
      .insert(runs)
      .values({
        workspaceId: ws.id,
        sessionId: run.sessionId,
        planVersionId: run.planVersionId,
        blueprint: "implement-stack",
        // Each repository's leg builds on its own workspace's base branch; a base picked at hand-off is for the plan's own repository, and is stored on its leg.
        inputs: { plan, title, instructions, base: next.base ?? ws.baseBranch, change: { ...change, leg: change.leg + 1, legs: change.legs.map((l, i) => (i === change.leg + 1 ? { ...l, steps } : l)) } },
        providerId: run.providerId,
        environmentId: next.environmentId,
        model: run.model,
        harness: run.harness,
        branch: next.branch,
        branchPrefix: next.branchPrefix,
        createdBy: run.createdBy,
      })
      .returning({ id: runs.id, organizationId: runs.organizationId, workspaceId: runs.workspaceId, sessionId: runs.sessionId });
    await tx.insert(runEvents).values({ runId: created!.id, event: { type: "change.leg", leg: change.leg + 1, of: change.legs.length, repo: ws.repo, after: run.id } });
    const where = `${ws.repo}, repository ${change.leg + 2} of ${change.legs.length} in this change across ${repoList(repos)}, on \`${next.branch}\``;
    const [said] = await tx
      .insert(messages)
      .values({ sessionId: run.sessionId!, role: "assistant", content: `Started on ${where}.`, runId: created!.id, authorId: run.createdBy })
      .returning({ id: messages.id });
    // Over the next workspace's (or its team's) cap on open agent pull requests (gustwork#214): the
    // leg is saved and waits like any hand-off there, and the session says why, after this message.
    const waiting = await holdForReviewCap(tx, created!);
    if (waiting) await tx.update(messages).set({ content: `Handed off the steps in ${where}.` }).where(eq(messages.id, said!.id));
    return { runId: created!.id, repo: ws.repo, waiting };
  });
}

/**
 * Links a change's pull requests both ways. A leg's own pull requests name the earlier ones in
 * their descriptions (the engine writes that); this posts one comment on each earlier pull
 * request naming the ones `run`'s leg opened. Each pull request is announced once, however often
 * the leg's stack is continued: what was announced is kept on the run (`change.linked`).
 * Returns how many pull requests got a comment. A host that refuses one is logged and skipped.
 */
export async function linkChange(db: Db, run: Pick<Run, "id" | "sessionId" | "inputs">, forge: Pick<Forge, "postReview" | "kind">, log: (message: string) => void = () => {}): Promise<number> {
  const change = changeOf(run.inputs);
  if (!change || !run.sessionId || change.leg === 0) return 0;
  const mine = await legRuns(db, run.sessionId, change, change.leg);
  const ids = [...new Set([run.id, ...mine.map((r) => r.id)])];
  const [opened, announced, earlier] = await Promise.all([
    db
      .select({ repo: pullRequests.repo, number: pullRequests.number, url: pullRequests.url, title: pullRequests.title, state: pullRequests.state })
      .from(pullRequests)
      .where(inArray(pullRequests.runId, ids))
      .orderBy(asc(pullRequests.createdAt), asc(pullRequests.number)),
    db
      .select({ event: runEvents.event })
      .from(runEvents)
      .where(and(inArray(runEvents.runId, ids), sql`${runEvents.event}->>'type' = 'change.linked'`)),
    relatedPullRequests(db, run),
  ]);
  const key = (p: { repo: string; number: number }) => `${p.repo}#${p.number}`;
  const done = new Set(announced.flatMap((a) => ((a.event as { prs?: unknown }).prs as string[] | undefined) ?? []));
  const fresh = opened.filter((p) => p.state !== "closed" && !done.has(key(p)));
  if (!fresh.length || !earlier.length) return 0;
  const words = codeHostTerms(forge.kind as CodeHostKind | undefined);
  const body = relatedComment(change.legs.map((l) => l.repo), fresh.map(({ state: _state, ...p }) => p), words);
  let posted = 0;
  for (const pr of earlier) {
    try {
      await forge.postReview({ repo: pr.repo, pr: pr.number, body });
      posted++;
    } catch (err) {
      log(`Couldn't link ${key(pr)} to the related ${words.changes}: ${err instanceof Error ? err.message : String(err)}`);
    }
  }
  // Recorded even when a host refused a comment: the next run of the leg must not post the rest twice.
  await db.insert(runEvents).values({ runId: run.id, event: { type: "change.linked", prs: fresh.map(key), on: earlier.map(key) } });
  return posted;
}

/** The workspaces linked to `ws` that still exist, by name: where a plan written in `ws` may also have steps. */
export async function linkedWorkspacesOf(db: Db, ws: { id: string; linkedWorkspaces: string[] }) {
  const ids = (ws.linkedWorkspaces ?? []).filter((id) => id !== ws.id);
  if (!ids.length) return [];
  return db.select().from(workspaces).where(inArray(workspaces.id, ids)).orderBy(asc(workspaces.name));
}
