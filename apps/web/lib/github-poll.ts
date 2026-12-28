import "server-only";
import { githubApps, isHosted, onCodeHost, withOrganization, workspaces } from "@gustwork/db";
import { RepoUnreachable } from "@gustwork/core";
import {
  APP_EVENTS,
  POLL_OVERLAP_MS,
  POLLED_EVENTS,
  deliveredEvents,
  deliveryMode,
  pollMinutes,
  pollRepository,
  type AppWebhookCheck,
  type DeliveryMode,
  type GitHubConnection,
} from "@gustwork/forge-github";
import { asc, eq } from "drizzle-orm";
import { webhookHostScope } from "./code-host";
import { db } from "./db";
import { githubConnection } from "./github";
import { webhookCheck } from "./github-webhook";
import { handleGitHubEvent } from "./github-events";
import { onceDelivered } from "./webhook-deliveries";

/**
 * Polling GitHub when webhooks can't arrive (HALL-148, docs/install.md "Trying Gustwork on a laptop").
 *
 * It runs for the App created from the setup checklist, with a webhook or without one (on localhost
 * or a private address): every GUSTWORK_GITHUB_POLL_MINUTES (2 by default, "off" turns it off) the web
 * app lists what changed in each workspace repository on GitHub and hands each event to the same
 * handler as the webhook route, under `onceDelivered`. Each event's key repeats when it is listed
 * again, by another web process or by a webhook (`githubEventKey`), so it is handled once.
 *
 * Each pass first asks GitHub what its webhook delivers (`webhookCheck`): the events the App is
 * subscribed to, while its latest delivery succeeded. Polling skips those and covers the rest, so a
 * webhook that is missing an event, was never made Active, or points at a tunnel that has stopped
 * leaves nothing silently off. Once the webhook delivers everything, a pass only moves
 * `polledUntil` on, ready to take over from there if deliveries start failing.
 *
 * Whether an App was created with a webhook says nothing about whether GitHub can deliver to it: a
 * name on a VPN, a Tailscale name or internal DNS looks public and isn't (HALL-157). So delivery
 * decides: until GitHub's latest delivery succeeds, Gustwork polls for the events.
 */

/** The App polling is for, or null: hosted, an App from .env, or none. */
async function polledApp() {
  if (isHosted() || process.env.GITHUB_APP_ID) return null;
  const [row] = await db.select().from(githubApps).orderBy(asc(githubApps.createdAt)).limit(1);
  return row ?? null;
}

/** How GitHub's events reach this install, for the setup and System pages. */
export interface GitHubDelivery {
  mode: DeliveryMode;
  /** The events GitHub's webhook delivers (`deliveredEvents`). */
  delivered: string[];
  pollMinutes: number | null;
  /** The events the App is subscribed to on GitHub, delivered or not. */
  subscribed: string[];
  /** GitHub's latest webhook delivery, when Gustwork asked: a failed one means GitHub can't reach this address. */
  lastDelivery: AppWebhookCheck["last"];
  /**
   * The App has a webhook, no delivery of it has failed, and GitHub doesn't deliver everything yet:
   * someone still has to tick Active or the events on GitHub, or GitHub hasn't sent anything yet.
   */
  waiting: boolean;
  /** The App is stored by the setup checklist, so Gustwork can add its webhook. */
  canAdd: boolean;
}

/** Whether Gustwork asks GitHub for events itself (`pollGitHub` below), without asking GitHub anything here. */
export async function githubPolls(): Promise<boolean> {
  if (isHosted() || process.env.GITHUB_APP_ID || pollMinutes(process.env.GUSTWORK_GITHUB_POLL_MINUTES) === null) return false;
  return (await db.select({ id: githubApps.id }).from(githubApps).limit(1)).length > 0;
}

/** Null: GitHub isn't connected. */
export async function githubDeliveryMode(): Promise<GitHubDelivery | null> {
  const fixed = (on: boolean): GitHubDelivery => ({ mode: on ? "webhooks" : "none", delivered: on ? [...APP_EVENTS] : [], subscribed: on ? [...APP_EVENTS] : [], pollMinutes: null, lastDelivery: null, waiting: false, canAdd: false });
  if (isHosted()) return fixed(true);
  const env = fixed(Boolean(process.env.GITHUB_WEBHOOK_SECRET));
  if (process.env.GITHUB_APP_ID) return env;
  const [row] = await db.select().from(githubApps).orderBy(asc(githubApps.createdAt)).limit(1);
  if (!row) return process.env.GITHUB_TOKEN ? env : null;
  const minutes = pollMinutes(process.env.GUSTWORK_GITHUB_POLL_MINUTES);
  const check = await webhookCheck(await githubConnection());
  const delivered = deliveredEvents(check);
  const mode = deliveryMode(delivered, minutes);
  const last = check?.last ?? null;
  // A failed delivery isn't waiting for anyone on GitHub: GitHub can't reach this address (HALL-157).
  const waiting = Boolean(row.webhookSecretEnc) && mode !== "webhooks" && !(last && !last.ok);
  return { mode, delivered, subscribed: check?.subscribed ?? [], pollMinutes: minutes, lastDelivery: last, waiting, canAdd: true };
}

/** What one poll did, for its log line and the tests. */
export interface PollResult {
  repos: number;
  handled: number;
  failed: string[];
}

/**
 * One pass over every workspace repository on GitHub. The first pass only records where polling
 * starts: what happened before Gustwork began polling is history, not work to start now.
 */
export async function pollGitHubOnce(now = new Date()): Promise<PollResult | null> {
  if (pollMinutes(process.env.GUSTWORK_GITHUB_POLL_MINUTES) === null) return null;
  const row = await polledApp();
  if (!row) return null;
  return withOrganization(row.organizationId, async () => {
    if (!row.polledUntil) {
      await db.update(githubApps).set({ polledUntil: now }).where(eq(githubApps.id, row.id));
      return { repos: 0, handled: 0, failed: [] };
    }
    const conn = await githubConnection();
    if (!conn?.app) return null;
    const delivered = new Set(deliveredEvents(await webhookCheck(conn)));
    const events = POLLED_EVENTS.filter((e) => !delivered.has(e));
    // The webhook delivers all of it: only keep the place, so a pass after deliveries fail looks back two minutes, not a day.
    if (!events.length) {
      await db.update(githubApps).set({ polledUntil: now }).where(eq(githubApps.id, row.id));
      return { repos: 0, handled: 0, failed: [] };
    }
    const scope = await webhookHostScope("github");
    const repos = [...new Map((await db.select({ repo: workspaces.repo }).from(workspaces).where(onCodeHost(scope))).map((w) => [w.repo.toLowerCase(), w.repo])).values()];
    // A day at most: after a long stop, old events are history too, and the listings stay short.
    const since = new Date(Math.max(row.polledUntil.getTime() - POLL_OVERLAP_MS, now.getTime() - 86_400_000));
    const result: PollResult = { repos: repos.length, handled: 0, failed: [] };
    let until = now;
    for (const repo of repos) {
      try {
        const found = await pollRepository(getter(conn, repo), repo, since, { events });
        let again = false;
        // A listing that was cut off: the next pass starts where it stopped.
        if (found.readUntil && found.readUntil < until) until = found.readUntil;
        for (const d of found) {
          // Remembered even when skipped: a refused /gustwork comment is refused (and audited) once, not on every pass that lists it.
          const res = await onceDelivered("github", d.key, () => handleGitHubEvent(d.event, d.payload), { rememberSkipped: true });
          if (res.status === 202) result.handled++;
          // GitHub couldn't say who may push, or another web process has it and may yet fail: look again next time.
          if (res.status === 503) again = true;
        }
        if (again) result.failed.push(repo);
      } catch (err) {
        // A repository the App isn't installed on can't be polled, now or later: nothing is lost by moving on.
        if (err instanceof RepoUnreachable) continue;
        result.failed.push(repo);
        console.error(`[github poll] could not read ${repo}`, err);
      }
    }
    // When a repository failed, the next pass looks at the same window again; the keys keep it from acting twice.
    if (!result.failed.length) await db.update(githubApps).set({ polledUntil: until }).where(eq(githubApps.id, row.id));
    return result;
  });
}

/** GETs from GitHub's API with a short-lived read-only installation token for `repo` (POLL_PERMISSIONS). */
function getter(conn: GitHubConnection, repo: string) {
  const auth = conn.auth({ poll: true });
  const app = conn.app!;
  return async (path: string) => {
    try {
      return await app.request("GET", path, undefined, await auth.token(repo));
    } catch (err) {
      // An expired or revoked token: the next pass mints a new one.
      auth.invalidate(repo);
      throw err;
    }
  };
}

const g = globalThis as unknown as { __gustworkGitHubPoll?: ReturnType<typeof setInterval> };

/**
 * Starts polling in this web process (instrumentation.ts). Every process polls; the delivery keys
 * make that safe. A pass that is still running when the next is due is skipped.
 */
export function startGitHubPolling(): void {
  const minutes = pollMinutes(process.env.GUSTWORK_GITHUB_POLL_MINUTES);
  if (minutes === null || isHosted() || g.__gustworkGitHubPoll) return;
  let running = false;
  const tick = async () => {
    if (running) return;
    running = true;
    try {
      const r = await pollGitHubOnce();
      if (r?.handled) console.log(`[github poll] started work for ${r.handled} event${r.handled === 1 ? "" : "s"} in ${r.repos} repositor${r.repos === 1 ? "y" : "ies"}`);
    } catch (err) {
      console.error("[github poll] failed", err);
    } finally {
      running = false;
    }
  };
  g.__gustworkGitHubPoll = setInterval(() => void tick(), minutes * 60_000);
  g.__gustworkGitHubPoll.unref?.();
  void tick();
}
