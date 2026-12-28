import { computeInsights, digestText, previousMonth, REVIEW_SLA_HOURS, type InsightsReport, type NotificationChannel, type OutgoingNotification } from "@gustwork/core";
import { loadInsightsData, users, type Db } from "@gustwork/db";
import { and, eq, inArray } from "drizzle-orm";

/**
 * The monthly Insights digest (docs/insights.md): on the first of the month, the organization's
 * owners and admins get last month's figures by email, next to the month before. Runs scoped to
 * one organization. Nothing is sent for a month without agent work, or without email set up.
 */
export async function sendInsightsDigest(db: Db, o: { email: NotificationChannel | undefined; baseUrl: string; now?: Date; slaHours?: number }): Promise<number> {
  if (!o.email) return 0;
  const now = o.now ?? new Date();
  const month = previousMonth(now);
  const before = previousMonth(month.from);
  const data = await loadInsightsData(db, { from: before.from, to: month.to, workspaceIds: null, followUpDays: 7 });
  const opts = { now, slaHours: o.slaHours ?? REVIEW_SLA_HOURS };
  const report = computeInsights(data, { ...opts, from: month.from, to: month.to });
  if (!report.runsStarted && !report.prsOpened && !report.prsMerged) return 0;
  const previous = computeInsights(data, { ...opts, from: before.from, to: before.to });
  const item = digestItem(report, previous, month.label, `${o.baseUrl.replace(/\/+$/, "")}/admin/insights?period=${month.key}`);

  const admins = await db
    .select({ name: users.name, email: users.email })
    .from(users)
    .where(and(inArray(users.role, ["owner", "admin"]), eq(users.status, "active")));
  let sent = 0;
  for (const a of admins) {
    if (!a.email) continue;
    try {
      await o.email.send({ name: a.name, email: a.email }, [item]);
      sent++;
    } catch (err) {
      console.error(`[insights] digest to ${a.email} failed`, err);
    }
  }
  return sent;
}

export function digestItem(report: InsightsReport, previous: InsightsReport | null, monthLabel: string, url: string): OutgoingNotification {
  const rate = report.mergeRate === null ? "" : `, ${Math.round(report.mergeRate * 100)}% merge rate`;
  return {
    event: "insights_digest",
    tier: "updates",
    reason: "Insights",
    title: `Agent work in ${monthLabel}`,
    headline: `${report.prsMerged} ${report.prsMerged === 1 ? "PR" : "PRs"} merged${rate}, ${report.activeUsers} active ${report.activeUsers === 1 ? "person" : "people"}.`,
    body: digestText(report, previous),
    workspace: null,
    url,
    answerUrl: null,
    muteUrl: null,
    because: "You're an owner or admin of this organization. Set GUSTWORK_INSIGHTS_DIGEST=off on the worker to stop these emails.",
  };
}
