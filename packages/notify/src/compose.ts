import type { OutgoingNotification } from "@gustwork/core";

/*
 * Message text for email and Slack. Everything here is plain text from the
 * database, some of it model output, so each format escapes it: HTML for
 * email, Slack's &, < and > for mrkdwn. Every message leads with the reason
 * and says why you got it.
 */

const clip = (s: string, n: number) => (s.length > n ? `${s.slice(0, n - 1).trimEnd()}…` : s);

const escapeHtml = (s: string) => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;").replace(/'/g, "&#39;");

export function emailSubject(items: OutgoingNotification[]): string {
  const [first] = items;
  if (items.length === 1 && first) return `${first.reason}: ${clip(first.title, 80)}`;
  const needsYou = items.filter((i) => i.tier === "needs_you").length;
  return needsYou ? `${needsYou} need you, ${items.length} updates in Gustwork` : `${items.length} updates in Gustwork`;
}

export function composeEmail(name: string, items: OutgoingNotification[]): { subject: string; text: string; html: string } {
  const subject = emailSubject(items);
  const text = [
    `Hi ${name},`,
    "",
    ...items.flatMap((i) => [
      `${i.reason}: ${i.title}${i.workspace ? ` (${i.workspace})` : ""}`,
      i.headline,
      ...(i.body ? ["", clip(i.body, 1200)] : []),
      "",
      `Open in Gustwork: ${i.url}`,
      i.because,
      ...(i.muteUrl ? [`Mute this session: ${i.muteUrl}`] : []),
      "",
      "—",
      "",
    ]),
    "Change what you get: notification settings in Gustwork.",
  ].join("\n");

  const block = (i: OutgoingNotification) => `
<div style="padding:16px 0;border-bottom:1px solid #e3e8ee">
  <div style="font-size:12px;font-weight:600;color:#1d63ed;text-transform:uppercase;letter-spacing:.04em">${escapeHtml(i.reason)}</div>
  <div style="font-size:16px;font-weight:600;color:#1a1f36;margin:4px 0">${escapeHtml(i.title)}${i.workspace ? ` <span style="font-weight:400;color:#697386">· ${escapeHtml(i.workspace)}</span>` : ""}</div>
  <div style="font-size:14px;color:#3c4257">${escapeHtml(i.headline)}</div>
  ${i.body ? `<div style="font-size:14px;color:#3c4257;white-space:pre-wrap;margin-top:8px;padding:8px 12px;background:#f6f8fa;border-radius:6px">${escapeHtml(clip(i.body, 1200))}</div>` : ""}
  <p style="margin:12px 0 4px"><a href="${escapeHtml(i.url)}" style="display:inline-block;padding:6px 12px;background:#1d63ed;color:#fff;border-radius:6px;text-decoration:none;font-weight:600;font-size:14px">${i.answerUrl ? "Answer in Gustwork" : "Open in Gustwork"}</a></p>
  <div style="font-size:12px;color:#697386">${escapeHtml(i.because)}${i.muteUrl ? ` <a href="${escapeHtml(i.muteUrl)}" style="color:#697386">Mute this session</a>` : ""}</div>
</div>`;
  const html = `<!doctype html><html><body style="margin:0;padding:24px;font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,sans-serif;color:#3c4257">
<div style="max-width:560px;margin:0 auto">
<p style="font-size:14px">Hi ${escapeHtml(name)},</p>
${items.map(block).join("")}
<p style="font-size:12px;color:#697386;margin-top:16px">Change what you get in your notification settings in Gustwork.</p>
</div></body></html>`;
  return { subject, text, html };
}

const escapeSlack = (s: string) => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");

/** A Slack DM: reason first, the item's name, the detail, and "Open in Gustwork" (plus "Answer" for agent questions). No approving from Slack. */
export function composeSlack(items: OutgoingNotification[]): { text: string; blocks: unknown[] } {
  const shown = items.slice(0, 10);
  const blocks: unknown[] = [];
  for (const i of shown) {
    blocks.push({
      type: "section",
      text: { type: "mrkdwn", text: clip(`*${escapeSlack(i.reason)}* · ${escapeSlack(i.title)}${i.workspace ? ` · ${escapeSlack(i.workspace)}` : ""}\n${escapeSlack(i.headline)}`, 2900) },
    });
    if (i.body) blocks.push({ type: "section", text: { type: "plain_text", text: clip(i.body, 2900), emoji: false } });
    const buttons = [{ type: "button", text: { type: "plain_text", text: "Open in Gustwork" }, url: i.url, action_id: `open-${blocks.length}` }];
    if (i.answerUrl) buttons.push({ type: "button", text: { type: "plain_text", text: "Answer" }, url: i.answerUrl, action_id: `answer-${blocks.length}` });
    blocks.push({ type: "actions", elements: buttons });
    blocks.push({ type: "context", elements: [{ type: "mrkdwn", text: `${escapeSlack(i.because)}${i.muteUrl ? ` <${i.muteUrl}|Mute this session>` : ""}` }] });
  }
  if (items.length > shown.length) {
    blocks.push({ type: "context", elements: [{ type: "mrkdwn", text: `And ${items.length - shown.length} more in your Gustwork inbox.` }] });
  }
  const [first] = items;
  const text = items.length === 1 && first ? `${first.reason}: ${first.title}. ${first.headline}` : `${items.length} updates in Gustwork`;
  return { text, blocks };
}
