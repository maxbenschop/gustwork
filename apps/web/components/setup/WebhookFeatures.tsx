import { webhookFeatures, type FeatureState } from "@gustwork/forge-github";
import { Badge } from "@/components/StatusPill";
import { Time } from "@/components/Time";
import type { GitHubDelivery } from "@/lib/github-poll";

const TONE = { on: "ok", delayed: "neutral", off: "warn" } as const satisfies Record<FeatureState, string>;

/**
 * The GitHub features that need GitHub to tell Gustwork something happened, and whether each one
 * runs on this install (HALL-148): on when GitHub's webhook delivers its events, late while
 * Gustwork polls, or off. Shown on Admin → Setup and Admin → System.
 */
export function WebhookFeatures({ delivery, labelledBy }: { delivery: Pick<GitHubDelivery, "delivered" | "pollMinutes">; labelledBy?: string }) {
  const features = webhookFeatures(delivery.delivered, delivery.pollMinutes);
  return (
    <div className="table-wrap">
      <table className="table" aria-labelledby={labelledBy}>
        <thead>
          <tr>
            <th>Feature</th>
            <th>Status</th>
          </tr>
        </thead>
        <tbody>
          {features.map((f) => (
            <tr key={f.id}>
              <td>{f.name}</td>
              <td>
                <Badge tone={TONE[f.state]}>{f.detail}</Badge>
              </td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

/** GitHub's latest webhook delivery, when GitHub has one on record: a failed one shows a tunnel that stopped. */
export function LastDelivery({ delivery }: { delivery: Pick<GitHubDelivery, "lastDelivery"> }) {
  const last = delivery.lastDelivery;
  if (!last) return null;
  return (
    <p className="hint">
      GitHub&apos;s last webhook delivery: <Time date={last.at} />, {last.ok ? "delivered." : `failed: ${last.status}.`}
    </p>
  );
}

/** One sentence on how GitHub's events reach this install. */
export function deliverySummary(d: Pick<GitHubDelivery, "mode" | "delivered" | "pollMinutes" | "lastDelivery">, address: string): string {
  if (d.mode === "webhooks") return "GitHub delivers webhooks to Gustwork, so everything below is on.";
  const why =
    d.lastDelivery && !d.lastDelivery.ok
      ? `GitHub can't deliver webhooks to ${address || "this install"} (its last delivery failed)`
      : d.delivered.length
        ? "The App isn't subscribed to every event these features need"
        : address
          ? `GitHub can't reach ${address}`
          : "GitHub can't reach this install";
  if (d.mode === "polling") {
    const every = `every ${d.pollMinutes} minute${d.pollMinutes === 1 ? "" : "s"}`;
    return d.delivered.length ? `${why}, so Gustwork checks GitHub ${every} for the rest.` : `${why}, so Gustwork checks GitHub ${every} instead.`;
  }
  return `${why}, and polling is off (GUSTWORK_GITHUB_POLL_MINUTES), so the features marked off don't run.`;
}
