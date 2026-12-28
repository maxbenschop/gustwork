import { messages, planVersions, plans, runEvents, runs, sessions, slackThreads, users, workspaces, type Db } from "@gustwork/db";
import { and, count, desc, eq, sql } from "drizzle-orm";
import type { SlackClient } from "./client";
import { questionElsewhereReply, questionReply, statusMessage, type RunState, type ThreadState } from "./status";

export type SlackThread = typeof slackThreads.$inferSelect;

export interface SyncOptions {
  /** Public URL of the web app, for "Open in Gustwork". */
  baseUrl: string;
  /** The number of steps in a blueprint, for "Implementing step 2 of 5". */
  stepsFor?: (blueprint: string) => number | undefined;
}

/** Loads what the status message shows for one thread's session. */
export async function loadThreadState(db: Db, thread: SlackThread, opts: SyncOptions): Promise<(ThreadState & { questionId?: string }) | null> {
  // A thread claimed by a start that hasn't made its session yet.
  if (!thread.sessionId) return null;
  const [s] = await db.select().from(sessions).where(eq(sessions.id, thread.sessionId));
  if (!s) return null;
  const [[ws], [starter], [run], [question], [plan]] = await Promise.all([
    db.select().from(workspaces).where(eq(workspaces.id, s.workspaceId)),
    thread.startedBy ? db.select({ name: users.name }).from(users).where(eq(users.id, thread.startedBy)) : Promise.resolve([]),
    db.select().from(runs).where(eq(runs.sessionId, s.id)).orderBy(desc(runs.createdAt)).limit(1),
    db
      .select()
      .from(messages)
      .where(and(eq(messages.sessionId, s.id), eq(messages.kind, "question"), sql`${messages.meta}->>'answeredBy' is null`, sql`${messages.meta}->>'answeredById' is null`))
      .orderBy(desc(messages.createdAt))
      .limit(1),
    db.select().from(plans).where(eq(plans.sessionId, s.id)).orderBy(desc(plans.createdAt)).limit(1),
  ]);
  const [version] = plan && plan.status !== "handed_off" ? await db.select().from(planVersions).where(eq(planVersions.planId, plan.id)).orderBy(desc(planVersions.version)).limit(1) : [];
  let step: number | undefined;
  if (run?.status === "running") {
    const [{ n } = { n: 0 }] = await db
      .select({ n: count() })
      .from(runEvents)
      .where(and(eq(runEvents.runId, run.id), sql`${runEvents.event}->>'type' = 'step.started'`));
    step = n;
  }
  // A question only counts while its run is the latest one: answering starts a new run.
  const openQuestion = question && run && question.runId === run.id ? question : undefined;
  // The run of a change's other repository is in that repository's workspace (gustwork#213).
  const elsewhere = openQuestion && run && run.workspaceId !== s.workspaceId ? await db.select({ repo: workspaces.repo }).from(workspaces).where(eq(workspaces.id, run.workspaceId)) : null;
  return {
    title: s.title,
    workspace: ws?.name ?? "unknown workspace",
    startedBy: starter ? starter.name : `<@${thread.startedBySlackId}>`,
    sessionUrl: `${opts.baseUrl.replace(/\/+$/, "")}/w/${s.workspaceId}/s/${s.id}`,
    run: run
      ? { id: run.id, blueprint: run.blueprint, status: run.status as RunState, prUrl: run.prUrl, step, steps: opts.stepsFor?.(run.blueprint) }
      : undefined,
    planReady: version ? { versionId: version.id, version: version.version } : undefined,
    question: elsewhere ? undefined : openQuestion?.content,
    questionIn: elsewhere ? (elsewhere[0]?.repo ?? "another repository") : undefined,
    redacted: thread.redacted,
    questionId: openQuestion?.id,
  };
}

/**
 * Brings one thread up to date: edits the status message in place (posting it the first
 * time), and posts a new reply only for a question that hasn't been posted yet.
 */
export async function syncThread(db: Db, slack: SlackClient, thread: SlackThread, opts: SyncOptions): Promise<void> {
  const state = await loadThreadState(db, thread, opts);
  if (!state) return;
  const msg = statusMessage(state);
  if (thread.statusTs) {
    await slack.update({ channel: thread.channelId, ts: thread.statusTs, ...msg });
  } else {
    const { ts } = await slack.postMessage({ channel: thread.channelId, thread_ts: thread.threadTs, ...msg });
    await db.update(slackThreads).set({ statusTs: ts }).where(eq(slackThreads.id, thread.id));
  }
  if (state.questionId && (state.question || state.questionIn) && state.questionId !== thread.lastQuestionId) {
    // Claim the question first, so two syncs racing each other post it once.
    const claimed = await db
      .update(slackThreads)
      .set({ lastQuestionId: state.questionId })
      .where(and(eq(slackThreads.id, thread.id), sql`${slackThreads.lastQuestionId} is distinct from ${state.questionId}`))
      .returning({ id: slackThreads.id });
    const text = state.question ? questionReply(thread.startedBySlackId, state.question) : questionElsewhereReply(thread.startedBySlackId, state.questionIn!, state.sessionUrl);
    if (claimed.length) await slack.postMessage({ channel: thread.channelId, thread_ts: thread.threadTs, text });
  }
}

/** Syncs every Slack thread that follows a session. Never throws: Slack being down must not fail a run. */
export async function syncSessionThreads(db: Db, slack: SlackClient, sessionId: string, opts: SyncOptions): Promise<void> {
  try {
    const threads = await db.select().from(slackThreads).where(eq(slackThreads.sessionId, sessionId));
    for (const t of threads) await syncThread(db, slack, t, opts);
  } catch (err) {
    console.error("[slack] sync failed:", err instanceof Error ? err.message : err);
  }
}

/**
 * Reads GUSTWORK_SLACK_BOT_TOKEN, GUSTWORK_SLACK_SIGNING_SECRET and GUSTWORK_URL. Null when Slack isn't set up.
 * `apiUrl` is GUSTWORK_SLACK_API_URL, for a Slack-compatible API at another address (the end-to-end suite's mock).
 */
export function slackConfigFromEnv(env: Record<string, string | undefined>) {
  const botToken = env.GUSTWORK_SLACK_BOT_TOKEN?.trim();
  const signingSecret = env.GUSTWORK_SLACK_SIGNING_SECRET?.trim();
  if (!botToken || !signingSecret) return null;
  return { botToken, signingSecret, baseUrl: (env.GUSTWORK_URL || "http://localhost:3000").replace(/\/+$/, ""), apiUrl: slackApiUrlFromEnv(env) };
}

/** GUSTWORK_SLACK_API_URL without a trailing slash, or undefined for Slack itself (https://slack.com/api). */
export function slackApiUrlFromEnv(env: Record<string, string | undefined>): string | undefined {
  return env.GUSTWORK_SLACK_API_URL?.trim().replace(/\/+$/, "") || undefined;
}
