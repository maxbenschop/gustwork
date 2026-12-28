import { appliesTo, budgetMessage, checkBudgets, exhausted, hardStop, monthKey, reachedAlerts, unpricedProblem } from "@gustwork/core";
import { budgetAlerts, budgetsWithSpend, businessUnitAdmins, explicitOrganization, openSecret, runProblem, teamMembers, users, type Db } from "@gustwork/db";
import { priceFor, type Route } from "@gustwork/gateway";
import { deliverDue, notify } from "@gustwork/notify";
import { and, eq, inArray } from "drizzle-orm";
import type { Notifications } from "./notifications";
import type { Billing } from "./run-checks";
import { postBudgetAlert } from "./slack-webhook";

type BudgetWithSpend = Awaited<ReturnType<typeof budgetsWithSpend>>[number];

/** An eval belongs to no team, so team, unit and person budgets don't see it. */
export const NO_TEAM = { teamId: null, unitId: null, userId: null } as const;

const BUDGET_CACHE_MS = 15_000;

export interface BudgetsDeps {
  db: Db;
  notifications: Pick<Notifications, "configured" | "channels" | "baseUrl">;
  postToSlack?: (webhook: string, text: string) => Promise<unknown>;
  log?: Pick<Console, "log" | "error">;
  now?: () => number;
}

export type Budgets = ReturnType<typeof budgets>;

/*
 * Budgets (#16, docs/access-and-budgets.md). This month's budgets with their
 * spend, cached briefly so busy runs don't query on every model call. Spend is
 * the gateway's own estimate in model_calls, plus sandbox time for budgets that
 * count it (gustwork#224); a run counts toward its billed team, that team's
 * business unit and the person who started it.
 */
export function budgets({ db, notifications, postToSlack = postBudgetAlert, log = console, now = Date.now }: BudgetsDeps) {
  /** By organization: on hosted one worker works for many (gustwork#455). */
  const cache = new Map<string, { at: number; value: Promise<BudgetWithSpend[]> }>();
  const organization = () => explicitOrganization() ?? "";
  function current() {
    const org = organization();
    const hit = cache.get(org);
    if (hit && now() - hit.at <= BUDGET_CACHE_MS) return hit.value;
    const value = budgetsWithSpend(db);
    value.catch(() => cache.get(org)?.value === value && cache.delete(org));
    cache.set(org, { at: now(), value });
    return value;
  }

  /** Why a model route must be skipped or the run stopped, from the gateway's preflight. */
  async function preflight(route: Route, billed: Billing): Promise<string | undefined> {
    const all = await current();
    // A blocking org, team, person or unit budget well past 100% stops the run (HARD_STOP): runs in progress may finish their step, not run on forever.
    const stop = hardStop(all, { ...billed, providerId: route.providerId }, new Date(now()));
    if (stop) return stop;
    // A spent provider budget skips that provider, so the gateway falls back to the next model.
    const provider = all.find((b) => b.scope === "provider" && b.blocks && b.scopeId === route.providerId && exhausted(b));
    if (provider) return `${route.providerName} has used its monthly budget of $${provider.amountUsd}`;
    // No budget would ever see what a model without a price spends, so none that stops work lets it run (gustwork#398).
    return priceFor(route.model, route.prices, route) ? undefined : unpricedProblem(route.model, all, { ...billed, providerId: route.providerId });
  }

  /** For a PR stack between steps (docs/decisions.md #4): a fresh look, not the cache. */
  async function gate(billed: Billing, providerId: string | null): Promise<string | null> {
    // Hosted: the plan's sandbox hours (a trial's allowance, or this month's) stop new work the same way (decision 4).
    const plan = await runProblem(db);
    if (plan) return plan;
    const d = checkBudgets(await budgetsWithSpend(db), { ...billed, providerId }, new Date(now()));
    return d.allowed ? null : d.reason;
  }

  /**
   * Who hears of a budget alert, in their inbox (and by email and Slack per their settings): a team's
   * leads; for a person's budget, the person and the leads of their teams; for a business unit's, its
   * admins (gustwork#224). And, if chosen, everyone who may manage budgets, who always hear of the
   * organization's and providers' budgets.
   */
  async function recipients(b: BudgetWithSpend): Promise<string[]> {
    const to: string[] = [];
    if (b.row.notifyLeads && b.scope === "team" && b.scopeId) {
      const leads = await db.select({ userId: teamMembers.userId }).from(teamMembers).where(and(eq(teamMembers.teamId, b.scopeId), eq(teamMembers.lead, true)));
      to.push(...leads.map((l) => l.userId));
    }
    if (b.row.notifyLeads && b.scope === "person" && b.scopeId) {
      const mine = db.select({ teamId: teamMembers.teamId }).from(teamMembers).where(eq(teamMembers.userId, b.scopeId));
      const leads = await db.select({ userId: teamMembers.userId }).from(teamMembers).where(and(inArray(teamMembers.teamId, mine), eq(teamMembers.lead, true)));
      to.push(b.scopeId, ...leads.map((l) => l.userId));
    }
    if (b.row.notifyLeads && b.scope === "unit" && b.scopeId) {
      const admins = await db.select({ userId: businessUnitAdmins.userId }).from(businessUnitAdmins).where(eq(businessUnitAdmins.unitId, b.scopeId));
      to.push(...admins.map((a) => a.userId));
    }
    if (b.row.notifyAdmins || b.scope === "org" || b.scope === "provider") {
      const admins = await db.select({ id: users.id }).from(users).where(and(inArray(users.role, ["owner", "admin"]), eq(users.status, "active")));
      to.push(...admins.map((a) => a.id));
    }
    return [...new Set(to)];
  }

  async function notifyBudget(b: BudgetWithSpend, workspaceId: string, text: string) {
    const to = await recipients(b);
    if (!to.length) return;
    try {
      const due = await notify(db, { to, event: "budget_alert", workspaceId, sessionId: null, runId: null, title: `${b.name} budget`, latest: text, href: "/admin/usage" }, await notifications.configured());
      if (due.length) await deliverDue(db, await notifications.channels(), { baseUrl: await notifications.baseUrl(), ids: due });
    } catch (err) {
      log.error("[notify] budget alert", err);
    }
  }

  /**
   * Sends each alert level a budget has reached and hasn't sent this month. The
   * budget_alerts primary key makes each level fire once, even with several
   * workers; comparing "every level reached" rather than "levels this call
   * crossed" means two runs crossing a level together still alert.
   */
  const alerting = new Set<string>();
  async function sendAlerts(workspaceId: string, billed: Billing, providerId: string | null) {
    const org = organization();
    if (alerting.has(org)) return; // one sweep at a time per organization; the next priced call sweeps again
    alerting.add(org);
    try {
      const at = new Date(now());
      const month = monthKey(at);
      for (const b of await current()) {
        if (!appliesTo(b, { ...billed, providerId })) continue;
        for (const percent of reachedAlerts(b)) {
          const [fresh] = await db.insert(budgetAlerts).values({ budgetId: b.id, month, percent }).onConflictDoNothing().returning();
          if (!fresh) continue;
          const blocked = percent >= 100 && b.blocks;
          const text = `${budgetMessage(b, at)}${blocked ? (b.scope === "provider" ? " Calls now go to its fallback models." : " New sessions and hand-offs are paused until next month; runs in progress finish.") : ""}`;
          log.log(`[budget] ${text}`);
          await notifyBudget(b, workspaceId, text);
          if (b.row.slackWebhookEnc) await postToSlack(await openSecret(db, b.row.organizationId, b.row.slackWebhookEnc), text);
        }
      }
    } catch (err) {
      log.error("[budget] alert failed", err);
    } finally {
      alerting.delete(org);
    }
  }

  return { current, preflight, gate, sendAlerts, recipients };
}
