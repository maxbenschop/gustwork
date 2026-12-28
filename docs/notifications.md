# Notifications

Agents run for hours and pause to ask questions. Notifications tell the right
person when work needs them, without making anyone keep a tab open.

## What you get

Everything lands in your **Inbox** (sidebar, under Home). The number next to
it counts unread *Needs you* items only. Email and Slack follow per-event
settings at **Settings → Notifications** (`/account/notifications`, also in
the account menu).

| Tier | Events | Default delivery |
| --- | --- | --- |
| Needs you | The agent asked you a question; a run you started failed or needs you (CI still failing after the fix rounds); a change from a run you started failed to deploy or was rolled back (docs/deploys.md); someone asked you to review a plan version | Inbox, Slack DM right away, email if still unread after 10 minutes |
| Updates | Your plan version was approved or changes were requested; someone started a thread or struck a passage on your plan version; someone replied to your thread; someone @mentioned you; a budget you're responsible for reached an alert level (team leads, and admins for org and provider budgets); the code host's access token or secret expires in 30, 14 or 3 days (owners; docs/code-hosts.md) | Inbox, Slack batched over 5 minutes, email as a digest when your work day starts |
| FYI | A run you started finished on its own (implementation, review); a new version of a plan you commented on | Inbox only |

- **Who is told.** Run events go to whoever started the run (for a question,
  the person who handed off). New threads, strikes and reviews go to whoever
  wrote that plan version; review requests to the chosen reviewers; replies to
  the thread's author; mentions (`@Full Name`) to the people named. Nobody is
  notified about their own action.
- **Only people who can open the workspace.** Items quote plans, questions and
  errors, so they are recorded only for people who can open the workspace, and
  checked again before any email or Slack message is sent. Items from a
  workspace you lose access to stay in your inbox without their content, so
  you can clear them.
- **One row per session.** New events update the open item instead of adding
  rows; the more urgent reason wins, and a Needs you event wakes a snoozed
  item. The headline counts each kind on its own: "5 new comments", "Run
  failed · 4 new comments".
- **Work hours.** 09:00-18:00 in your time zone by default (inferred from the
  browser, confirmed by saving). With "Outside work hours, only send Needs
  you" on (the default), updates wait for the next work day.
- **Read means seen.** Opening, snoozing or marking an item done cancels its
  pending email and Slack messages, and the next event on that session starts
  the item over. Answering an agent's question clears it for everyone, and
  reviewing a plan clears your review request. An item that also holds other
  events stays open for those, showing their own words and count, with its
  sends planned again for them: a comment left on an answered question waits
  for the digest like any comment.
- **Why.** Every item, email and Slack message says why you got it and links
  "Mute this session".
- Inbox shortcuts: `j` / `k` move, `Enter` opens, `e` marks done, `s` snoozes
  until your work day starts.

## Setting up delivery

The inbox always works. Email and Slack are off until configured; until then
the settings page shows "Not set up" and those notifications stay in the
inbox (never dropped silently).

Email uses the same mail server as sign-in links: the one the owner set up on
Admin → Security → Email, or `GUSTWORK_SMTP_URL` below, which wins when set
(docs/sign-in.md, "Email"). The worker reads the organization's settings on
every delivery, so no restart is needed. While an organization's own mail
server fails, its failures show in that section and in the admin banner of that
organization only. Links in email and Slack use the base URL saved in
first-run setup (or `GUSTWORK_URL`).

```sh
GUSTWORK_SMTP_URL=smtps://user:password@smtp.example.com:465
GUSTWORK_EMAIL_FROM="Gustwork <gustwork@example.com>"

# Slack: a bot token with chat:write, users:read and users:read.email.
# People are matched to Slack accounts by email and get a DM from the bot.
GUSTWORK_SLACK_BOT_TOKEN=xoxb-...
```

Both the web app (to show which channels exist) and the worker (which sends)
read these. If a channel starts failing, admins see a banner ("Email delivery
failing since 14:02") and sends are retried every 5 minutes. A person without
a Slack account under their Gustwork email is skipped for Slack only.

## How it works

- `packages/core/src/notifications.ts`: the policy, as pure functions: event
  catalog and tiers, defaults, work hours, when each channel is due
  (`planDelivery`) and how an event merges into an open item (`mergeIntoOpen`).
- `packages/notify`: `notify()` records inbox items and schedules sends
  (`email_at`, `slack_at` on `notifications`); `deliverDue()` claims due,
  unread items, sends one message per person per channel and records channel
  health in `delivery_status`. Adapters implement the `NotificationChannel`
  port: `SmtpEmail` (nodemailer) and `SlackDm`.
- `apps/worker` records run events (question, blocked, finished, new plan
  version, and runs the reaper gives up on after their worker kept dying) and runs the delivery loop every 15 seconds. Needs you items are
  delivered the moment they are recorded, so an agent's question reaches Slack
  within seconds and its email within ~10 minutes.
- `apps/web` records comment and mention events, and serves `/inbox`,
  `/inbox/<id>` (marks read, then opens the item) and
  `/account/notifications`.

## Upgrading

Migrating a database from before versioned migrations converts the earlier
mentions-and-replies inbox (HALL-8) in place (migration
`packages/db/migrations/0000_legacy_upgrades.sql`): existing items keep their
read state, link and text. It does nothing on a new database. See
[upgrading.md](upgrading.md).

## Not yet

- Watching sessions you're not part of; team-wide Slack channels for run
  failures; grouping many runs blocked by the same cause into one item.
- Answering from Slack. Slack messages link into Gustwork ("Open in Gustwork",
  "Answer"); decisions are made in Gustwork.
