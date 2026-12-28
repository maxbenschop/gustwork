import { ACTIVE_STACK_STATES, ADDRESS_BLUEPRINT, ADDRESS_ROUNDS, ADDRESSING_DETAIL, addressLimitReason, isAddressLimitReason, type FixComment, type StackHold, type StackState } from "@gustwork/core";
import { and, desc, eq, inArray, notInArray, or, sql } from "drizzle-orm";
import type { Db } from "./index";
import { messages, pullRequests, runs, stackItems, type QueuedRequest } from "./schema";
import { lockTurns } from "./turns";

/*
 * Addressing review feedback on a pull request an agent opened (#180; rules in @gustwork/core
 * feedback.ts). A request is a queued message in the pull request's session, so it shows there with
 * its author and starts as a turn of its own: a second request waits for the first.
 */

type Tx = Parameters<Parameters<Db["transaction"]>[0]>[0];

/** The step of a stack a pull request belongs to: the row of the newest run that reported it. */
export async function stackStepOfPr(db: Pick<Db, "select">, workspaceId: string, pr: number) {
  const [row] = await db
    .select({ item: stackItems, run: runs })
    .from(stackItems)
    .innerJoin(runs, eq(stackItems.runId, runs.id))
    .where(and(eq(runs.workspaceId, workspaceId), eq(stackItems.prNumber, pr)))
    .orderBy(desc(runs.createdAt))
    .limit(1);
  return row ?? null;
}

/**
 * How often feedback on a pull request was addressed, or is about to be: the runs that did the
 * work or are doing it, plus the requests still waiting. A run that failed, was cancelled or
 * stopped to ask a question did not finish a round, so it doesn't count (the run that continues
 * it after the answer does). A run that ended needing a person for any other reason counts: it
 * usually pushed and answered the threads before CI stayed red or timed out, and a pull request
 * the agent can't get green is what the limit is for.
 */
export async function addressRounds(db: Pick<Db, "select">, workspaceId: string, sessionId: string, pr: number): Promise<number> {
  const [ran] = await db
    .select({ n: sql<number>`count(*)::int` })
    .from(runs)
    .where(
      and(
        eq(runs.workspaceId, workspaceId),
        eq(runs.blueprint, ADDRESS_BLUEPRINT),
        sql`${runs.inputs}->>'prNumber' = ${String(pr)}`,
        or(
          inArray(runs.status, ["queued", "running", "taken_over", "succeeded"]),
          and(eq(runs.status, "needs_human"), sql`not exists (select 1 from ${messages} where ${messages.runId} = ${runs.id} and ${messages.kind} = 'question')`),
        ),
      ),
    );
  const [waiting] = await db
    .select({ n: sql<number>`count(*)::int` })
    .from(messages)
    .where(
      and(
        eq(messages.sessionId, sessionId),
        eq(messages.status, "queued"),
        sql`${messages.meta}->'queued'->'address'->>'pr' = ${String(pr)}`,
        // The change's other repositories can have a pull request with this number (AddressTarget.workspaceId).
        sql`coalesce(${messages.meta}->'queued'->'address'->>'workspaceId', ${workspaceId}) = ${workspaceId}`,
      ),
    );
  return (ran?.n ?? 0) + (waiting?.n ?? 0);
}

export interface AddressRequest {
  workspaceId: string;
  sessionId: string;
  pr: number;
  /** The pull request's head branch: the run pushes new commits to it. */
  branch: string;
  /** The person who asked in Gustwork, or null for a comment on the code host. */
  authorId: string | null;
  /** What the session shows for the request. */
  content: string;
  /** Extra instructions for the agent, already redacted. */
  instructions: string;
  providerId: string | null;
  model: string;
  environmentId: string | null;
  /** The `/gustwork fix` comment that asked: it gets the result when the run ends. */
  comment?: FixComment;
  /** Rounds allowed per pull request. */
  maxRounds?: number;
  /** Runs in the same transaction once the outcome is known: the audit event. */
  record?: (tx: Tx, outcome: AddressOutcome) => Promise<void>;
}

export type AddressOutcome =
  /** Waiting in the session's queue: the caller dispatches (`startNextTurn`). */
  | { queued: true; round: number }
  /** The pull request reached its limit: its step is "Needs you" with `reason`, and nothing was queued. */
  | { queued: false; limit: true; reason: string }
  /** An agent is working on the stack this pull request belongs to. */
  | { queued: false; busy: true };

/**
 * Queues one request to address a pull request's review feedback, unless the pull request reached
 * its limit of rounds or its stack is being worked on. Serialized per session, so two requests at
 * once count each other. Past the limit the pull request's step is marked "Needs you" with the
 * reason, and a note in the session says so.
 */
export async function queueAddress(db: Db, o: AddressRequest): Promise<AddressOutcome> {
  const max = o.maxRounds ?? ADDRESS_ROUNDS;
  return db.transaction(async (tx) => {
    const outcome = await decide(tx, o, max);
    await o.record?.(tx, outcome);
    return outcome;
  });
}

async function decide(tx: Tx, o: AddressRequest, max: number): Promise<AddressOutcome> {
  {
    await lockTurns(tx, o.sessionId);
    const step = await stackStepOfPr(tx, o.workspaceId, o.pr);
    // The stack's own run is still going (implementing, waiting for CI, restacking): it owns the branch.
    if (step && (["queued", "running", "taken_over"].includes(step.run.status) || (ACTIVE_STACK_STATES.includes(step.item.state) && step.item.detail !== ADDRESSING_DETAIL))) {
      return { queued: false, busy: true } as const;
    }
    const rounds = await addressRounds(tx, o.workspaceId, o.sessionId, o.pr);
    if (rounds >= max) {
      const reason = addressLimitReason(max);
      // Only once nothing is still addressing it: a run at work keeps its own state until it ends.
      if (step && !ACTIVE_STACK_STATES.includes(step.item.state)) await setStepState(tx, step.item, "needs_you", reason);
      await tx.insert(messages).values({ sessionId: o.sessionId, role: "assistant", kind: "event", content: `Not addressing review feedback on #${o.pr} again: ${reason}` });
      return { queued: false, limit: true, reason } as const;
    }
    const queued: QueuedRequest = { mode: "address", providerId: o.providerId, model: o.model, prompt: o.instructions, address: { workspaceId: o.workspaceId, pr: o.pr, branch: o.branch, environmentId: o.environmentId, ...(o.comment ? { comment: o.comment } : {}) } };
    await tx.insert(messages).values({ sessionId: o.sessionId, role: "user", content: o.content, authorId: o.authorId, status: "queued", meta: { queued } });
    return { queued: true, round: rounds + 1 } as const;
  }
}

async function setStepState(db: Pick<Db, "update">, item: { runId: string; position: number }, state: StackState, detail: string | null) {
  await db
    .update(stackItems)
    .set({ state, detail, updatedAt: new Date() })
    .where(and(eq(stackItems.runId, item.runId), eq(stackItems.position, item.position)));
}

/**
 * Whether a step's "Needs you" was set by this flow, and so must outlast the stack sync
 * (`syncStackState`'s `hold`): its reason is the round limit, or that of the newest run that
 * addressed its pull request and ended needing a person. Null for any other step, which the sync
 * moves as before.
 */
export async function addressHold(
  db: Pick<Db, "select">,
  workspaceId: string,
  item: { state: StackState; detail: string | null; prNumber: number | null; review: string | null; updatedAt: Date; syncedAt: Date | null },
): Promise<StackHold | null> {
  if (item.state !== "needs_you" || !item.prNumber) return null;
  if (!isAddressLimitReason(item.detail)) {
    const last = await lastAddressRun(db, workspaceId, item.prNumber);
    if (last?.status !== "needs_human" || endReason(last.error) !== item.detail) return null;
  }
  return { review: item.review, fresh: !item.syncedAt || item.syncedAt < item.updatedAt };
}

/** The newest run that addressed a pull request's feedback, or is about to. `settled`: it ended, and whoever ran it has had the time to say so on the step. */
async function lastAddressRun(db: Pick<Db, "select">, workspaceId: string, pr: number) {
  const [last] = await db
    .select({ status: runs.status, error: runs.error, sessionId: runs.sessionId, settled: sql<boolean>`${runs.finishedAt} is not null and ${runs.finishedAt} < now() - interval '15 seconds'` })
    .from(runs)
    .where(and(eq(runs.workspaceId, workspaceId), eq(runs.blueprint, ADDRESS_BLUEPRINT), sql`${runs.inputs}->>'prNumber' = ${String(pr)}`))
    .orderBy(desc(runs.createdAt))
    .limit(1);
  return last;
}

/** An ended run's reason as its step shows it. */
const endReason = (reason: string | null | undefined) => (reason ?? "").slice(0, 600) || null;

/**
 * Keeps a stack step in step with the `address-feedback` run working on its pull request: the
 * worker calls it when the run starts and when it ends. The step shows "Implementing, Addressing
 * review feedback" while the run works (which also stops the stack sync from overwriting it),
 * goes back to "In review" when it finishes (the next sync brings back an approval or a change
 * request), and to "Needs you" or "Failed" with the reason otherwise. A pull request that is not
 * part of a stack has no step to move. Once the run has ended, the review inbox's next sync asks about
 * the pull request, also when it would have left a quiet one for later. Returns the session to notify,
 * if a step changed.
 */
export async function trackAddressRun(
  db: Pick<Db, "select" | "update">,
  run: { workspaceId: string; blueprint: string; inputs: Record<string, unknown> },
  phase: "started" | "succeeded" | "needs_human" | "failed" | "cancelled",
  reason?: string | null,
): Promise<boolean> {
  if (run.blueprint !== ADDRESS_BLUEPRINT || typeof run.inputs.prNumber !== "number") return false;
  if (phase !== "started") {
    await db
      .update(pullRequests)
      .set({ syncedAt: null })
      .where(and(eq(pullRequests.workspaceId, run.workspaceId), eq(pullRequests.number, run.inputs.prNumber), notInArray(pullRequests.state, ["merged", "closed"])));
  }
  const step = await stackStepOfPr(db, run.workspaceId, run.inputs.prNumber);
  if (!step) return false;
  const { item } = step;
  // A pull request merged or closed while the run worked stays as the sync left it.
  if (item.state === "merged" || item.state === "skipped") return false;
  if (phase === "started") {
    await setStepState(db, item, "implementing", ADDRESSING_DETAIL);
    return true;
  }
  // Only a step this run marked: a restack or a retry that took the stack over meanwhile owns it now.
  if (item.state !== "implementing" || item.detail !== ADDRESSING_DETAIL) return false;
  if (phase === "succeeded" || phase === "cancelled") await setStepState(db, item, "in_review", null);
  else await setStepState(db, item, phase === "needs_human" ? "needs_you" : "failed", endReason(reason));
  return true;
}

const PHASE = { succeeded: "succeeded", needs_human: "needs_human", failed: "failed", cancelled: "cancelled" } as const;

/**
 * Brings the session's stack steps back from "Addressing review feedback" once the run that was
 * addressing them has ended, however it ended: finished, failed, cancelled by a person, or reaped
 * after its worker died. `startNextTurn` calls it, because that runs wherever a turn's run reaches
 * a final state. Does nothing when no step is waiting on an ended run.
 */
export async function settleAddressSteps(db: Pick<Db, "select" | "update">, sessionId: string): Promise<boolean> {
  const recent = await db
    .select({ workspaceId: runs.workspaceId, blueprint: runs.blueprint, inputs: runs.inputs, status: runs.status, error: runs.error })
    .from(runs)
    .where(and(eq(runs.sessionId, sessionId), eq(runs.blueprint, ADDRESS_BLUEPRINT)))
    .orderBy(desc(runs.createdAt))
    .limit(20);
  const seen = new Set<string>();
  let changed = false;
  for (const run of recent) {
    // Only the newest run for each pull request says where its step stands.
    const pr = `${run.workspaceId}#${run.inputs.prNumber}`;
    if (seen.has(pr)) continue;
    seen.add(pr);
    const phase = PHASE[run.status as keyof typeof PHASE];
    if (phase && (await trackAddressRun(db, run, phase, run.error))) changed = true;
  }
  return changed;
}

/**
 * Sessions with a stack step that still says its review feedback is being addressed, by a run that has ended:
 * whoever was to call `startNextTurn` died before it did, such as a worker that had just written how the run
 * ended (gustwork#456). Part of `strandedSessions`.
 */
export async function unsettledAddressSessions(db: Pick<Db, "select">): Promise<string[]> {
  const marked = await db
    .select({ workspaceId: runs.workspaceId, runId: stackItems.runId, pr: stackItems.prNumber })
    .from(stackItems)
    .innerJoin(runs, eq(stackItems.runId, runs.id))
    .where(and(eq(stackItems.state, "implementing"), eq(stackItems.detail, ADDRESSING_DETAIL)));
  const sessions = new Set<string>();
  for (const { workspaceId, runId, pr } of marked) {
    if (pr === null) continue;
    const last = await lastAddressRun(db, workspaceId, pr);
    if (!last?.sessionId || !last.settled || !(last.status in PHASE)) continue;
    // Settling only touches the step of the newest stack run with this pull request.
    if ((await stackStepOfPr(db, workspaceId, pr))?.item.runId === runId) sessions.add(last.sessionId);
  }
  return [...sessions];
}
