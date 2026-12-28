import "server-only";
import { randomUUID } from "node:crypto";
import { redaction } from "./redaction";
import {
  afterClosePending,
  assertAllowed,
  awaitingAfterClose,
  carryApprovals,
  check,
  checkCancelRun,
  checkHandOffOverride,
  ForbiddenError,
  planRestack,
  REPO_BLUEPRINT_PREFIX,
  STACK_BLUEPRINTS,
  shortPathDecision,
  shortPathOf,
  shortPlanRequest,
  stackItemFromRow,
  toolCallKey,
  type AuditInput,
  type AuditSource,
  type Blueprint,
  type StackItem, ADDRESS_BLUEPRINT, fixCommentOf, forkStackProblem, issueName, parsePrStack, planLegs, planTitle, repoList, type ChangeInput, type ChangeLeg } from "@gustwork/core";
import {
  claimQuestion,
  environments,
  linkedWorkspacesOf,
  messages,
  notifySession,
  planVersions,
  plans,
  providers,
  queueAnswer,
  runEvents,
  runs,
  sessions,
  stackItems,
  startNextTurn as dispatchTurn,
  teamMembers,
  users,
  type QueuedRequest,
  holdForReviewCap,
} from "@gustwork/db";
import { resolveNotifications } from "@gustwork/notify/inbox";
import { and, asc, desc, eq, inArray, sql } from "drizzle-orm";
import { assertWorkspace, isUuid, workspaceOfPlanVersion, workspaceOfRun, workspaceOfSession, type WorkspaceRow } from "./access";
import { approvalState, ruleInputs } from "./approvals";
import { audit, withAudit } from "./audit";
import { runBranch } from "./branches";
import { enforce, type CurrentUser } from "./auth";
import { db } from "./db";
import { assertBaseBranch } from "./base-branch";
import { assertConnected, hostTerms, onHostOf } from "./code-host";
import { blueprintLabel, HARNESS_LABEL, isLive } from "./labels";
import { activeHandOff, carryStack, holdBranch, lastAttempt } from "./last-attempt";
import { runTarget } from "./policy";
import { enqueueRun } from "./queue";

/*
 * Starting and steering work, whoever asks and from wherever: the web app's server actions,
 * Slack (lib/slack.ts) and the CLI (app/api/v1) all call these with the person they act for.
 * Each one checks, before it writes anything, the same things for everyone:
 *
 * - the person's permissions (`enforce`, which records refused sensitive attempts),
 * - that they may see the workspace (`assertWorkspace`: its team, or Manage workspaces),
 * - to start a session, that the workspace's code host is connected (`assertConnected`),
 * - that the workspace's team may use the model and environment and can pay for them (`runTarget`),
 * - for a hand-off, the workspace's approval rule, and a row lock so a plan version is handed off once.
 *
 * Sensitive changes are written to the audit log in the same transaction, with where they came
 * from (`via`). These never call next/cache or redirect: callers do that.
 */

export type Mode = "research" | "plan";
/** A new session may also be "Make this change": a short plan, handed off at once when the workspace needs no approval (gustwork#195). */
export type StartMode = Mode | "change";
/** Where a request came from, for the audit log. */
export type Via = Extract<AuditSource, "web" | "cli" | "slack">;
type Tx = Parameters<Parameters<typeof db.transaction>[0]>[0];

const sessionPath = (workspaceId: string, sessionId: string) => `/w/${workspaceId}/s/${sessionId}`;

/** Asking a question needs "Start sessions"; asking for a plan also needs "Write and revise plans". */
export async function authorizeMode(actor: CurrentUser, mode: Mode, via: Via = "web") {
  await enforce(actor, check(actor, "start_sessions"), "start_sessions", via);
  if (mode === "plan") await enforce(actor, check(actor, "write_plans"), "write_plans", via);
}

/**
 * Starts the session's next turn if the agent is free, and tells every open page. Returns the
 * run it started, or null when the agent is busy (the message waits for the current turn).
 *
 * Never throws: what the caller did (a message, an answer, a cancel) is already saved, and a
 * failure here shows in the session as a failed run or a message still waiting.
 */
export const startNextTurn = (sessionId: string) =>
  dispatchTurn(db, sessionId, enqueueRun).catch((err) => {
    console.error("[turns] could not start the next turn", err);
    return null;
  });

/**
 * The agent answers one turn at a time. Every message is queued first, then dispatched if the agent
 * is free. `request` carries the model `runTarget` checked; the worker checks again when the run starts.
 */
export async function queueMessage(authorId: string, sessionId: string, content: string, request: QueuedRequest) {
  // Stored redacted (docs/data.md), and so is the request the next turn is built from.
  const redact = await redaction();
  await db.insert(messages).values({ sessionId, role: "user", content: redact.text(content), authorId, status: "queued", meta: { queued: redact.json(request) } });
  return startNextTurn(sessionId);
}

export interface MessageInput {
  mode: Mode;
  /** What the person asked, as the session shows it. */
  question: string;
  /** "<providerId>::<model>". */
  model: string;
  /**
   * What the agent gets instead of `question`, when it needs more than the visible text: the
   * Slack thread a request came from. The engine fences it as untrusted, like every input.
   */
  prompt?: string;
}

const turnRequest = (input: MessageInput, target: { providerId: string; model: string }): QueuedRequest => ({
  mode: input.mode,
  providerId: target.providerId,
  model: target.model,
  ...(input.prompt ? { prompt: input.prompt } : {}),
});

/**
 * "Make this change": whether this session takes the short path, decided when it starts from the
 * workspace's approval rule as it applies now (organization floor included) and the person's
 * permissions. On the short path the branch is named now, from the request, and the worker hands
 * the plan off on it when the plan run ends (@gustwork/db short-path.ts), checking the rule again.
 */
export async function shortPathFor(actor: CurrentUser, ws: WorkspaceRow, title: string) {
  const { rule } = await ruleInputs(ws);
  const decision = shortPathDecision({ required: rule.required, canHandOff: check(actor, "hand_off").allowed });
  if (!decision.short) return { decision, handOff: null };
  const { branch, branchPrefix } = await runBranch(ws, title, { fallback: "change" });
  return { decision, handOff: { branch, branchPrefix, environmentId: null } };
}

/**
 * Starts a session in a workspace with its first message. `runId` is null only if the run couldn't be queued.
 * `shortPath`: with mode "change", whether the plan will be handed off at once, or why not.
 */
export async function startSessionFor(actor: CurrentUser, workspaceId: string, input: Omit<MessageInput, "mode"> & { mode: StartMode; title?: string }, via: Via = "web") {
  const mode: Mode = input.mode === "change" ? "plan" : input.mode;
  await authorizeMode(actor, mode, via);
  const ws = await assertWorkspace(actor, workspaceId);
  const question = input.question.trim();
  if (!question) throw new Error("question is required");
  await assertConnected(ws);
  const target = await runTarget(actor, ws, input.model);
  const redact = await redaction();
  // The title shows in the session list: redacted like the message it is made from.
  const title = redact.text(input.title?.trim() || question).slice(0, 80);
  const short = input.mode === "change" ? await shortPathFor(actor, ws, title) : null;
  const [s] = await db.insert(sessions).values({ workspaceId: ws.id, title, createdBy: actor.id }).returning();
  const request = turnRequest({ ...input, mode, question }, target);
  if (short?.handOff) Object.assign(request, { prompt: shortPlanRequest(input.prompt ?? question), short: short.handOff });
  const runId = await queueMessage(actor.id, s!.id, question, request);
  if (short && !short.decision.short) {
    // Said in the session, after the request: it behaves like "Write a plan" from here.
    await db.insert(messages).values({ sessionId: s!.id, role: "assistant", kind: "event", content: `Not on the short path: ${short.decision.reason}`, runId });
    await notifySession(db, s!.id);
  }
  return { session: s!, ws, runId, shortPath: short ? short.decision : null };
}

/** A follow-up message in a session. `runId` is null when it waits for the agent's current turn. */
export async function sendMessageFor(actor: CurrentUser, sessionId: string, input: MessageInput, via: Via = "web") {
  await authorizeMode(actor, input.mode, via);
  const ws = await assertWorkspace(actor, await workspaceOfSession(sessionId));
  const question = input.question.trim();
  if (!question) throw new Error("question is required");
  const [s] = await db.select().from(sessions).where(eq(sessions.id, sessionId));
  if (!s) throw new Error("session not found");
  const target = await runTarget(actor, ws, input.model);
  const runId = await queueMessage(actor.id, sessionId, question, turnRequest({ ...input, question }, target));
  return { session: s, ws, runId };
}

/** "Annotate": ask the agent about one passage of the plan. Null when there is nothing to ask. */
export async function askAboutPassageFor(actor: CurrentUser, sessionId: string, quote: string, question: string, model: string) {
  await enforce(actor, check(actor, "start_sessions"), "start_sessions");
  const ws = await assertWorkspace(actor, await workspaceOfSession(sessionId));
  const [s] = await db.select().from(sessions).where(eq(sessions.id, sessionId));
  if (!s || !question.trim()) return null;
  const target = await runTarget(actor, ws, model);
  const text = `About this passage in the plan:\n> ${quote.replace(/\n/g, "\n> ")}\n\n${question.trim()}`;
  await queueMessage(actor.id, sessionId, text, { mode: "research", providerId: target.providerId, model: target.model });
  return s;
}

// ── Answering the agent ────────────────────────────────────────────────────

/** Starting a blueprint needs the permission for what it does: anything that writes code is a hand-off. */
export function permissionForUse(use: Blueprint["use"]) {
  if (use === "research") return "start_sessions" as const;
  if (use === "plan") return "write_plans" as const;
  if (use === "review") return "review_pull_requests" as const;
  return "hand_off" as const;
}

const SERVER_BLUEPRINT_USE: Record<string, Blueprint["use"]> = { research: "research", plan: "plan", "review-pr": "review" };

/** What a run's blueprint is for: repo blueprints carry it in their inputs. */
export function runUse(run: { blueprint: string; inputs: Record<string, unknown> }): Blueprint["use"] {
  if (run.blueprint.startsWith(REPO_BLUEPRINT_PREFIX)) {
    const use = run.inputs.blueprintUse;
    return use === "research" || use === "plan" || use === "review" ? use : "implement";
  }
  return SERVER_BLUEPRINT_USE[run.blueprint] ?? "implement";
}

/** The approvals a run used up, from its `tool.call` events. */
async function usedApprovals(runId: string): Promise<string[]> {
  const rows = await db
    .select({ event: runEvents.event })
    .from(runEvents)
    .where(and(eq(runEvents.runId, runId), sql`${runEvents.event}->>'type' = 'tool.call'`, sql`${runEvents.event}->>'approval' is not null`));
  return rows.map((r) => r.event.approval).filter((k): k is string => typeof k === "string");
}

/** What answering a question came to. `answeredFirstBy`: someone else's answer got there first, so this one was not sent. */
export type AnswerResult = { ok: true } | { ok: false; answeredFirstBy: string };
/** `runId`: the run that continues with the answer, or null while it waits for the agent's current turn. */
export type AnswerOutcome = { ok: true; workspaceId: string; sessionId: string; runId: string | null } | { ok: false; answeredFirstBy: string };

/** Who answered a question first, for the person whose answer came second. */
async function answeredFirst(questionId: string): Promise<AnswerOutcome> {
  const [now] = await db.select({ meta: messages.meta }).from(messages).where(eq(messages.id, questionId));
  const [winner] = now?.meta.answeredById ? await db.select({ name: users.name }).from(users).where(eq(users.id, now.meta.answeredById)) : [];
  return { ok: false, answeredFirstBy: winner?.name ?? "Someone else" };
}

/**
 * The newest unanswered question of a session, if any, for answering it in Slack. Only from a run in
 * the session's own workspace: one from another repository of the change is not shown in the channel
 * (@gustwork/slack sync.ts), so it is answered in Gustwork.
 */
export async function openQuestion(sessionId: string) {
  const rows = await db
    .select({ m: messages })
    .from(messages)
    .innerJoin(sessions, eq(messages.sessionId, sessions.id))
    .innerJoin(runs, and(eq(messages.runId, runs.id), eq(runs.workspaceId, sessions.workspaceId)))
    .where(and(eq(messages.sessionId, sessionId), eq(messages.kind, "question")))
    .orderBy(desc(messages.createdAt))
    .limit(5);
  return rows.map((r) => r.m).find((m) => !m.meta.answeredBy && !m.meta.answeredById) ?? null;
}

export interface AnswerInput {
  /** The answer, or for a question about tool calls an optional note. */
  text: string;
  /** Required for a question about tool calls. Slack and the CLI don't send one, so such questions are answered in the web app. */
  decision?: "approve" | "deny";
}

/**
 * Answer a question the agent asked mid-run: the agent continues with the answer.
 * The first answer wins; a second one is not sent.
 *
 * A research or plan run's answer is a turn in the conversation, so it goes through the queue
 * like every message: it starts at once when the agent is free and waits when another turn
 * started since the question. An implementation's answer starts a run that continues its branch.
 */
export async function answerQuestionFor(actor: CurrentUser, messageId: string, input: AnswerInput, via: Via = "web"): Promise<AnswerOutcome> {
  // Answering continues a run. Which permission that needs depends on the run, so check the floor first.
  await enforce(actor, check(actor, "start_sessions"), "start_sessions", via);
  const [q] = isUuid(messageId) ? await db.select().from(messages).where(eq(messages.id, messageId)) : [];
  if (!q || q.kind !== "question" || !q.runId) throw new Error("question not found");
  if (q.meta.closedStep) throw new Error("Answer this question with one of its choices.");
  await assertWorkspace(actor, await workspaceOfSession(q.sessionId));
  // The run that asked can be in another workspace: a change across repositories has one run per
  // repository (gustwork#213). The answer continues it there, so that is the workspace that counts from here on.
  const ws = await assertWorkspace(actor, await workspaceOfRun(q.runId));
  if (q.meta.answeredBy || q.meta.answeredById) return answeredFirst(q.id);
  // A question about tool calls is answered with Approve or Deny; a note is optional.
  const toolCalls = q.meta.toolCalls ?? [];
  if (toolCalls.length && !input.decision) throw new Error("The agent is asking to approve tool calls. Approve or deny them on the session page in Gustwork.");
  const decision = toolCalls.length ? input.decision : undefined;
  // Redacted before anything is built from it: the answer is stored as a message, inside the
  // queued request's prompt and in the next run's inputs, and the agent reads that copy too.
  const note = (await redaction()).text(input.text.trim());
  if (!decision && !note) throw new Error("answer is required");
  const answer = decision ? [decision === "approve" ? "Approved." : "Denied: do not make these calls.", note].filter(Boolean).join(" ") : note;
  const [prev] = await db.select().from(runs).where(eq(runs.id, q.runId));
  const [s] = await db.select().from(sessions).where(eq(sessions.id, q.sessionId));
  if (!prev || !s) throw new Error("run not found");
  // Continuing a run needs the same permission as starting it: continuing an implementation is a hand-off.
  const permission = permissionForUse(runUse(prev));
  await enforce(actor, check(actor, permission), permission, via);
  const qa = `The agent asked: ${q.content}\nAnswer (from ${actor.name}): ${answer}`;
  // Plain answers stay on the session's timeline. An answer that grants something is audited
  // (gustwork#217): approving or denying tool calls, and continuing an implementation (a hand-off).
  const answerTarget = { type: "run", id: prev.id, name: `the ${blueprintLabel(prev.blueprint).toLowerCase()} run` };
  const answerData = { workspaceId: ws.id, sessionId: s.id, runId: prev.id, questionId: q.id };
  const answerEvent: AuditInput | null = decision
    ? {
        action: decision === "approve" ? "run.tool_calls_approved" : "run.tool_calls_denied",
        target: answerTarget,
        // Server and tool only: the arguments can hold anything the agent put in them.
        data: { ...answerData, calls: toolCalls.map((c) => ({ server: c.server, tool: c.tool })) },
      }
    : permission === "hand_off"
      ? { action: "run.continued", target: answerTarget, data: answerData }
      : null;
  const recordAnswer = async (tx: Parameters<Parameters<typeof db.transaction>[0]>[0]) => {
    if (answerEvent) await audit(actor, answerEvent, tx, via);
  };
  const prevInputs = prev.inputs as Record<string, unknown>;

  // Each approval allows one call: leave out the ones the previous run used, whatever the answer.
  const earlier = Array.isArray(prevInputs.approvedToolCalls) ? prevInputs.approvedToolCalls.filter((k): k is string => typeof k === "string") : [];
  const used = earlier.length ? await usedApprovals(prev.id) : [];
  const approvedNow = decision === "approve" ? toolCalls.map((c) => toolCallKey(c)) : [];
  const approvedToolCalls = carryApprovals(earlier, used, approvedNow);

  // Turn blueprints: the answer continues the turn in a new run, which takes its place in the queue.
  const fixComment = fixCommentOf(prevInputs);
  const address = prev.blueprint === ADDRESS_BLUEPRINT && typeof prevInputs.prNumber === "number" && prev.branch ? { workspaceId: ws.id, pr: prevInputs.prNumber, branch: prev.branch, environmentId: prev.environmentId, ...(fixComment ? { comment: fixComment } : {}) } : null;
  if (prev.blueprint === "research" || prev.blueprint === "plan" || address) {
    // An answer starts new work: access or spend may have changed since the run started.
    // A question or plan continues in the default environment as it is now (`dispatchQueued`), so only address runs keep theirs.
    const target = await runTarget(actor, ws, { providerId: prev.providerId, model: prev.model }, address ? prev.environmentId : null);
    // "Make this change": the continued plan run keeps the short path, so its plan is still handed off
    // at once (the worker checks the rule again). The answerer is who hands it off, so they need Hand off.
    const short = prev.blueprint === "plan" ? shortPathOf(prevInputs) : null;
    const keepShort = short && check(actor, "hand_off").allowed ? short : null;
    const won = await queueAnswer(db, {
      questionId: q.id,
      sessionId: s.id,
      authorId: actor.id,
      answer,
      request: {
        mode: address ? "address" : (prev.blueprint as Mode),
        providerId: target.providerId,
        model: target.model,
        prompt: `${String((address ? prevInputs.instructions : prevInputs.question) ?? "")}\n\n${qa}`.trim(),
        ...(address ? { address } : {}),
        ...(typeof prevInputs.planId === "string" ? { planId: prevInputs.planId } : {}),
        ...(Array.isArray(prevInputs.threadIds) ? { threadIds: prevInputs.threadIds.map(String) } : {}),
        ...(approvedToolCalls.length ? { approvedToolCalls } : {}),
        ...(keepShort ? { short: keepShort } : {}),
        // `/gustwork fix` on an issue whose plan needs approval: the comment on the issue still says why.
        ...(prev.blueprint === "plan" && typeof prevInputs.notShortPath === "string" && prevInputs.notShortPath ? { notShort: prevInputs.notShortPath } : {}),
      },
    }, recordAnswer);
    if (!won) return answeredFirst(q.id);
    if (short && !keepShort) {
      await db.insert(messages).values({
        sessionId: s.id,
        role: "assistant",
        kind: "event",
        content: "Not on the short path any more: you can't hand off plans, so this plan won't be handed off when it is written. Ask someone who can to hand it off.",
        runId: prev.id,
      });
    }
    // Answered: the question leaves everyone's inbox, and its pending email is cancelled.
    await notifySafely(() => resolveNotifications(db, { sessionId: s.id, events: ["agent_question"] }));
    const runId = await startNextTurn(s.id);
    return { ok: true, workspaceId: s.workspaceId, sessionId: s.id, runId };
  }

  const inputs: Record<string, unknown> = { ...prevInputs, instructions: [String(prevInputs.instructions ?? ""), qa].filter(Boolean).join("\n\n") };
  if (approvedToolCalls.length) inputs.approvedToolCalls = approvedToolCalls;
  else delete inputs.approvedToolCalls;
  // A repo blueprint may read the text as {{question}} as well as {{instructions}}: both carry the answer.
  if (prev.blueprint.startsWith(REPO_BLUEPRINT_PREFIX)) inputs.question = inputs.instructions;
  const insertRun = (tx: Tx) =>
    tx
      .insert(runs)
      .values({
        workspaceId: prev.workspaceId,
        sessionId: prev.sessionId,
        planVersionId: prev.planVersionId,
        blueprint: prev.blueprint,
        inputs,
        providerId: prev.providerId,
        environmentId: prev.environmentId,
        model: prev.model,
        harness: prev.harness,
        branch: prev.branch,
        branchPrefix: prev.branchPrefix,
        createdBy: actor.id,
      })
      .returning()
      .then(([r]) => r!);
  // A stack may have moved on since the question (a restack after a merge, a retry): the answer
  // continues the newest run on the branch, from that run's stack.
  const owner = STACK_BLUEPRINTS.has(prev.blueprint) && prev.branch ? await stackOwner(prev) : undefined;
  if (owner) {
    if (isLive(owner.status)) throw new Error("A newer run is working on this stack. Answer once it stops.");
    const stack = await stackOf(owner.id);
    const closed = awaitingAfterClose(stack);
    const t = await hostTerms(ws);
    if (closed) throw new Error(`${t.abbr} ${closed.position} of this stack was closed on ${t.name}. Say whether the later steps still apply first, then answer.`);
    if (planRestack(stack, runBaseOf(owner, ws)).length || afterClosePending(stack)) {
      throw new Error(`Some open ${t.abbrs} of this stack still sit on a merged or closed one. Retry the step that couldn't be restacked first, then answer.`);
    }
  }
  // An answer starts new work: access or spend may have changed since the run started.
  const cont = owner ?? prev;
  await runTarget(actor, ws, { providerId: cont.providerId, model: cont.model }, cont.environmentId);
  const run = await db.transaction(async (tx) => {
    // Claiming the question and starting its run happen together, so two answers in the same second can't both win.
    if (!(await claimQuestion(tx, q.id, actor.id))) return null;
    const run = owner
      ? await continueStack(tx, actor, owner, {
          inputs: {
            instructions: [String(owner.inputs.instructions ?? ""), qa].filter(Boolean).join("\n\n"),
            approvedToolCalls: approvedToolCalls.length ? approvedToolCalls : undefined,
          },
        })
      : await insertRun(tx);
    await tx.update(messages).set({ meta: sql`${messages.meta} || ${JSON.stringify({ answeredBy: run.id })}::jsonb` }).where(eq(messages.id, q.id));
    await tx.insert(messages).values({ sessionId: s.id, role: "user", content: answer, authorId: actor.id });
    await recordAnswer(tx);
    return run;
  });
  if (!run) return answeredFirst(q.id);
  // Answered: the question leaves everyone's inbox, and its pending email is cancelled.
  await notifySafely(() => resolveNotifications(db, { sessionId: s.id, events: ["agent_question"] }));
  await enqueueRun(run.id);
  await notifySession(db, s.id);
  return { ok: true, workspaceId: s.workspaceId, sessionId: s.id, runId: run.id };
}

/** Notifications must never undo or fail the action that caused them. */
export async function notifySafely(fn: () => Promise<unknown>) {
  try {
    await fn();
  } catch (err) {
    console.error("[notifications] could not record", err);
  }
}

// ── PR stacks ──────────────────────────────────────────────────────────────

/** A run's stack as it stands, for the run that continues it. */
export async function stackOf(runId: string, q: Pick<Tx, "select"> = db) {
  const rows = await q.select().from(stackItems).where(eq(stackItems.runId, runId)).orderBy(asc(stackItems.position));
  return rows.map((r) => stackItemFromRow(r, rows.length));
}

/** The run that owns a stack now: the newest run on its branch. */
export async function stackOwner(run: typeof runs.$inferSelect) {
  const [newest] = await db
    .select()
    .from(runs)
    .where(and(eq(runs.workspaceId, run.workspaceId), eq(runs.branch, run.branch!)))
    .orderBy(desc(runs.createdAt))
    .limit(1);
  return newest ?? run;
}

/**
 * Starts the run that continues a stack on its branch, unless a newer run already did.
 * `blueprint` is `implement-stack` unless the stack first needs a restack.
 */
export async function continueStack(
  tx: Tx,
  actor: CurrentUser,
  prev: typeof runs.$inferSelect,
  o: { planVersionId?: string; inputs?: Record<string, unknown>; note?: string; blueprint?: "implement-stack" | "restack-stack"; edit?: (stack: StackItem[]) => StackItem[] },
) {
  if (!(await holdBranch(tx, prev))) throw new Error("This stack was already continued in a newer run. Open that run to act on it.");
  const stack = (o.edit ?? ((x) => x))(await stackOf(prev.id, tx));
  const [run] = await tx
    .insert(runs)
    .values({
      workspaceId: prev.workspaceId,
      sessionId: prev.sessionId,
      planVersionId: o.planVersionId ?? prev.planVersionId,
      blueprint: o.blueprint ?? "implement-stack",
      inputs: { ...prev.inputs, ...o.inputs, stack },
      providerId: prev.providerId,
      environmentId: prev.environmentId,
      model: prev.model,
      harness: prev.harness,
      branch: prev.branch,
      branchPrefix: prev.branchPrefix,
      createdBy: actor.id,
    })
    .returning();
  await carryStack(tx, run!.id, stack);
  if (prev.sessionId && o.note) {
    await tx.insert(messages).values({ sessionId: prev.sessionId, role: "assistant", kind: "event", content: o.note, runId: run!.id, authorId: actor.id });
  }
  return run!;
}

// ── Hand-off ───────────────────────────────────────────────────────────────

/** A plan version with everything around it, after checking `actor` may see its workspace. */
export async function loadVersion(actor: CurrentUser, planVersionId: string) {
  const ws = await assertWorkspace(actor, await workspaceOfPlanVersion(planVersionId));
  const [v] = await db.select().from(planVersions).where(eq(planVersions.id, planVersionId));
  if (!v) throw new Error("plan version not found");
  const [plan] = await db.select().from(plans).where(eq(plans.id, v.planId));
  const [s] = plan ? await db.select().from(sessions).where(eq(sessions.id, plan.sessionId)) : [];
  if (!plan || !s) throw new Error("plan not found");
  return { v, plan, s, ws };
}

export interface HandOffInput {
  /** "<providerId>::<model>". */
  model: string;
  environmentId?: string | null;
  /** A stack of pull requests (the default) or one pull request. */
  stacked?: boolean;
  harness?: string;
  instructions?: string;
  /**
   * The branch to build on and open the pull requests against (gustwork#207). Left out: the
   * workspace's. Another one must exist on the code host. Stored with the run, so retries,
   * restacks and a continued stack stay on it.
   */
  base?: string;
  /**
   * Hand off without the approvals the workspace's rule asks for. Needs the override permission
   * and a reason, which go to the audit log and the run's timeline. Only the web app offers it.
   */
  override?: { reason: string };
  /** The version isn't the latest, and the person confirmed they want it anyway. */
  confirmOlder?: boolean;
}

/**
 * Server-side only, never from a form or the CLI: `starter` is the setup checklist's starter task
 * (gustwork#193), a fixed small plan that skips the workspace's approval rule (not the organization's floor).
 */
/** The base branch a run was handed off on; the workspace's for runs from before bases were stored. */
export const runBaseOf = (run: { inputs?: Record<string, unknown> | null }, ws: { baseBranch: string }): string => (typeof run.inputs?.base === "string" && run.inputs.base ? run.inputs.base : ws.baseBranch);

/** The base a hand-off asked for. One that isn't the workspace's is checked on the code host: the workspace's was when it was saved. */
async function handOffBase(ws: { repo: string; baseBranch: string; codeHost: string | null }, typed: string | undefined): Promise<string> {
  const base = typed?.trim() || ws.baseBranch;
  if (base !== ws.baseBranch) await assertBaseBranch(ws.repo, base, "base", ws);
  return base;
}

/**
 * The legs of a plan that has steps in other repositories than its workspace's (gustwork#213), or
 * null for a plan in one repository. Each leg's workspace must be one `actor` may open, and the
 * plan must meet its approval rule too: a link is no way around a stricter rule next door.
 */
async function changeLegs(actor: CurrentUser, ws: WorkspaceRow, v: typeof planVersions.$inferSelect, o: { override: boolean; reason: string }) {
  // Only the linked workspaces on this one's code host: a change stays on one (gustwork#212).
  const linked = await onHostOf(ws, await linkedWorkspacesOf(db, ws));
  const planned = planLegs(parsePrStack(v.content), ws.repo, linked.map((w) => w.repo), await hostTerms(ws));
  if ("problem" in planned) throw new Error(planned.problem);
  if (!planned.legs.some((l) => l.repo.toLowerCase() !== ws.repo.toLowerCase())) return null;
  const legs: { ws: WorkspaceRow; steps: number[] }[] = [];
  for (const leg of planned.legs) {
    if (leg.repo.toLowerCase() === ws.repo.toLowerCase()) {
      legs.push({ ws, steps: leg.steps });
      continue;
    }
    const row = linked.find((w) => w.repo.toLowerCase() === leg.repo.toLowerCase())!;
    let other: WorkspaceRow;
    try {
      other = await assertWorkspace(actor, row.id);
    } catch {
      throw new ForbiddenError(`This plan has steps in ${row.repo}, in the workspace ${row.name}, which you can't open. Ask someone who can to hand it off.`);
    }
    const { rule, status } = await approvalState(other, v);
    if (!status.met) {
      if (!o.override) throw new ForbiddenError(`The workspace ${other.name} (${other.repo}) asks for more: ${status.title}. ${status.detail}`);
      assertAllowed(checkHandOffOverride(actor, rule));
      if (!o.reason) throw new Error("Give a reason for handing off without approval.");
    }
    legs.push({ ws: other, steps: leg.steps });
  }
  return legs;
}

/** The model and environment for a later leg: the chosen environment where that workspace's team may use it, else its default one. */
async function legTarget(actor: CurrentUser, ws: WorkspaceRow, model: string, environmentId: string | null) {
  try {
    try {
      return await runTarget(actor, ws, model, environmentId);
    } catch (err) {
      if (!environmentId) throw err;
      return await runTarget(actor, ws, model, null);
    }
  } catch (err) {
    throw new ForbiddenError(`The steps in ${ws.repo} can't start: ${err instanceof Error ? err.message : String(err)}`);
  }
}

/** "This is one change across acme/api and acme/client: acme/client starts when the pull requests in acme/api are open." */
const changeSentence = (change: ChangeInput) => {
  const repos = change.legs.map((l) => l.repo);
  if (repos.length === 1) return `Its steps are in ${repos[0]}.`;
  return `This is one change across ${repoList(repos)}: each repository starts when the one before it is in review.`;
};

export interface HandOffOptions {
  starter?: boolean;
}

/**
 * "Hand off to agent": implement one plan version as one PR or a stack, on a fresh branch or, when
 * its last run failed, on that one's (`lastAttempt`). The version must meet the workspace's approval
 * rule, unless someone allowed to skip it gives a reason. A ForbiddenError says what is missing.
 */
export async function handOffFor(actor: CurrentUser, planVersionId: string, input: HandOffInput, via: Via = "web", opts: HandOffOptions = {}) {
  await enforce(actor, check(actor, "hand_off"), "hand_off", via);
  const harness = input.harness || "auto";
  // The worker runs `custom:<command>` as a command of its own, which nobody may choose here (gustwork#447).
  if (!Object.hasOwn(HARNESS_LABEL, harness)) throw new Error("Choose an agent from the list.");
  const { v, plan, s, ws } = await loadVersion(actor, planVersionId);
  const { rule, status } = await approvalState(ws, v, { starter: opts.starter });
  const reason = input.override?.reason.trim() ?? "";
  if (!status.met) {
    if (!input.override) throw new ForbiddenError(`${status.title}. ${status.detail}`);
    assertAllowed(checkHandOffOverride(actor, rule));
    if (!reason) throw new Error("Give a reason for handing off without approval.");
  }
  const [latest] = await db.select({ version: planVersions.version }).from(planVersions).where(eq(planVersions.planId, plan.id)).orderBy(desc(planVersions.version)).limit(1);
  if (latest && latest.version !== v.version && !input.confirmOlder) {
    throw new Error(`Version ${v.version} isn't the latest (Version ${latest.version} is). Confirm you want to hand off the older version.`);
  }
  let stacked = input.stacked ?? true;
  // One change across several repositories (gustwork#213): the plan's steps split into one leg per repository.
  const across = await changeLegs(actor, ws, v, { override: !!input.override, reason });
  if (across && !stacked) throw new Error(`This plan has steps in ${repoList(across.map((l) => l.ws.repo))}. Hand it off as a stack: one ${(await hostTerms(ws)).change} can't span repositories.`);
  // A stack can't be opened from a fork. In one repository the plan goes out as one pull request
  // instead; across repositories each one needs its stack, so the hand-off says what to change.
  for (const leg of across ?? []) {
    const problem = forkStackProblem(leg.ws, leg.steps.length, await hostTerms(leg.ws));
    if (problem) throw new Error(problem);
  }
  const onePrForFork = !across && stacked && !!forkStackProblem(ws, parsePrStack(v.content).length, await hostTerms(ws));
  if (onePrForFork) stacked = false;
  // The first leg's workspace runs first: the plan's own, unless its first step is in another repository.
  const first = across?.[0]?.ws ?? ws;
  const { providerId, model, environmentId } = await runTarget(actor, first, input.model, input.environmentId || null);
  // A base picked in the dialog is for the plan's own repository; every other leg builds on its workspace's base branch.
  const picked = await handOffBase(ws, input.base);
  const base = first.id === ws.id ? picked : first.baseBranch;
  const blueprint = stacked ? "implement-stack" : "implement-plan";
  const left = await lastAttempt({ planVersionId: v.id, workspaceId: first.id, blueprint, base });
  // Named by the workspace's branch pattern; `{issue}` is the issue the session started from.
  const naming = { issue: s.issue ? issueName(s.issue) : null, fallback: "plan" };
  const { branch, branchPrefix } = left ?? (await runBranch(first, plan.title, naming));
  let change: ChangeInput | undefined;
  if (across) {
    const legs: ChangeLeg[] = [];
    for (const [i, leg] of across.entries()) {
      // Each later leg is checked now, so a model or environment its team may not use stops the hand-off instead of the change halfway.
      const target = i === 0 ? { environmentId } : await legTarget(actor, leg.ws, input.model, input.environmentId || null);
      const named = i === 0 ? { branch, branchPrefix } : await runBranch(leg.ws, plan.title, naming);
      // The plan's own repository keeps the picked base when its leg starts later (packages/db/src/change.ts).
      const legBase = leg.ws.id === ws.id && picked !== ws.baseBranch ? { base: picked } : {};
      legs.push({ workspaceId: leg.ws.id, repo: leg.ws.repo, steps: leg.steps, branch: named.branch, branchPrefix: named.branchPrefix, environmentId: target.environmentId, ...legBase });
    }
    change = { id: randomUUID(), leg: 0, legs, home: ws.repo };
  }
  const bypassed = !status.met;
  const from = via === "web" ? "" : via === "cli" ? " from the CLI" : " from Slack";
  // Names for the audit log, as they are now.
  const [[provider], [environment]] = await Promise.all([
    db.select({ name: providers.name }).from(providers).where(eq(providers.id, providerId)),
    environmentId ? db.select({ name: environments.name }).from(environments).where(eq(environments.id, environmentId)) : Promise.resolve([]),
  ]);
  // Before the transaction: looking the host up in it would wait for a second connection.
  const host = await hostTerms(first);
  let waiting = null as string | null;
  const run = await withAudit(
    actor,
    async (tx) => {
      // Two people pressing "Hand off" at once: the plan row lock makes the second one see the first run.
      await tx.select({ id: plans.id }).from(plans).where(eq(plans.id, plan.id)).for("update");
      const held = !left || (await holdBranch(tx, left));
      const existing = await activeHandOff(tx, v.id);
      if (existing) throw new Error(`Already handed off${existing.by ? ` by ${existing.by}` : ""}.`);
      if (!held) throw new Error(`Another run just started on ${branch}, the branch the last run stopped on. Hand off again once it has finished.`);
      const [run] = await tx
        .insert(runs)
        .values({
          workspaceId: first.id,
          sessionId: s.id,
          planVersionId: v.id,
          blueprint,
          // The base is stored with the run: a later change to the workspace's base branch only reaches new hand-offs.
          inputs: { plan: v.content, title: plan.title, instructions: input.instructions || plan.title, base, ...(change ? { change } : {}), ...(left?.stack.length ? { stack: left.stack } : {}) },
          providerId,
          environmentId,
          model,
          harness,
          branch,
          branchPrefix,
          createdBy: actor.id,
        })
        .returning();
      await carryStack(tx, run!.id, left?.stack ?? []);
      await tx.update(plans).set({ status: "handed_off" }).where(eq(plans.id, plan.id));
      if (bypassed) {
        await audit(
          actor,
          {
            action: "plan.handoff_override",
            target: { type: "plan", id: plan.id, name: plan.title },
            data: { version: v.version, planVersionId: v.id, runId: run!.id, workspaceId: s.workspaceId, reason, required: status.required, approvals: status.approvals, missing: status.title },
          },
          tx,
          via,
        );
        await tx.insert(runEvents).values({ runId: run!.id, event: { type: "handoff.override", by: actor.name, reason, detail: status.title } });
      }
      await tx.insert(messages).values({
        sessionId: s.id,
        role: "assistant",
        content: `Handed off version ${v.version} to an agent${stacked ? ` as a stack of ${host.changes}` : onePrForFork ? ` as one ${host.change}, because this workspace pushes to a fork and a stack can't be opened from one,` : ""} on \`${branch}\`${left ? ", where the last run stopped" : ""}${base === first.baseBranch ? "" : `, against \`${base}\``}${from}.${change ? ` ${changeSentence(change)}` : ""}${bypassed ? ` ${actor.name} handed off without approval: ${reason}` : ""}`,
        runId: run!.id,
        authorId: actor.id,
      });
      // Over the workspace's (or team's) cap on open agent pull requests (gustwork#214): the run is
      // saved and waits, and the session says why. It starts when one merges, closes or is approved.
      waiting = await holdForReviewCap(tx, run!);
      return run!;
    },
    (run) => ({
      action: "plan.handed_off",
      target: { type: "plan", id: plan.id, name: plan.title },
      data: {
        version: v.version,
        planVersionId: v.id,
        runId: run.id,
        workspaceId: s.workspaceId,
        sessionId: s.id,
        blueprint,
        environment: environment?.name ?? "default",
        provider: provider?.name ?? null,
        model,
        harness,
        branch,
        base,
        ...(left ? { continues: left.id } : {}),
        withoutApproval: bypassed,
        ...(change ? { repositories: change.legs.map((l) => l.repo) } : {}),
        ...(waiting ? { waitingForReview: true } : {}),
        ...(opts.starter ? { starter: true } : {}),
      },
    }),
    via,
  );
  // A waiting run is enqueued too: its job wakes a worker for another run, and claims skip this one.
  await enqueueRun(run.id);
  await notifySession(db, s.id);
  return { run, session: s, ws, branch, waiting };
}

/**
 * A plan written outside Gustwork (`gustwork handoff plan.md`, `implement` or `:gustwork-ship:` in Slack),
 * or a starter task from the setup checklist (Admin → Setup).
 * It becomes version 1 of a plan in a new session, written by `actor`, and goes through the same
 * gate as any other hand-off: when the workspace's approval rule asks for approvals, it is not
 * handed off. `blocked` then says what is missing, and the plan waits in Gustwork for review,
 * where it can be handed off like any plan once approved. There is no override from outside.
 * The one exception is `opts.starter` (HandOffOptions): the setup checklist's starter task skips
 * the workspace's rule, so a new organization's first run never waits for a reviewer.
 */
export async function handOffTextFor(
  actor: CurrentUser,
  workspaceId: string,
  input: Omit<HandOffInput, "override" | "confirmOlder"> & { plan: string; title?: string; request?: string },
  via: Via,
  opts: HandOffOptions = {},
) {
  await enforce(actor, check(actor, "hand_off"), "hand_off", via);
  await enforce(actor, check(actor, "write_plans"), "write_plans", via);
  const ws = await assertWorkspace(actor, workspaceId);
  const content = input.plan.trim();
  if (!content) throw new Error("the plan is empty");
  // Checked before anything is written, so a refusal leaves no half-made session behind.
  await assertConnected(ws);
  const base = await handOffBase(ws, input.base);
  // Kept with the plan: when it waits for approval first, the hand-off dialog proposes this base later.
  const asked = base === ws.baseBranch ? undefined : base;
  await runTarget(actor, ws, input.model, input.environmentId || null);
  const title = (input.title?.trim() || planTitle(content) || content.split("\n")[0]!).slice(0, 80);
  const request = (await redaction()).text(input.request?.trim() || `Hand off "${title}".`);
  const { s, v } = await db.transaction(async (tx) => {
    const [s] = await tx.insert(sessions).values({ workspaceId: ws.id, title, createdBy: actor.id }).returning();
    await tx.insert(messages).values({ sessionId: s!.id, role: "user", content: request, authorId: actor.id });
    const [plan] = await tx.insert(plans).values({ sessionId: s!.id, title }).returning();
    const [v] = await tx.insert(planVersions).values({ planId: plan!.id, version: 1, content, createdBy: actor.id }).returning();
    await tx.insert(messages).values({
      sessionId: s!.id,
      role: "assistant",
      kind: "plan",
      content: plan!.title,
      planVersionId: v!.id,
      authorId: actor.id,
      meta: { added: content.split("\n").length, removed: 0, ...(asked ? { base: asked } : {}) },
    });
    return { s: s!, v: v! };
  });
  const { status } = await approvalState(ws, v, { starter: opts.starter });
  if (!status.met) {
    // Said in the session too, so whoever hands it off after approval sees where it was meant to go.
    if (asked) await db.insert(messages).values({ sessionId: s.id, role: "assistant", kind: "event", content: `${actor.name} asked for this plan to be handed off against \`${asked}\`, not the workspace's base branch \`${ws.baseBranch}\`.`, authorId: actor.id });
    await notifySession(db, s.id);
    return { run: null, session: s, ws, planVersionId: v.id, blocked: `${status.title}. ${status.detail}`, base };
  }
  const { run } = await handOffFor(actor, v.id, input, via, opts);
  return { run, session: s, ws, planVersionId: v.id, blocked: null, base };
}

// ── Cancelling ─────────────────────────────────────────────────────────────

/**
 * Cancels a queued or running run. A running run is stopped by its worker, which sees the new
 * status on its next heartbeat. Returns false when the run had already finished.
 */
export async function cancelRunFor(actor: CurrentUser, runId: string, via: Via = "web") {
  // Fail fast for people who can't cancel anything, before looking the run up.
  await enforce(actor, check(actor, "cancel_runs"), "cancel_runs", via);
  await assertWorkspace(actor, await workspaceOfRun(runId));
  const [run] = await db
    .select({ createdBy: runs.createdBy, blueprint: runs.blueprint, status: runs.status, workspaceId: runs.workspaceId, sessionId: runs.sessionId })
    .from(runs)
    .where(eq(runs.id, runId));
  if (!run) throw new Error("run not found");
  const creatorTeams = run.createdBy ? (await db.select({ teamId: teamMembers.teamId }).from(teamMembers).where(eq(teamMembers.userId, run.createdBy))).map((t) => t.teamId) : [];
  await enforce(actor, checkCancelRun(actor, { createdBy: run.createdBy, creatorTeams }), "cancel_runs", via);
  const updated = await withAudit(
    actor,
    async (tx) => {
      const updated = await tx
        .update(runs)
        .set({ status: "cancelled", finishedAt: new Date() })
        .where(and(eq(runs.id, runId), inArray(runs.status, ["queued", "running", "taken_over"])))
        .returning({ id: runs.id });
      if (updated.length && run.sessionId) await tx.insert(messages).values({ sessionId: run.sessionId, role: "assistant", kind: "event", content: `${actor.name} cancelled the ${blueprintLabel(run.blueprint).toLowerCase()} run.`, runId, authorId: actor.id });
      return updated;
    },
    (updated) =>
      updated.length
        ? {
            action: "run.cancelled",
            target: { type: "run", id: runId, name: `the ${blueprintLabel(run.blueprint).toLowerCase()} run` },
            changes: [{ field: "Status", before: run.status, after: "cancelled" }],
            data: { workspaceId: run.workspaceId, startedBy: run.createdBy },
          }
        : null,
    via,
  );
  // A cancelled turn frees the agent for whatever was waiting behind it.
  if (run.sessionId) {
    await startNextTurn(run.sessionId);
    await notifySession(db, run.sessionId);
  }
  return { cancelled: updated.length > 0, workspaceId: run.workspaceId, sessionId: run.sessionId };
}

export { sessionPath, type WorkspaceRow };
