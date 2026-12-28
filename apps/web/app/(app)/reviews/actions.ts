"use server";

import { assertAllowed, checkWorkspaceWork } from "@gustwork/core";
import { pullRequests, requestReady, rerouteFrom, users } from "@gustwork/db";
import { eq } from "drizzle-orm";
import { revalidatePath } from "next/cache";
import { assertWorkspace, isUuid, workspacePeople } from "@/lib/access";
import { authorize } from "@/lib/auth";
import { hostTerms } from "@/lib/code-host";
import { db } from "@/lib/db";
import { enqueuePullRequestReady } from "@/lib/queue";
import { type ActionResult, attempt, UserError } from "@/lib/result";

/*
 * Review inbox actions. Taking part in review needs "Comment": the same people
 * who may comment on plans may be asked to review what agents built from them.
 * Each PR belongs to a workspace, and every action checks the person may open it.
 */

async function pullRequestFor(prId: string) {
  const [pr] = isUuid(prId) ? await db.select().from(pullRequests).where(eq(pullRequests.id, prId)) : [];
  if (!pr) throw new Error(`${(await hostTerms()).change} not found`);
  return pr;
}

/** Assigns a PR to someone who can open its workspace, or to yourself when the form names nobody. */
export async function assignReview(prId: string, fd: FormData) {
  return attempt(async () => {
    const actor = await authorize("comment");
    const pr = await pullRequestFor(prId);
    const ws = await assertWorkspace(actor, pr.workspaceId);
    const userId = String(fd.get("userId") ?? "") || actor.id;
    if (userId === pr.authorId) throw new Error("The person who handed the work off can't review it.");
    if (userId !== actor.id && !(await workspacePeople(ws)).some((p) => p.id === userId)) throw new Error("That person can't open this workspace.");
    await db.update(pullRequests).set({ reviewerId: userId, routing: { kind: "manual", by: actor.name }, snoozedUntil: null }).where(eq(pullRequests.id, pr.id));
    revalidatePath("/", "layout");
  });
}

/** Hides a PR from your own "Needs your review" until 9:00 tomorrow (server time). Only its reviewer may snooze it. */
export async function snoozeReview(prId: string) {
  return attempt(async () => {
    const actor = await authorize("comment");
    const pr = await pullRequestFor(prId);
    await assertWorkspace(actor, pr.workspaceId);
    if (pr.reviewerId !== actor.id) throw new Error("Only the reviewer can snooze this review.");
    const until = new Date();
    until.setDate(until.getDate() + 1);
    until.setHours(9, 0, 0, 0);
    await db.update(pullRequests).set({ snoozedUntil: until }).where(eq(pullRequests.id, pr.id));
    revalidatePath("/", "layout");
  });
}

/** How long "Mark ready for review" waits for the worker's answer before leaving the PR as "Marking ready…". */
const READY_WAIT_MS = 8_000;

/**
 * "Mark ready for review" on one agent pull request, from its stack step or the review inbox
 * (gustwork#204). It is the author's side of the hand-off, so it needs "Hand off to agents" and more
 * than a guest team's View access. The worker does it on the code host and writes the audit event;
 * this waits a few seconds for its answer so a refusal shows as an error here. Only this PR changes:
 * the rest of a stack stay drafts.
 */
export async function markReadyForReview(prId: string): Promise<ActionResult<{ pending: boolean }>> {
  return attempt(async () => {
    const actor = await authorize("hand_off");
    const pr = await pullRequestFor(prId);
    assertAllowed(checkWorkspaceWork(actor, await assertWorkspace(actor, pr.workspaceId)));
    const t = await hostTerms();
    if (pr.state === "merged" || pr.state === "closed") throw new UserError(`This ${t.change} is ${pr.state} on ${t.name}, so there is nothing to mark ready.`);
    if (pr.draft === false) throw new UserError(`This ${t.change} is already ready for review.`);
    if (await requestReady(db, pr.id, actor.id)) await enqueuePullRequestReady(pr.id);
    const deadline = Date.now() + READY_WAIT_MS;
    let now = pr;
    do {
      await new Promise((r) => setTimeout(r, 400));
      now = await pullRequestFor(prId);
    } while (now.readyRequestedAt && Date.now() < deadline);
    revalidatePath("/", "layout");
    if (now.readyError) throw new UserError(`${t.name} didn't mark it ready: ${now.readyError}`);
    return { pending: !!now.readyRequestedAt };
  });
}

const LOGIN = /^[A-Za-z0-9](?:[A-Za-z0-9-]{0,38})$/;

/**
 * Your own review settings: your GitHub username (matched against "@login" owners in
 * CODEOWNERS) and "Away until", which re-routes the reviews waiting on you.
 */
export async function saveReviewSettings(fd: FormData) {
  return attempt(async () => {
    const actor = await authorize("comment");
    const login = String(fd.get("githubLogin") ?? "").trim().replace(/^@/, "");
    if (login && !LOGIN.test(login)) throw new Error(`That isn't a valid ${(await hostTerms()).name} username.`);
    const awayRaw = String(fd.get("awayUntil") ?? "").trim();
    let awayUntil: Date | null = null;
    if (awayRaw) {
      if (!/^\d{4}-\d{2}-\d{2}$/.test(awayRaw)) throw new Error("That isn't a valid date.");
      awayUntil = new Date(`${awayRaw}T23:59:59`);
      if (Number.isNaN(awayUntil.getTime())) throw new Error("That isn't a valid date.");
      if (awayUntil.getTime() < Date.now()) awayUntil = null;
    }
    await db.update(users).set({ githubLogin: login || null, awayUntil }).where(eq(users.id, actor.id));
    if (awayUntil) await rerouteFrom(db, actor.id);
    revalidatePath("/", "layout");
  });
}
