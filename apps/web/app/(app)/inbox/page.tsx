import { becauseLine, itemHeadline, notificationEvent, type NotificationEvent, type NotificationTier } from "@gustwork/core";
import { notifications, sessions, workspaces } from "@gustwork/db";
import { and, count, desc, eq, exists, gt, isNotNull, isNull, type SQL } from "drizzle-orm";
import { BellOff, Inbox as InboxIcon, Settings } from "lucide-react";
import Link from "next/link";
import { AutoRefresh } from "@/components/AutoRefresh";
import { FormDialog } from "@/components/Dialog";
import { ActionForm, SubmitButton } from "@/components/forms";
import { InboxKeys } from "@/components/InboxKeys";
import { PageHeader } from "@/components/PageHeader";
import { Badge } from "@/components/StatusPill";
import { Time } from "@/components/Time";
import { inVisibleWorkspaces, visibleWorkspaceIds } from "@/lib/access";
import { adminNames, currentUser } from "@/lib/auth";
import { db } from "@/lib/db";
import { openItems } from "@/lib/notifications";
import { markDone, markNotDone, markRead, muteSession, snooze } from "./actions";

export const metadata = { title: "Inbox" };

const TONE: Record<NotificationTier, "warn" | "info" | "neutral"> = { needs_you: "warn", updates: "info", fyi: "neutral" };

type Filter = { key: string; label: string; where: (userId: string, now: Date) => SQL | undefined };
const FILTERS: Filter[] = [
  { key: "all", label: "All", where: (u, now) => openItems(u, now) },
  { key: "needs_you", label: "Needs you", where: (u, now) => and(openItems(u, now), eq(notifications.tier, "needs_you")) },
  { key: "reviews", label: "Review requested", where: (u, now) => and(openItems(u, now), eq(notifications.event, "review_requested")) },
  { key: "mentions", label: "Mentions", where: (u, now) => and(openItems(u, now), eq(notifications.event, "mention")) },
  { key: "snoozed", label: "Snoozed", where: (u, now) => and(eq(notifications.userId, u), isNull(notifications.doneAt), gt(notifications.snoozedUntil, now)) },
  { key: "done", label: "Done", where: (u) => and(eq(notifications.userId, u), isNotNull(notifications.doneAt)) },
];

export default async function InboxPage({ searchParams }: { searchParams: Promise<{ filter?: string; mute?: string }> }) {
  const { filter: key = "all", mute } = await searchParams;
  const me = await currentUser();
  const filter = FILTERS.find((f) => f.key === key) ?? FILTERS[0]!;
  const now = new Date();
  // Items from workspaces you can no longer open stay, so you can clear them, but never show
  // what they say: they quote plans, questions and errors.
  const visible = await visibleWorkspaceIds();
  const canOpen = (workspaceId: string) => visible === null || visible.includes(workspaceId);

  let data;
  try {
    const [rows, counts, muting] = await Promise.all([
      db
        .select({ n: notifications, workspace: workspaces.name })
        .from(notifications)
        .leftJoin(workspaces, eq(notifications.workspaceId, workspaces.id))
        .where(filter.where(me.id, now))
        .orderBy(filter.key === "done" ? desc(notifications.doneAt) : desc(notifications.updatedAt))
        .limit(filter.key === "done" ? 100 : 300),
      Promise.all(FILTERS.slice(0, 4).map(async (f) => (await db.select({ n: count() }).from(notifications).where(f.where(me.id, now)))[0]?.n ?? 0)),
      // Only a session you can open and have been notified about: the title isn't shown for anything else.
      mute
        ? db
            .select({ id: sessions.id, title: sessions.title })
            .from(sessions)
            .where(
              and(
                eq(sessions.id, mute),
                await inVisibleWorkspaces(sessions.workspaceId),
                exists(db.select({ id: notifications.id }).from(notifications).where(and(eq(notifications.userId, me.id), eq(notifications.sessionId, sessions.id)))),
              ),
            )
            .catch(() => [])
        : Promise.resolve([]),
    ]);
    data = { rows, counts, muting: muting[0] };
  } catch (err) {
    console.error("[inbox]", err);
    data = null;
  }
  const admins = data?.rows.some(({ n }) => !canOpen(n.workspaceId)) ? await adminNames() : [];
  const unreadIds = data?.rows.filter(({ n }) => !n.readAt && !n.doneAt).map(({ n }) => n.id) ?? [];

  return (
    <div className="page">
      <AutoRefresh active everyMs={15_000} />
      <InboxKeys />
      <PageHeader
        title="Inbox"
        description="Questions, reviews and mentions that need you. Done items leave; snoozed ones return on your next work day."
        actions={
          <>
            {unreadIds.length > 0 && (
              <ActionForm action={markRead.bind(null, unreadIds)} success={unreadIds.length === 1 ? "1 item marked read" : `${unreadIds.length} items marked read`}>
                <SubmitButton className="btn btn-md">Mark all read</SubmitButton>
              </ActionForm>
            )}
            <Link href="/account/notifications" className="btn btn-md">
              <Settings size={14} /> Notification settings
            </Link>
          </>
        }
      />

      {data?.muting && (
        <div className="banner" data-tone="warn" role="status">
          <BellOff size={18} />
          <div className="grow">
            <strong>Mute “{data.muting.title}”?</strong>
            You won't get notifications from this session any more. You can unmute it in notification settings.
          </div>
          <ActionForm action={muteSession.bind(null, data.muting.id)} className="row">
            <Link href="/inbox" className="btn btn-md">
              Cancel
            </Link>
            <SubmitButton pendingLabel="Muting…">Mute session</SubmitButton>
          </ActionForm>
        </div>
      )}

      <nav className="chips" aria-label="Filter inbox">
        {FILTERS.map((f, i) => (
          <Link key={f.key} href={f.key === "all" ? "/inbox" : `/inbox?filter=${f.key}`} className="chip" aria-current={f.key === filter.key ? "page" : undefined}>
            {f.label}
            {data && i < 4 && <span className="count">{data.counts[i]}</span>}
          </Link>
        ))}
      </nav>

      {!data ? (
        <div className="empty" role="alert">
          <strong>Couldn't load your inbox</strong>
          <p>Check your connection and try again.</p>
          <Link href={filter.key === "all" ? "/inbox" : `/inbox?filter=${filter.key}`} className="btn btn-md">
            Try again
          </Link>
        </div>
      ) : data.rows.length === 0 ? (
        <div className="empty">
          <InboxIcon size={20} />
          <strong>{filter.key === "done" ? "Nothing done yet" : filter.key === "snoozed" ? "Nothing snoozed" : "You're all caught up"}</strong>
          <p>{filter.key === "all" ? "Review requests, agent questions and mentions show up here." : "Try another filter."}</p>
          <Link href="/account/notifications" className="link">
            Notification settings
          </Link>
        </div>
      ) : (
        <>
          <div className="table-wrap">
            <table className="table inbox">
              <thead>
                <tr>
                  <th>Item</th>
                  <th>Reason</th>
                  <th>Workspace</th>
                  <th className="num">Time</th>
                  <th>
                    <span className="sr-only">Actions</span>
                  </th>
                </tr>
              </thead>
              <tbody>
                {data.rows.map(({ n, workspace }) => {
                  const event = n.event as NotificationEvent;
                  const unread = !n.readAt && !n.doneAt;
                  const headline = itemHeadline(event, n.events, n.latest);
                  const canView = canOpen(n.workspaceId);
                  return (
                    <tr key={n.id} data-inbox-row data-unread={unread || undefined}>
                      <td className="inbox-item">
                        <div className="row" style={{ gap: 8 }}>
                          {unread && <span className="unread-dot" aria-hidden="true" />}
                          {canView ? (
                            // A plain link: opening marks the item read, so it must not be prefetched.
                            <a href={`/inbox/${n.id}`} className="cell truncate">
                              {unread && <span className="sr-only">Unread: </span>}
                              {n.title}
                            </a>
                          ) : (
                            <span className="strong truncate" tabIndex={0} data-row-focus>
                              You no longer have access to this session
                            </span>
                          )}
                        </div>
                        <div className="inbox-line truncate">{canView ? headline : admins.length ? `Ask ${admins.join(" or ")} for access, or mark it done.` : "Mark it done to clear it."}</div>
                        <div className="inbox-why truncate">{becauseLine(event)}</div>
                      </td>
                      <td>
                        <Badge tone={TONE[n.tier]}>{notificationEvent(event).reason}</Badge>
                      </td>
                      <td>{canView ? (workspace ?? "") : ""}</td>
                      <td className="num dim">
                        <Time date={n.updatedAt} />
                      </td>
                      <td className="inbox-actions row-actions">
                        <div className="row" style={{ gap: 6, justifyContent: "flex-end" }}>
                          {n.doneAt ? (
                            <ActionForm action={markNotDone.bind(null, n.id)} success="Moved back to your inbox">
                              <button className="btn">Move to inbox</button>
                            </ActionForm>
                          ) : (
                            <>
                              <ActionForm action={markDone.bind(null, [n.id])}>
                                <button className="btn" data-action="done" aria-keyshortcuts="e">
                                  Mark done
                                </button>
                              </ActionForm>
                              {canView && !n.snoozedUntil && (
                                <ActionForm action={snooze.bind(null, n.id)} success="Snoozed until your next work day starts">
                                  <button className="btn" data-action="snooze" aria-keyshortcuts="s" title="Hide until your work day starts">
                                    Snooze
                                  </button>
                                </ActionForm>
                              )}
                              {canView && n.sessionId && (
                                <FormDialog
                                  trigger="Mute session"
                                  triggerClassName="btn btn-ghost"
                                  title="Mute this session?"
                                  description="You won't get notifications from this session any more, and its open items leave your inbox."
                                  submitLabel="Mute session"
                                  pendingLabel="Muting…"
                                  successMessage="Session muted"
                                  action={muteSession.bind(null, n.sessionId)}
                                >
                                  <p className="hint">Nobody else is affected. You can unmute it in notification settings.</p>
                                </FormDialog>
                              )}
                            </>
                          )}
                        </div>
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
          <p className="table-foot">{data.rows.length === 1 ? "1 item" : `${data.rows.length} items`}</p>
        </>
      )}
    </div>
  );
}
