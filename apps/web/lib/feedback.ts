import "server-only";
import { normalizeBaseUrl } from "@gustwork/auth";
import { ADDRESS_BLUEPRINT, ADDRESS_ROUNDS, auditEvent, autoReviewTarget, FIX_REPLIES, parseFixCommand, PermissionUnknown, SYSTEM_ACTOR, type AuditInput, type FixTrigger, type Forge } from "@gustwork/core";
import { auditEvents, onCodeHost, organizations, pullRequests, queueAddress, runs, stackItems, workspaces, type AddressOutcome, type HostScope } from "@gustwork/db";
import { and, desc, eq, gt, sql } from "drizzle-orm";
import { assertWorkspace, workspaceOfRun } from "./access";
import { audit } from "./audit";
import type { CurrentUser } from "./auth";
import { db } from "./db";
import { budgetState, enabledProviders, runTarget, teamAccess } from "./policy";
import { redaction } from "./redaction";
import { startNextTurn } from "./work";

/*
 * Asking the agent to address the review feedback on a pull request it opened (#180,
 * docs/architecture.md "Review feedback"). Two ways in: "Address feedback" on a step of a stack,
 * and a `/gustwork fix` comment on the pull request. Both become a queued message in the pull
 * request's session, so the request shows there with who asked and takes its turn like any message.
 */

/** Steps whose pull request is open and in people's hands: the ones feedback can be addressed on. */
export const ADDRESSABLE_STATES: readonly string[] = ["in_review", "changes_requested", "approved"];

/** Rounds allowed per pull request: GUSTWORK_ADDRESS_ROUNDS, or 2. */
function maxRounds() {
  const n = Number(process.env.GUSTWORK_ADDRESS_ROUNDS);
  return Number.isInteger(n) && n > 0 && n <= 20 ? n : ADDRESS_ROUNDS;
}

const BUSY = "An agent is still working on this stack. Wait for it to stop first.";

/** "Address feedback" on a step of a stack. Throws what the person should read when it can't start. */
export async function addressFeedbackFor(actor: CurrentUser, runId: string, position: number): Promise<{ sessionId: string; workspaceId: string }> {
  const ws = await assertWorkspace(actor, await workspaceOfRun(runId));
  const [found] = await db
    .select({ run: runs, step: stackItems })
    .from(stackItems)
    .innerJoin(runs, eq(stackItems.runId, runs.id))
    .where(and(eq(runs.id, runId), eq(stackItems.position, position)));
  if (!found?.step.prNumber || !found.run.sessionId) throw new Error("This step has no pull request to address feedback on.");
  const { run, step } = found;
  if (!ADDRESSABLE_STATES.includes(step.state)) throw new Error("Feedback can be addressed once the step's pull request is open and in review.");
  const target = await runTarget(actor, ws, { providerId: run.providerId, model: run.model }, run.environmentId);
  const pr = step.prNumber!;
  const sessionId = run.sessionId!;
  const outcome = await queueAddress(db, {
    workspaceId: ws.id,
    sessionId,
    pr,
    branch: step.branch,
    authorId: actor.id,
    content: `Address the review feedback on #${pr}, “${step.title}”.`,
    instructions: "",
    providerId: target.providerId,
    model: target.model,
    environmentId: run.environmentId,
    maxRounds: maxRounds(),
    record: async (tx, o) => {
      if ("busy" in o) return;
      await audit(actor, event(o, { pr, title: step.title, repo: ws.repo }, { workspaceId: ws.id, sessionId, via: "web" }), tx);
    },
  });
  await startNextTurn(sessionId);
  if ("busy" in outcome) throw new Error(BUSY);
  if ("limit" in outcome) throw new Error(`${outcome.reason} The step is marked “Needs you”.`);
  return { sessionId, workspaceId: ws.id };
}

function event(o: AddressOutcome, pr: { pr: number; title: string; repo: string }, data: Record<string, unknown>): AuditInput {
  const target = { type: "pull_request", id: `${pr.repo}#${pr.pr}`, name: `${pr.repo}#${pr.pr}` };
  if (o.queued) return { action: "run.feedback_requested", target, data: { ...data, round: o.round } };
  return { action: "run.feedback_limit", target, data: { ...data, reason: "limit" in o ? o.reason : "" } };
}

export type FixResult = { started: string; runId: string | null; sessionId: string } | { ignored: string };

/** What answering a `/gustwork fix` comment takes from a code host. */
export type FixForge = Pick<Forge, "acknowledgeComment" | "replyToReviewThread">;

/** Someone who may not push is told so once per pull request in this many hours, so they can't have Gustwork fill it with replies. */
const REFUSAL_REPLY_HOURS = 24;

/** The session a comment's run shows in, at the address people reach Gustwork by. Undefined when none is configured. */
async function sessionUrl(ws: { id: string; organizationId: string }, sessionId: string | null): Promise<string | undefined> {
  const [org] = await db.select({ baseUrl: organizations.baseUrl }).from(organizations).where(eq(organizations.id, ws.organizationId));
  const base = org?.baseUrl ?? (process.env.GUSTWORK_URL ? normalizeBaseUrl(process.env.GUSTWORK_URL) : null);
  return base && sessionId ? `${base.replace(/\/+$/, "")}/w/${ws.id}/s/${sessionId}` : undefined;
}

/**
 * A `/gustwork fix` comment on a pull request. The webhook route has checked the delivery's
 * signature; `mayFix` asks the code host whether the commenter may push to the repository, and is
 * only called for a pull request an agent opened. A comment from someone who may not starts
 * nothing, and is recorded in the audit log. The same goes where `mayFix` is null, because the host
 * won't say (Bitbucket Cloud, gustwork#393): only the reply differs.
 *
 * The comment is answered on the pull request through `forge` (gustwork#321): a reaction or a short
 * reply when it is picked up, and why when it is not. The worker posts the result when the run ends
 * (apps/worker/src/fix-report.ts). An answer the host refuses changes nothing else.
 *
 * Nobody is signed in, so the run has no `createdBy`: it uses the model and environment of the run
 * that opened the pull request, while the workspace's team may still use and pay for them.
 */
export async function fixFromComment(t: FixTrigger, host: string, mayFix: () => Promise<boolean | null>, scope?: HostScope, forge?: () => Promise<FixForge | null>): Promise<FixResult> {
  const [found] = await db
    .select({ pr: pullRequests, run: runs, ws: workspaces })
    .from(pullRequests)
    .innerJoin(runs, eq(pullRequests.runId, runs.id))
    .innerJoin(workspaces, eq(pullRequests.workspaceId, workspaces.id))
    // Only on the host the comment came from (gustwork#212).
    .where(and(sql`lower(${pullRequests.repo}) = ${t.repo.toLowerCase()}`, eq(pullRequests.number, t.pr), scope ? onCodeHost(scope) : undefined))
    .orderBy(desc(pullRequests.createdAt))
    .limit(1);
  // Recorded only for pull requests Gustwork opened: anything else is not its business.
  if (!found || found.run.blueprint === "review-pr") return { ignored: `${t.repo}#${t.pr} was not opened by a Gustwork agent` };
  const { pr, run, ws } = found;
  const sender = t.sender ? (host === "Azure DevOps" ? t.sender : `@${t.sender}`) : "Someone";
  const who = { organizationId: ws.organizationId, actor: { ...SYSTEM_ACTOR, name: `${host} ${sender}` }, source: "system" as const };
  const about = { pr: pr.number, title: pr.title, repo: pr.repo };
  const data = { workspaceId: ws.id, sessionId: run.sessionId, via: "comment", sender: t.sender || null, url: pr.url };
  const target = { type: "pull_request", id: `${pr.repo}#${pr.number}`, name: `${pr.repo}#${pr.number}` };
  const url = await sessionUrl(ws, run.sessionId);
  /** Says something about the comment on the pull request. Never throws. */
  const answer = async (body: string, opts: { react?: boolean } = {}) => {
    if (!t.comment || !forge) return;
    try {
      const host = await forge();
      if (!host) return;
      if (opts.react && host.acknowledgeComment) {
        const reacted = await host.acknowledgeComment({ repo: pr.repo, pr: pr.number, comment: t.comment.id }).then(() => true, () => false);
        if (reacted) return;
      }
      await host.replyToReviewThread({ repo: pr.repo, pr: pr.number, thread: t.comment.thread, body });
    } catch (err) {
      console.error(`[feedback] could not answer the comment on ${target.id}`, err);
    }
  };
  const refuse = async (reason: string, reply: string): Promise<FixResult> => {
    await db.insert(auditEvents).values(auditEvent({ action: "run.feedback_refused", target, data: { ...data, reason } }, who));
    await answer(reply);
    return { ignored: reason };
  };

  const may = await mayFix().catch((err: unknown) => {
    if (err instanceof PermissionUnknown) throw err;
    return false;
  });
  if (!may) {
    const reason = may === null ? `${host} doesn't say whether ${sender} may push to ${pr.repo}` : `${sender} may not push to ${pr.repo}`;
    // Anyone can comment on a public repository. Decided under a lock, so two comments at once get one reply.
    const reply = await db.transaction(async (tx) => {
      await tx.execute(sql`select pg_advisory_xact_lock(hashtext(${`gustwork-fix-refusal:${ws.organizationId}:${target.id}:${t.sender}`}))`);
      const [told] = await tx
        .select({ id: auditEvents.id })
        .from(auditEvents)
        .where(
          and(
            eq(auditEvents.organizationId, ws.organizationId),
            eq(auditEvents.action, "run.feedback_refused"),
            eq(auditEvents.targetId, target.id),
            gt(auditEvents.createdAt, new Date(Date.now() - REFUSAL_REPLY_HOURS * 3_600_000)),
            // Stored as null when the host gives no name.
            sql`coalesce(${auditEvents.data}->>'sender', '') = ${t.sender}`,
            sql`${auditEvents.data}->>'replied' = 'true'`,
          ),
        )
        .limit(1);
      await tx.insert(auditEvents).values(auditEvent({ action: "run.feedback_refused", target, data: { ...data, reason, replied: !told } }, who));
      return !told;
    });
    if (reply) await answer(may === null ? FIX_REPLIES.cantAsk(host) : FIX_REPLIES.mayNotPush());
    return { ignored: reason };
  }
  if (!run.sessionId) return refuse("the pull request has no session", FIX_REPLIES.notStarted("this pull request has no session in Gustwork any more."));
  if (pr.state === "merged" || pr.state === "closed") {
    await answer(FIX_REPLIES.notStarted(`Gustwork has this pull request as ${pr.state}.`, url));
    return { ignored: `the pull request is ${pr.state}` };
  }
  const [rows, teams, budgets] = await Promise.all([enabledProviders(), teamAccess(), budgetState()]);
  const model = autoReviewTarget({ providers: rows, teams, budgets, workspace: ws, chosen: run.providerId ? `${run.providerId}::${run.model}` : null, now: new Date() });
  if ("skipped" in model) {
    // The reason can name budgets and teams, which readers of the repository have no business with: it is in the audit log.
    return refuse(model.skipped, FIX_REPLIES.notStarted("Gustwork can't run an agent for this workspace right now. An admin can find the reason in the audit log.", url));
  }

  // Comment text from outside: stored, and given to the agent, redacted (docs/data.md).
  const instructions = t.instructions ? (await redaction()).text(t.instructions) : "";
  const sessionId = run.sessionId;
  const outcome = await queueAddress(db, {
    workspaceId: ws.id,
    sessionId,
    pr: pr.number,
    branch: pr.head,
    authorId: null,
    content: `${sender} asked on #${pr.number} to address the review feedback${instructions ? `: ${instructions}` : "."}`,
    instructions,
    comment: t.comment,
    ...model,
    environmentId: run.environmentId,
    maxRounds: maxRounds(),
    record: async (tx, o) => {
      const input = "busy" in o ? { ...event({ queued: false, limit: true, reason: BUSY }, about, data), action: "run.feedback_refused" as const } : event(o, about, data);
      await tx.insert(auditEvents).values(auditEvent(input, who));
    },
  });
  const runId = await startNextTurn(sessionId);
  if ("busy" in outcome || "limit" in outcome) {
    const reason = "busy" in outcome ? BUSY : outcome.reason;
    await answer(FIX_REPLIES.notStarted(reason, url));
    return { ignored: reason };
  }
  if (t.comment) {
    // `runId` may be another message's turn, and the worker may have started this one first: look for the comment's own run.
    const [own] = await db
      .select({ id: runs.id })
      .from(runs)
      .where(and(eq(runs.sessionId, sessionId), eq(runs.blueprint, ADDRESS_BLUEPRINT), sql`${runs.inputs}->'fixComment'->>'id' = ${t.comment.id}`))
      .limit(1);
    await (own ? answer(FIX_REPLIES.started(url), { react: true }) : answer(FIX_REPLIES.waiting(url)));
  }
  return { started: "address-feedback", runId, sessionId };
}

/** True when a comment's text is a `/gustwork fix` command: lets a route skip the rest cheaply. */
export const isFixCommand = (text: string) => parseFixCommand(text) !== null;
