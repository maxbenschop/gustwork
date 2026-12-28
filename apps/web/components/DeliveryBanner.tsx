import { can } from "@gustwork/core";
import { TriangleAlert } from "lucide-react";
import { currentUser } from "@/lib/auth";
import { failingChannels } from "@/lib/notifications";
import { Time } from "./Time";

const HELP = { email: "Check the email settings on Admin → Security and the mail server.", slack: "Check GUSTWORK_SLACK_BOT_TOKEN and the Slack app's scopes." } as const;

/** Tells admins while email or Slack delivery is failing, so notifications never silently stop. */
export async function DeliveryBanner() {
  const me = await currentUser();
  if (!can(me, "manage_members")) return null;
  const failing = await failingChannels().catch(() => []);
  return failing.map((f) => (
    <div key={f.channel} className="banner" data-tone="bad" role="alert">
      <TriangleAlert size={18} />
      <div>
        <strong>
          {f.channel === "email" ? "Email" : "Slack"} delivery failing since{" "}
          <Time date={f.failingSince} mode="datetime" />
        </strong>
        {HELP[f.channel]} Notifications wait in people's inboxes and are retried every 5 minutes.
        {f.lastError && <pre>{f.lastError}</pre>}
      </div>
    </div>
  ));
}
