import { TURN_BLUEPRINTS, nextTurn, transcript, turnBlueprint, type QueuedTurnMessage } from "@gustwork/core";
import { and, asc, desc, eq, inArray, isNull, ne, notExists, or, sql, type SQL } from "drizzle-orm";
import { turnRefusal } from "./access";
import { defaultEnvironmentId } from "./environments";
import type { Db } from "./index";
import { messages, planVersions, plans, runs, sessions, users, type QueuedRequest } from "./schema";
import { settleAddressSteps, unsettledAddressSessions } from "./feedback";

/** Serializes everything that starts a turn in one session, until the transaction ends. */
export const lockTurns = (tx: Pick<Db, "execute">, sessionId: string) => tx.execute(sql`select pg_advisory_xact_lock(hashtext(${`gustwork-turn:${sessionId}`}))`);

/**
 * Workspaces share context across sessions: the agent sees the latest plan of
 * other recent sessions in the same workspace.
 */
async function workspaceContext(db: Pick<Db, "select">, workspaceId: string, exceptSessionId: string) {
  const rows = await db
    .select({ title: plans.title, sessionTitle: sessions.title, content: planVersions.content, version: planVersions.version })
    .from(plans)
    .innerJoin(sessions, eq(plans.sessionId, sessions.id))
    .innerJoin(planVersions, eq(planVersions.planId, plans.id))
    .where(and(eq(sessions.workspaceId, workspaceId), ne(sessions.id, exceptSessionId)))
    .orderBy(desc(planVersions.createdAt))
    .limit(10);
  const latest = new Map<string, (typeof rows)[number]>();
  for (const r of rows) if (!latest.has(r.title)) latest.set(r.title, r);
  return [...latest.values()]
    .slice(0, 4)
    .map((r) => `Plan "${r.title}" (session "${r.sessionTitle}", version ${r.version}):\n${r.content.slice(0, 1500)}`)
    .join("\n\n");
}

/**
 * Starts the session's next turn if the agent is free: takes the messages that
 * are waiting, makes them part of the conversation and creates one run for them.
 *
 * Returns the id of the new run, which the caller must enqueue on RUN_QUEUE, or
 * null when the agent is still working or nothing waits. Safe to call at any
 * time and from several processes: a per-session lock makes sure a turn starts once.
 *
 * Called by the web app after a message is queued and by the worker after a turn ends.
 */
export async function dispatchQueued(db: Db, sessionId: string): Promise<string | null> {
  return db.transaction(async (tx) => {
    await lockTurns(tx, sessionId);
    const [session] = await tx.select().from(sessions).where(eq(sessions.id, sessionId));
    if (!session) return null;
    const [busy] = await tx
      .select({ id: runs.id })
      .from(runs)
      .where(and(eq(runs.sessionId, sessionId), inArray(runs.blueprint, [...TURN_BLUEPRINTS]), inArray(runs.status, ["queued", "running", "taken_over"])))
      .limit(1);
    if (busy) return null;

    // Locked until the turn is committed: an edit or removal of a waiting message either lands
    // before this read or waits and then finds the message already sent.
    const waiting = await tx
      .select({ m: messages, authorName: users.name })
      .from(messages)
      .leftJoin(users, eq(users.id, messages.authorId))
      .where(and(eq(messages.sessionId, sessionId), eq(messages.status, "queued")))
      .orderBy(asc(messages.createdAt), asc(messages.id))
      .for("update", { of: messages });
    // A message goes out as a run created by its author, so the author must still be allowed to start
    // it: removed from the organization or the workspace's team, or no longer holding the permission,
    // their message is dropped and the session says why. Checked here, not only when it was sent,
    // because access can change while it waits (docs/architecture.md, "One turn at a time").
    const refusals = new Map<string, string | null>();
    const dropped: { id: string; authorName: string | null; reason: string }[] = [];
    const queue: QueuedTurnMessage[] = [];
    for (const { m, authorName } of waiting) {
      if (!m.meta.queued) continue;
      if (m.authorId) {
        const runsIn = m.meta.queued.address?.workspaceId ?? session.workspaceId;
        const key = `${m.authorId}:${m.meta.queued.mode}:${runsIn}`;
        if (!refusals.has(key)) refusals.set(key, await turnRefusal(tx, m.authorId, runsIn, m.meta.queued.mode));
        const reason = refusals.get(key);
        if (reason) {
          dropped.push({ id: m.id, authorName, reason });
          continue;
        }
      }
      queue.push({ id: m.id, authorId: m.authorId, authorName, content: m.content, createdAt: m.createdAt, ...m.meta.queued });
    }
    if (dropped.length) {
      await dropMessages(tx, dropped.map((d) => d.id));
      await tx.insert(messages).values(
        dropped.map((d) => ({ sessionId, role: "assistant" as const, kind: "event" as const, content: `A message from ${d.authorName ?? "someone"} was not sent to the agent: ${d.reason}.` })),
      );
    }
    const turn = nextTurn(queue);
    if (!turn) return null;

    // Without what the change's runs in other repositories said (gustwork#213): everyone who can open
    // this session reads the agent's answer, and they may not be allowed to open those workspaces.
    const history = await tx
      .select({ role: messages.role, kind: messages.kind, content: messages.content, authorName: users.name })
      .from(messages)
      .leftJoin(users, eq(users.id, messages.authorId))
      .leftJoin(runs, eq(runs.id, messages.runId))
      .where(and(eq(messages.sessionId, sessionId), eq(messages.status, "sent"), ne(messages.kind, "event"), or(isNull(messages.runId), eq(runs.workspaceId, session.workspaceId))))
      .orderBy(desc(messages.createdAt))
      .limit(20);
    const said = transcript(history.reverse());
    const shared = turn.planId || turn.address ? "" : await workspaceContext(tx, session.workspaceId, sessionId);
    // Addressing review feedback works on a pull request's branch, not on the conversation: it gets
    // the pull request and what the person asked, and reads the review threads itself (feedback.ts).
    const inputs: Record<string, unknown> = turn.address
      ? { prNumber: turn.address.pr, instructions: turn.question, ...(turn.address.comment ? { fixComment: turn.address.comment } : {}) }
      : turn.planId
        ? { question: turn.question, planId: turn.planId, ...(turn.threadIds ? { threadIds: turn.threadIds } : {}) }
        : { question: turn.question, history: shared ? `${said}\n\nOther plans in this workspace:\n${shared}` : said };
    if (turn.approvedToolCalls?.length) inputs.approvedToolCalls = turn.approvedToolCalls;
    // "Make this change": the worker hands the plan off when this run ends (short-path.ts).
    if (turn.short) inputs.shortPath = turn.short;
    if (turn.notShort) inputs.notShortPath = turn.notShort;

    const [run] = await tx
      .insert(runs)
      .values({
        workspaceId: turn.address?.workspaceId ?? session.workspaceId,
        sessionId,
        blueprint: turnBlueprint(turn.mode),
        inputs,
        providerId: turn.providerId,
        model: turn.model,
        harness: "auto",
        createdBy: turn.createdBy,
        // Feedback is addressed in the pull request's own environment; a question or a plan runs in the default one.
        environmentId: turn.address ? turn.address.environmentId : await defaultEnvironmentId(tx, { workspaceId: session.workspaceId, createdBy: turn.createdBy }),
        ...(turn.address ? { branch: turn.address.branch } : {}),
      })
      .returning({ id: runs.id });

    // The messages join the conversation now, in the order they were sent, after everything already there.
    for (const [i, id] of turn.messageIds.entries()) {
      await tx
        .update(messages)
        .set({ status: "sent", createdAt: sql`clock_timestamp() + ${i} * interval '1 millisecond'`, meta: sql`${messages.meta} - 'queued'` })
        .where(eq(messages.id, id));
    }
    // An answer to the agent's question: the question now points at the run that continues with it.
    if (turn.answers) {
      await tx
        .update(messages)
        .set({ meta: sql`${messages.meta} || ${JSON.stringify({ answeredBy: run!.id })}::jsonb` })
        .where(and(eq(messages.id, turn.answers), eq(messages.sessionId, sessionId)));
    }
    return run!.id;
  });
}

/**
 * Dispatches the session's queue and puts the new run on the run queue (`enqueue`), then tells
 * every open page. Call it wherever a turn may have become possible: after a message is queued,
 * and wherever a turn's run (research, plan, address-feedback) reaches a final state (it finished, was cancelled, or the
 * reaper gave up on it). Returns the id of the run it started, or null.
 *
 * A run that can't be enqueued has no job behind it and would hold the turn for good, so it is
 * failed here and the error is thrown on; whatever still waits goes out with the next call.
 */
export async function startNextTurn(db: Db, sessionId: string, enqueue: (runId: string) => Promise<unknown>): Promise<string | null> {
  try {
    // A run that was addressing review feedback may just have ended: its stack step moves on first.
    await settleAddressSteps(db, sessionId).catch((err) => console.error("[turns] could not update the stack step of an address run", err));
    const runId = await dispatchQueued(db, sessionId);
    if (!runId) return null;
    try {
      await enqueue(runId);
    } catch (err) {
      const error = `Could not queue the run: ${err instanceof Error ? err.message : String(err)}`;
      const [failed] = await db
        .update(runs)
        .set({ status: "failed", error, finishedAt: new Date() })
        .where(and(eq(runs.id, runId), eq(runs.status, "queued")))
        .returning({ id: runs.id });
      if (failed) await db.insert(messages).values({ sessionId, role: "assistant", content: `Run failed: ${error}`, runId });
      throw err;
    }
    return runId;
  } finally {
    await notifySession(db, sessionId);
  }
}

/**
 * Sessions where messages wait although no turn is queued or running, or where a stack step still says its
 * feedback is being addressed: whoever was to call `startNextTurn` died before it did, such as a worker that
 * had just written how a run ended (gustwork#376). The reaper calls it for them. Not for a message sent moments
 * ago, which its sender is still dispatching, nor for one from over a week ago: nobody expects its answer any more.
 */
export async function strandedSessions(db: Pick<Db, "select" | "selectDistinct">): Promise<string[]> {
  const turn = db
    .select({ id: runs.id })
    .from(runs)
    .where(and(eq(runs.sessionId, messages.sessionId), inArray(runs.blueprint, [...TURN_BLUEPRINTS]), inArray(runs.status, ["queued", "running", "taken_over"])));
  const rows = await db
    .selectDistinct({ sessionId: messages.sessionId })
    .from(messages)
    .where(and(eq(messages.status, "queued"), sql`${messages.meta} ? 'queued'`, sql`${messages.createdAt} between now() - interval '7 days' and now() - interval '15 seconds'`, notExists(turn)));
  return [...new Set([...rows.map((r) => r.sessionId), ...(await unsettledAddressSessions(db))])];
}

/**
 * Takes back everything a person still has waiting for the agent, in every session: call it in
 * the transaction that removes them, before cancelling their runs, so nothing of theirs becomes a
 * run afterwards. A question they had answered but whose answer never went out is open again for
 * someone else. Returns the sessions that changed, for `notifySession`.
 */
export async function dropQueuedMessages(tx: Pick<Db, "delete" | "update">, authorId: string): Promise<{ sessionId: string }[]> {
  return dropMessages(tx, and(eq(messages.authorId, authorId), eq(messages.status, "queued"))!);
}

/** Deletes waiting messages (by id, or matching `where`) and reopens the questions they answered. */
async function dropMessages(tx: Pick<Db, "delete" | "update">, which: string[] | SQL): Promise<{ sessionId: string }[]> {
  const where = Array.isArray(which) ? and(inArray(messages.id, which), eq(messages.status, "queued")) : which;
  const dropped = await tx.delete(messages).where(where).returning({ sessionId: messages.sessionId, meta: messages.meta });
  const questions = dropped.flatMap((m) => (m.meta.queued?.answers ? [m.meta.queued.answers] : []));
  if (questions.length) {
    await tx
      .update(messages)
      .set({ meta: sql`${messages.meta} - 'answeredById'` })
      .where(and(inArray(messages.id, questions), eq(messages.kind, "question"), sql`${messages.meta}->>'answeredBy' is null`));
  }
  return dropped.map((m) => ({ sessionId: m.sessionId }));
}

/**
 * Claims an agent's question for its first answer, in one statement: of two answers sent in the
 * same second, one wins. Call it in the transaction that starts or queues the answer's run.
 * False when someone else answered first.
 */
export async function claimQuestion(tx: Pick<Db, "update">, questionId: string, userId: string): Promise<boolean> {
  const [won] = await tx
    .update(messages)
    .set({ meta: sql`${messages.meta} || ${JSON.stringify({ answeredById: userId })}::jsonb` })
    .where(and(eq(messages.id, questionId), eq(messages.kind, "question"), sql`${messages.meta}->>'answeredById' is null`, sql`${messages.meta}->>'answeredBy' is null`))
    .returning({ id: messages.id });
  return !!won;
}

/**
 * Answers a question a research or plan run asked. The answer is a turn like any other, so it
 * goes through the queue: it starts at once when the agent is free, and waits when someone else's
 * turn started after the question (two turn runs never work in one session at a time).
 * The caller dispatches afterwards (`startNextTurn`). False when someone else answered first;
 * nothing is written then.
 */
export async function queueAnswer(
  db: Db,
  o: { questionId: string; sessionId: string; authorId: string; answer: string; request: QueuedRequest & { prompt: string } },
  /** Runs in the same transaction once the question is claimed: the web app records the answer's audit event here. */
  also?: (tx: Parameters<Parameters<Db["transaction"]>[0]>[0]) => Promise<void>,
): Promise<boolean> {
  return db.transaction(async (tx) => {
    if (!(await claimQuestion(tx, o.questionId, o.authorId))) return false;
    await also?.(tx);
    await tx.insert(messages).values({
      sessionId: o.sessionId,
      role: "user",
      content: o.answer,
      authorId: o.authorId,
      status: "queued",
      meta: { queued: { ...o.request, answers: o.questionId } },
    });
    return true;
  });
}

/** Postgres channel that carries "this session changed" between the worker and every web process. */
export const SESSION_CHANNEL = "gustwork_session";

/**
 * What travels on SESSION_CHANNEL.
 * - data: messages, activity, plans or comments changed; pages showing the session reload their data.
 * - presence: one tab's heartbeat (`beat`), or a tab that closed (`left`).
 */
export type SessionSignal = { s: string; k: "data" } | { s: string; k: "presence"; beat?: unknown; left?: string };

/** Tells every web process that a session changed. Never throws: live updates are a convenience, the data is already saved. */
export async function notifySession(db: Pick<Db, "execute">, signal: SessionSignal | string): Promise<void> {
  const payload = JSON.stringify(typeof signal === "string" ? { s: signal, k: "data" } : signal);
  try {
    await db.execute(sql`select pg_notify(${SESSION_CHANNEL}, ${payload})`);
  } catch (err) {
    console.error("[live] notify failed", err);
  }
}

/** The session a plan version belongs to, for notifying after a comment. */
export async function sessionOfPlanVersion(db: Pick<Db, "select">, planVersionId: string): Promise<string | null> {
  const [row] = await db
    .select({ sessionId: plans.sessionId })
    .from(planVersions)
    .innerJoin(plans, eq(plans.id, planVersions.planId))
    .where(eq(planVersions.id, planVersionId));
  return row?.sessionId ?? null;
}
