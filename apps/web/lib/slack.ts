import "server-only";
import { check, checkWorkspaceAccess, ForbiddenError } from "@gustwork/core";
import { guestsOf, messages, runs, sessions, slackChannels, slackThreads, teams, workspaces } from "@gustwork/db";
import {
  ACTION_CANCEL,
  ACTION_HAND_OFF,
  parseRequest,
  redactThreadText,
  isShipReaction,
  SHIP_REACTION,
  SlackClient,
  START_REACTION,
  slackConfigFromEnv,
  startMode,
  syncThread,
  threadContext,
  titleFrom,
  type SlackThread,
} from "@gustwork/slack";
import { and, desc, eq, isNull } from "drizzle-orm";
import { inVisibleWorkspaces } from "./access";
import { baseUrl } from "./api";
import { actorByEmail, type CurrentUser } from "./auth";
import { db } from "./db";
import { resolveModelChoice } from "./policy";
import { answerQuestionFor, cancelRunFor, handOffFor, handOffTextFor, openQuestion, sendMessageFor, startSessionFor, type AnswerOutcome } from "./work";

/*
 * Slack: mention Gustwork in a thread, or react with :gustwork: (plan first) or
 * :gustwork-ship: (implement), to start a session with the thread as context.
 * Gustwork keeps one status message per thread and replies only when a person
 * must act. See docs/integrations.md.
 */

export const slackConfig = () => slackConfigFromEnv(process.env);

const g = globalThis as unknown as { __gustworkSlack?: { client: SlackClient; token: string; bot?: Promise<{ userId: string; botId?: string }> } };

export function slackClient(): SlackClient | null {
  const cfg = slackConfig();
  if (!cfg) return null;
  if (g.__gustworkSlack?.token !== cfg.botToken) g.__gustworkSlack = { client: new SlackClient(cfg.botToken, fetch, cfg.apiUrl), token: cfg.botToken };
  return g.__gustworkSlack.client;
}

/** Gustwork's own bot user, so its messages are left out of thread context and never trigger anything. */
async function botIdentity(slack: SlackClient) {
  g.__gustworkSlack!.bot ??= slack.authTest().then((r) => ({ userId: r.user_id, botId: r.bot_id }));
  return g.__gustworkSlack!.bot.catch((err) => {
    g.__gustworkSlack!.bot = undefined;
    throw err;
  });
}

export async function syncSlackThread(thread: SlackThread) {
  const slack = slackClient();
  if (!slack) return;
  try {
    await syncThread(db, slack, thread, { baseUrl: await baseUrl() });
  } catch (err) {
    console.error("[slack] sync failed:", err);
  }
}

/** Matches a Slack user to a Gustwork member by email. Null when they aren't one. */
async function gustworkUser(slack: SlackClient, slackUserId: string): Promise<{ actor: CurrentUser | null; email?: string }> {
  const u = await slack.userInfo(slackUserId);
  const email = u.profile?.email;
  return { actor: email ? await actorByEmail(email) : null, email };
}

const tell = (slack: SlackClient, channel: string, user: string, threadTs: string, text: string) =>
  slack.postEphemeral({ channel, user, thread_ts: threadTs, text }).catch((err) => console.error("[slack] ephemeral failed:", err));

const notLinked = (email?: string) =>
  `Link your Slack account to Gustwork: ${email ? `no Gustwork member has the email ${email}` : "Gustwork can't see your Slack email"}. Ask an admin to add you under Settings > People with the email you use in Slack.`;

const findThread = async (channel: string, threadTs: string) =>
  (await db.select().from(slackThreads).where(and(eq(slackThreads.channelId, channel), eq(slackThreads.threadTs, threadTs))))[0];

export interface SlackStart {
  channel: string;
  /** The thread's parent message. */
  threadTs: string;
  /** The message that was mentioned in or reacted to. */
  messageTs: string;
  slackUserId: string;
  /** Mention text; empty for a reaction. */
  text: string;
  reaction?: string;
}

/** A mention or reaction: starts a session, or adds a follow-up to the thread's session. */
export async function startFromSlack(start: SlackStart): Promise<void> {
  const slack = slackClient();
  if (!slack) return;
  const { channel, threadTs, slackUserId } = start;
  const bot = await botIdentity(slack);
  if (slackUserId === bot.userId) return;
  const { actor, email } = await gustworkUser(slack, slackUserId);
  if (!actor) return tell(slack, channel, slackUserId, threadTs, notLinked(email));

  const parsed = parseRequest(start.text, bot.userId);
  const existing = await findThread(channel, threadTs);
  if (existing) return followUp(slack, existing, actor, start, parsed.prompt);

  const [mapping] = await db.select().from(slackChannels).where(eq(slackChannels.channelId, channel));
  const wsRef = parsed.workspace;
  const all = await db.select({ ws: workspaces, teamName: teams.name }).from(workspaces).leftJoin(teams, eq(workspaces.teamId, teams.id));
  const found = wsRef
    ? all.find(({ ws }) => ws.name.toLowerCase() === wsRef.toLowerCase() || ws.repo.toLowerCase() === wsRef.toLowerCase())
    : all.find(({ ws }) => ws.id === mapping?.workspaceId);
  // A workspace the person can't see is answered like one that doesn't exist, so names don't leak by workspace=.
  const access = found ? checkWorkspaceAccess(actor, { teamId: found.ws.teamId, teamName: found.teamName, guests: await guestsOf(db, found.ws.id) }) : null;
  if (!found || (wsRef && !access?.allowed)) {
    const why = wsRef ? `there's no workspace named "${wsRef}" that you can open` : `<#${channel}> isn't mapped to a workspace`;
    return tell(slack, channel, slackUserId, threadTs, `Couldn't start: ${why}. Add workspace=<name> or ask an admin to map this channel.`);
  }
  const ws = found.ws;
  if (!access!.allowed) return tell(slack, channel, slackUserId, threadTs, `You don't have access to the ${ws.name} workspace in Gustwork. ${access!.reason}`);
  const mode = startMode({ implement: parsed.implement, reaction: start.reaction, channelDefault: mapping?.workspaceId === ws.id ? mapping.defaultMode : "plan" });
  const decision = check(actor, mode === "implement" ? "hand_off" : "write_plans");
  if (!decision.allowed) return tell(slack, channel, slackUserId, threadTs, `You don't have access to start this in the ${ws.name} workspace in Gustwork: ${decision.reason}`);

  // Claim the thread before starting anything: of two starts in the same second (a mention and a
  // reaction), one makes the session and the other becomes a follow-up of it.
  const [claim] = await db
    .insert(slackThreads)
    .values({ channelId: channel, threadTs, startedBy: actor.id, startedBySlackId: slackUserId })
    .onConflictDoNothing()
    .returning();
  if (!claim) {
    const other = await findThread(channel, threadTs);
    return other ? followUp(slack, other, actor, start, parsed.prompt) : undefined;
  }

  // A first reply within a few seconds; it becomes the status message.
  let statusTs: string | undefined;
  try {
    ({ ts: statusTs } = await slack.postMessage({ channel, thread_ts: threadTs, text: `Starting a session in ${ws.name}` }));
    await db.update(slackThreads).set({ statusTs }).where(eq(slackThreads.id, claim.id));
    const thread = await slack.replies(channel, threadTs);
    const context = threadContext(thread, { botUserId: bot.userId, botId: bot.botId });
    const target = thread.find((m) => m.ts === start.messageTs);
    const asked = redactThreadText((parsed.prompt || (start.reaction ? target?.text : "") || "").replace(/<@([A-Z0-9]+)>/g, "@$1"));
    const request = asked.text.trim() || "Read the Slack thread below and do what it asks.";
    const title = titleFrom(request);
    const slackContext = `Slack thread this request came from (secrets and customer data removed):\n${context.text}`;
    const model = await resolveModelChoice(actor, { teamId: ws.teamId, teamName: found.teamName });
    let blocked: string | null = null;
    let sessionId: string;
    if (mode === "implement") {
      const r = await handOffTextFor(actor, ws.id, { plan: `# ${title}\n\n${request}\n\n## Slack thread\n\n${context.text}`, title, request, model, stacked: false }, "slack");
      sessionId = r.session.id;
      blocked = r.blocked;
    } else {
      const r = await startSessionFor(actor, ws.id, { mode: "plan", question: request, title, model, prompt: `${request}\n\n${slackContext}` }, "slack");
      sessionId = r.session.id;
    }
    const [row] = await db
      .update(slackThreads)
      .set({ sessionId, redacted: context.redacted || asked.redacted })
      .where(eq(slackThreads.id, claim.id))
      .returning();
    if (row) await syncSlackThread(row);
    // Implement asked, but the workspace wants the plan approved first: it waits in Gustwork for review.
    if (blocked) await slack.postMessage({ channel, thread_ts: threadTs, text: `<@${slackUserId}> Saved the plan for review, not handed off: ${blocked}` });
  } catch (err) {
    // Free the thread, so a new mention can try again.
    await db.delete(slackThreads).where(and(eq(slackThreads.id, claim.id), isNull(slackThreads.sessionId))).catch(() => {});
    const message = err instanceof ForbiddenError ? `You don't have access: ${err.message}` : `Couldn't start: ${err instanceof Error ? err.message : String(err)}`;
    if (statusTs) await slack.update({ channel, ts: statusTs, text: `Failed  ${message}` }).catch(() => {});
    else await tell(slack, channel, slackUserId, threadTs, message);
  }
}

const answered = (r: AnswerOutcome) => (r.ok ? "Answer sent to the agent" : `${r.answeredFirstBy} answered first, so your answer wasn't sent.`);

/** A second mention in a thread: answers an open question, or continues the session. */
async function followUp(slack: SlackClient, thread: SlackThread, actor: CurrentUser, start: SlackStart, prompt: string) {
  if (!thread.sessionId) return tell(slack, thread.channelId, start.slackUserId, thread.threadTs, "Gustwork is still starting a session for this thread. Mention it again in a moment.");
  if (!prompt) return tell(slack, thread.channelId, start.slackUserId, thread.threadTs, "Gustwork is already following this thread. Mention it with a request to add a follow-up.");
  const sessionId = thread.sessionId;
  try {
    const q = await openQuestion(sessionId);
    if (q) {
      const r = await answerQuestionFor(actor, q.id, { text: prompt }, "slack");
      await slack.postMessage({ channel: thread.channelId, thread_ts: thread.threadTs, text: answered(r) });
    } else {
      const [last] = await db.select({ blueprint: runs.blueprint }).from(runs).where(eq(runs.sessionId, sessionId)).orderBy(desc(runs.createdAt)).limit(1);
      const [row] = await db
        .select({ id: workspaces.id, teamId: workspaces.teamId, teamName: teams.name })
        .from(sessions)
        .innerJoin(workspaces, eq(sessions.workspaceId, workspaces.id))
        .leftJoin(teams, eq(workspaces.teamId, teams.id))
        .where(eq(sessions.id, sessionId));
      const model = await resolveModelChoice(actor, row ?? { teamId: null });
      await sendMessageFor(actor, sessionId, { mode: last?.blueprint === "research" ? "research" : "plan", question: prompt, model }, "slack");
    }
    await syncSlackThread(thread);
  } catch (err) {
    await tell(slack, thread.channelId, start.slackUserId, thread.threadTs, `Couldn't send that to the agent: ${err instanceof Error ? err.message : String(err)}`);
  }
}

/**
 * A plain reply in a followed thread. It becomes the answer when the agent is waiting
 * on a question and the reply comes from the person who started the session.
 */
export async function replyFromSlack(reply: { channel: string; threadTs: string; slackUserId: string; text: string }): Promise<void> {
  const slack = slackClient();
  if (!slack || !reply.text.trim()) return;
  const thread = await findThread(reply.channel, reply.threadTs);
  if (!thread) return;
  const bot = await botIdentity(slack);
  if (reply.slackUserId === bot.userId || reply.text.includes(`<@${bot.userId}>`)) return; // mentions are handled as app_mention
  if (reply.slackUserId !== thread.startedBySlackId || !thread.sessionId) return;
  const q = await openQuestion(thread.sessionId);
  if (!q) return;
  const { actor, email } = await gustworkUser(slack, reply.slackUserId);
  if (!actor) return tell(slack, reply.channel, reply.slackUserId, reply.threadTs, notLinked(email));
  try {
    const r = await answerQuestionFor(actor, q.id, { text: reply.text.trim() }, "slack");
    await slack.postMessage({ channel: reply.channel, thread_ts: reply.threadTs, text: answered(r) });
    await syncSlackThread(thread);
  } catch (err) {
    await tell(slack, reply.channel, reply.slackUserId, reply.threadTs, `Couldn't send your answer: ${err instanceof Error ? err.message : String(err)}`);
  }
}

/** Buttons on the status message: "Hand off to agent" and "Cancel". */
export async function buttonFromSlack(click: { actionId: string; value: string; channel: string; threadTs: string; slackUserId: string }): Promise<void> {
  const slack = slackClient();
  if (!slack) return;
  const thread = await findThread(click.channel, click.threadTs);
  if (!thread?.sessionId) return;
  const { actor, email } = await gustworkUser(slack, click.slackUserId);
  if (!actor) return tell(slack, click.channel, click.slackUserId, click.threadTs, notLinked(email));
  try {
    if (click.actionId === ACTION_HAND_OFF) {
      // Only a plan version of this thread's own session can be handed off from its buttons.
      const [owned] = await db
        .select({ id: messages.id })
        .from(messages)
        .where(and(eq(messages.sessionId, thread.sessionId), eq(messages.planVersionId, click.value)))
        .limit(1);
      if (!owned) throw new Error("that plan isn't part of this thread's session");
      const [row] = await db
        .select({ id: workspaces.id, teamId: workspaces.teamId, teamName: teams.name })
        .from(sessions)
        .innerJoin(workspaces, eq(sessions.workspaceId, workspaces.id))
        .leftJoin(teams, eq(workspaces.teamId, teams.id))
        .where(eq(sessions.id, thread.sessionId));
      // The same gate as the web app's "Hand off": access, the approval rule, one hand-off per version.
      await handOffFor(actor, click.value, { model: await resolveModelChoice(actor, row ?? { teamId: null }), stacked: true }, "slack");
    } else if (click.actionId === ACTION_CANCEL) {
      const [run] = await db.select({ sessionId: runs.sessionId }).from(runs).where(eq(runs.id, click.value));
      if (run?.sessionId !== thread.sessionId) throw new Error("that run isn't part of this thread's session");
      const { cancelled } = await cancelRunFor(actor, click.value, "slack");
      if (!cancelled) await tell(slack, click.channel, click.slackUserId, click.threadTs, "That run already finished, so there's nothing to cancel.");
    } else {
      return;
    }
    await syncSlackThread(thread);
  } catch (err) {
    await tell(slack, click.channel, click.slackUserId, click.threadTs, err instanceof ForbiddenError ? `You don't have access: ${err.message}` : `Couldn't do that: ${err instanceof Error ? err.message : String(err)}`);
  }
}

export const isStartReaction = (r: string) => r === START_REACTION || isShipReaction(r);

/** The session's workspace name, for the integrations page. */
export async function threadsForAdmin(limit = 20) {
  return db
    .select({ thread: slackThreads, title: sessions.title, workspace: workspaces.name, workspaceId: workspaces.id })
    .from(slackThreads)
    .innerJoin(sessions, eq(slackThreads.sessionId, sessions.id))
    .innerJoin(workspaces, eq(sessions.workspaceId, workspaces.id))
    .where(await inVisibleWorkspaces(workspaces.id))
    .orderBy(desc(slackThreads.createdAt))
    .limit(limit);
}
