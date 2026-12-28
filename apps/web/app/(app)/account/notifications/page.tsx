import { channelSetting, DELIVERY_CHANNELS, NOTIFICATION_EVENTS, NOTIFICATION_TIERS, TIER_LABEL } from "@gustwork/core";
import { notificationMutes, sessions } from "@gustwork/db";
import { channelConfigFor } from "@gustwork/notify/config";
import { loadSettings } from "@gustwork/notify/inbox";
import { and, asc, eq } from "drizzle-orm";
import Link from "next/link";
import { ActionForm, SubmitButton } from "@/components/forms";
import { PageHeader } from "@/components/PageHeader";
import { TimezoneField } from "@/components/TimezoneField";
import { inVisibleWorkspaces } from "@/lib/access";
import { currentUser } from "@/lib/auth";
import { db } from "@/lib/db";
import { saveNotificationSettings, unmuteSession } from "../../inbox/actions";

export const metadata = { title: "Notification settings" };

const hhmm = (m: number) => `${String(Math.floor(m / 60)).padStart(2, "0")}:${String(m % 60).padStart(2, "0")}`;
const CHANNEL_LABEL = { email: "Email", slack: "Slack" } as const;
const TIER_HELP = {
  needs_you: "Slack right away; email if still unread after 10 minutes.",
  updates: "Slack batched over 5 minutes; email as a digest when your work day starts.",
  fyi: "Inbox only unless you turn more on.",
} as const;

export default async function NotificationSettingsPage({ searchParams }: { searchParams: Promise<{ saved?: string }> }) {
  const { saved } = await searchParams;
  const me = await currentUser();
  const [settings, muted] = await Promise.all([
    loadSettings(db, me.id),
    db
      .select({ id: sessions.id, title: sessions.title, workspaceId: sessions.workspaceId })
      .from(notificationMutes)
      .innerJoin(sessions, eq(notificationMutes.sessionId, sessions.id))
      // One you can no longer open isn't named.
      .where(and(eq(notificationMutes.userId, me.id), await inVisibleWorkspaces(sessions.workspaceId)))
      .orderBy(asc(sessions.title)),
  ]);
  const configured = await channelConfigFor(db);

  return (
    <div className="page page-read">
      <PageHeader
        kicker={<Link href="/inbox">Inbox</Link>}
        title="Notification settings"
        description="What reaches you outside Gustwork, and when. Everything always lands in your inbox."
      />
      {saved && (
        <p className="form-note" role="status">
          Notification settings saved.
        </p>
      )}

      <ActionForm action={saveNotificationSettings} keepValues inlineError className="stack" style={{ gap: 32 }}>
        <div className="table-wrap">
          <table className="table settings-table">
            <thead>
              <tr>
                <th>Event</th>
                <th className="ch">In app</th>
                {DELIVERY_CHANNELS.map((ch) => (
                  <th key={ch} className="ch">
                    {CHANNEL_LABEL[ch]}
                  </th>
                ))}
                <th className="src">Setting</th>
              </tr>
            </thead>
            {NOTIFICATION_TIERS.map((tier) => (
              <tbody key={tier}>
                <tr className="group">
                  <th colSpan={5} scope="colgroup">
                    <span className="group-title">{TIER_LABEL[tier]}</span>
                    <span className="group-hint">{TIER_HELP[tier]}</span>
                  </th>
                </tr>
                {NOTIFICATION_EVENTS.filter((e) => e.tier === tier).map((e) => {
                  const isDefault = DELIVERY_CHANNELS.every((ch) => channelSetting(settings, e.id, ch).isDefault);
                  return (
                    <tr key={e.id}>
                      <td id={`ev-${e.id}`}>{e.label}</td>
                      <td className="ch">
                        <input type="checkbox" checked disabled aria-label={`${e.label}: in app (always on)`} title="Your inbox always gets every notification" />
                      </td>
                      {DELIVERY_CHANNELS.map((ch) => (
                        <td key={ch} className="ch">
                          {configured[ch] ? (
                            <input type="checkbox" name={`${ch}:${e.id}`} defaultChecked={channelSetting(settings, e.id, ch).on} aria-label={`${e.label}: ${CHANNEL_LABEL[ch]}`} />
                          ) : (
                            <span className="not-set-up">Not set up</span>
                          )}
                        </td>
                      ))}
                      <td className="faint src">
                        {isDefault ? "Default" : "Changed"}
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            ))}
          </table>
          {(!configured.email || !configured.slack) && (
            <p className="table-foot">
              {!configured.email && (
                <>
                  Email needs a mail server, which the owner sets up on Admin → Security.{" "}
                </>
              )}
              {!configured.slack && (
                <>
                  Slack needs <code>GUSTWORK_SLACK_BOT_TOKEN</code>.{" "}
                </>
              )}
              An admin sets these up; until then those notifications stay in your inbox.
            </p>
          )}
        </div>

        <section className="stack" style={{ gap: 16 }}>
          <h2 className="section-title">Work hours</h2>
          <div className="row" style={{ gap: 16, alignItems: "flex-start", flexWrap: "wrap" }}>
            <label className="field">
              Start
              <input type="time" name="workStart" className="input" defaultValue={hhmm(settings.workStart)} required />
            </label>
            <label className="field">
              End
              <input type="time" name="workEnd" className="input" defaultValue={hhmm(settings.workEnd)} required />
            </label>
            <div style={{ minWidth: 280 }}>
              <TimezoneField saved={settings.timezone} />
            </div>
          </div>
          <label className="check">
            <input type="checkbox" name="quiet" defaultChecked={settings.quietOutsideWorkHours} />
            <span>
              Outside work hours, only send Needs you
              <span className="faint" style={{ display: "block", fontSize: 13 }}>
                Updates and FYI wait until your work day starts.
              </span>
            </span>
          </label>
        </section>

        <div className="row">
          <SubmitButton pendingLabel="Saving…">Save settings</SubmitButton>
        </div>
      </ActionForm>

      <section className="section stack" style={{ gap: 12 }}>
        <h2 className="section-title">Muted sessions</h2>
        {muted.length === 0 ? (
          <p className="muted">None. Mute a session from your inbox or any notification to stop hearing about it.</p>
        ) : (
          <div className="table-wrap">
            <table className="table">
              <tbody>
                {muted.map((s) => (
                  <tr key={s.id}>
                    <td>
                      <Link href={`/w/${s.workspaceId}/s/${s.id}`} className="cell">
                        {s.title}
                      </Link>
                    </td>
                    <td className="row-actions">
                      <div className="row end">
                        <ActionForm action={unmuteSession.bind(null, s.id)} success="Session unmuted">
                          <button className="btn">Unmute</button>
                        </ActionForm>
                      </div>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </section>
    </div>
  );
}
