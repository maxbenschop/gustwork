import type { Blueprint } from "@gustwork/core";
import { CURRENT_ORGANIZATION, organizations, runs, sessions, type Db } from "@gustwork/db";
import { channelConfigFor, channelsFor, deliverDue, notify, publicUrl, wakeSnoozed, type NotifyInput } from "@gustwork/notify";
import { syncSessionThreads, type SlackClient } from "@gustwork/slack";
import { eq } from "drizzle-orm";

type Env = Record<string, string | undefined>;
type Run = typeof runs.$inferSelect;
export type Tx = Parameters<Parameters<Db["transaction"]>[0]>[0];
type RunNews = Pick<NotifyInput, "event" | "latest" | "body" | "actorId"> & { to?: NotifyInput["to"] };

export const DELIVERY_INTERVAL_MS = 15_000;

/** What a run is called in a notification when it has no session title. */
export const RUN_NAMES: Record<string, string> = {
  research: "Research",
  plan: "Plan",
  "implement-plan": "Implementation",
  "implement-stack": "Stacked implementation",
  "review-pr": "Pull request review",
};

/** Events that change what a Slack thread's status message says. Activity and logs don't. */
export const SLACK_EVENTS = new Set(["step.started", "question", "output", "pr.opened", "needs_human"]);

export interface NotificationsDeps {
  db: Db;
  blueprints: Map<string, Blueprint>;
  /** The install's Slack bot (GUSTWORK_SLACK_BOT_TOKEN), or null. */
  slack: SlackClient | null;
  env?: Env;
  log?: Pick<Console, "error">;
}

export type Notifications = ReturnType<typeof notifications>;

/*
 * Notifications (docs/notifications.md). The worker records inbox items for
 * run events and runs the delivery loop that sends due email and Slack
 * messages. A notification problem never fails a run. Slack threads that started
 * a session get their status message edited as the run moves (docs/integrations.md).
 */
export function notifications({ db, blueprints, slack, env = process.env, log = console }: NotificationsDeps) {
  /**
   * The channels of the organization being worked for: the environment's, with email from the
   * organization's own settings (Admin → Security, gustwork#235). Read each time, so a change there
   * needs no restart.
   */
  const channels = () => channelsFor(db, env);
  const configured = () => channelConfigFor(db, env);

  const organizationBaseUrl = async () => (await db.select({ baseUrl: organizations.baseUrl }).from(organizations).where(eq(organizations.id, CURRENT_ORGANIZATION)))[0]?.baseUrl;

  /** Links in email and Slack: the base URL of the organization being worked for, else GUSTWORK_URL. */
  const baseUrl = async () => publicUrl(await organizationBaseUrl(), env);

  /** Only a configured address, for links that outlive the moment (pull requests, issues): a localhost fallback there would be a dead link. */
  const configuredBaseUrl = async (): Promise<string | undefined> => {
    const own = await organizationBaseUrl();
    return own || env.GUSTWORK_URL ? publicUrl(own, env) : undefined;
  };

  /**
   * Puts what happened to a run in people's inboxes, as part of `tx`: the change and the word of it are stored
   * together or not at all. Returns the items to `send` once that is committed. If nobody does, because this
   * worker died, the delivery loop of any worker does. A notification problem never undoes the change.
   */
  async function recordRun(tx: Pick<Tx, "transaction">, run: Run, input: RunNews): Promise<string[]> {
    try {
      return await tx.transaction(async (own) => {
        const scoped = own as unknown as Db;
        const [s] = run.sessionId ? await own.select({ title: sessions.title }).from(sessions).where(eq(sessions.id, run.sessionId)) : [];
        const prNumber = typeof run.inputs.prNumber === "number" ? ` #${run.inputs.prNumber}` : "";
        return notify(
          scoped,
          {
            to: input.to ?? [run.createdBy],
            actorId: input.actorId,
            event: input.event,
            workspaceId: run.workspaceId,
            sessionId: run.sessionId,
            runId: run.id,
            title: s?.title ?? `${RUN_NAMES[run.blueprint] ?? run.blueprint}${prNumber}`,
            latest: input.latest,
            body: input.body,
            href: run.sessionId ? `/w/${run.workspaceId}/s/${run.sessionId}` : `/runs/${run.id}`,
          },
          await channelConfigFor(scoped, env),
        );
      });
    } catch (err) {
      log.error("[notify]", err);
      return [];
    }
  }

  /** Sends inbox items now rather than at the next sweep. */
  async function send(ids: string[]) {
    if (!ids.length) return;
    try {
      await deliverDue(db, await channels(), { baseUrl: await baseUrl(), ids });
    } catch (err) {
      log.error("[notify]", err);
    }
  }

  const notifyRun = async (run: Run, input: RunNews) => send(await recordRun(db, run, input));

  /** Every DELIVERY_INTERVAL_MS (via `forever`, which never overlaps ticks): wake snoozed items, send what is due. */
  async function deliveryTick() {
    await wakeSnoozed(db);
    await deliverDue(db, await channels(), { baseUrl: await baseUrl() });
  }

  /** Never throws: Slack being down must not fail or stall a run. */
  async function notifySlack(run: { sessionId: string | null }) {
    if (!slack || !run.sessionId) return;
    try {
      await syncSessionThreads(db, slack, run.sessionId, { baseUrl: await baseUrl(), stepsFor: (b) => blueprints.get(b)?.steps.length });
    } catch (err) {
      log.error(`[slack] could not update the threads of session ${run.sessionId}`, err);
    }
  }

  return { channels, configured, baseUrl, configuredBaseUrl, recordRun, send, notifyRun, deliveryTick, notifySlack };
}
