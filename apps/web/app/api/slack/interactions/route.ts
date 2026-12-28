import { isHosted } from "@gustwork/db";
import { after } from "next/server";
import { verifySlackSignature } from "@gustwork/slack";
import { buttonFromSlack, slackConfig } from "@/lib/slack";

interface BlockActions {
  type: string;
  user: { id: string };
  channel?: { id: string };
  container?: { channel_id?: string; thread_ts?: string; message_ts?: string };
  message?: { ts: string; thread_ts?: string };
  actions?: { action_id: string; value?: string }[];
}

/** Button clicks on Gustwork's status messages. */
export async function POST(req: Request) {
  // One Slack connection per install: not offered on hosted Gustwork, where it would be shared (docs/hosted.md, "Out of scope").
  if (isHosted()) return Response.json({ error: "Slack isn't available on hosted Gustwork" }, { status: 404 });
  const cfg = slackConfig();
  if (!cfg) return Response.json({ error: "Slack isn't connected." }, { status: 404 });
  const raw = await req.text();
  const ok = verifySlackSignature({
    signingSecret: cfg.signingSecret,
    body: raw,
    timestamp: req.headers.get("x-slack-request-timestamp"),
    signature: req.headers.get("x-slack-signature"),
  });
  if (!ok) return Response.json({ error: "bad signature" }, { status: 401 });
  let payload: BlockActions;
  try {
    payload = JSON.parse(new URLSearchParams(raw).get("payload") ?? "{}");
  } catch {
    return Response.json({ error: "bad request" }, { status: 400 });
  }
  const action = payload.actions?.[0];
  const channel = payload.channel?.id ?? payload.container?.channel_id;
  const threadTs = payload.message?.thread_ts ?? payload.container?.thread_ts;
  if (payload.type === "block_actions" && action && channel && threadTs) {
    after(() =>
      buttonFromSlack({ actionId: action.action_id, value: action.value ?? "", channel, threadTs, slackUserId: payload.user.id }).catch((err) => console.error("[slack] button failed:", err)),
    );
  }
  return new Response(null, { status: 200 });
}
