import { isHosted } from "@gustwork/db";
import { after } from "next/server";
import { verifySlackSignature } from "@gustwork/slack";
import { isStartReaction, replyFromSlack, slackClient, slackConfig, startFromSlack } from "@/lib/slack";

interface SlackEvent {
  type: string;
  subtype?: string;
  user?: string;
  bot_id?: string;
  text?: string;
  channel?: string;
  ts?: string;
  thread_ts?: string;
  reaction?: string;
  item?: { type: string; channel: string; ts: string };
}

/**
 * Slack's Events API. Answers within Slack's 3-second limit and does the work after the
 * response, so Slack doesn't retry; retries that arrive anyway are acknowledged and dropped.
 */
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
  let payload: { type: string; challenge?: string; event?: SlackEvent };
  try {
    payload = JSON.parse(raw);
  } catch {
    return Response.json({ error: "bad request" }, { status: 400 });
  }
  if (payload.type === "url_verification") return Response.json({ challenge: payload.challenge });
  if (req.headers.get("x-slack-retry-num")) return new Response(null, { status: 200 });
  const e = payload.event;
  if (payload.type !== "event_callback" || !e) return new Response(null, { status: 200 });

  after(async () => {
    try {
      if (e.type === "app_mention" && e.user && e.channel && e.ts) {
        await startFromSlack({ channel: e.channel, threadTs: e.thread_ts ?? e.ts, messageTs: e.ts, slackUserId: e.user, text: e.text ?? "" });
      } else if (e.type === "reaction_added" && e.user && e.reaction && isStartReaction(e.reaction) && e.item?.type === "message") {
        // The reacted-to message may be a reply; the session follows the thread it belongs to.
        const slack = slackClient();
        const msgs = slack ? await slack.replies(e.item.channel, e.item.ts).catch(() => []) : [];
        const target = msgs.find((m) => m.ts === e.item!.ts);
        await startFromSlack({ channel: e.item.channel, threadTs: target?.thread_ts ?? e.item.ts, messageTs: e.item.ts, slackUserId: e.user, text: "", reaction: e.reaction });
      } else if (e.type === "message" && !e.subtype && !e.bot_id && e.user && e.channel && e.thread_ts && e.thread_ts !== e.ts) {
        await replyFromSlack({ channel: e.channel, threadTs: e.thread_ts, slackUserId: e.user, text: e.text ?? "" });
      }
    } catch (err) {
      console.error("[slack] event failed:", err);
    }
  });
  return new Response(null, { status: 200 });
}
