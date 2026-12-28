# Audit log

Settings > Audit log answers "who changed the Anthropic key?", "who gave Sam
admin?" and "who handed off the plan behind this PR?". It is append-only, and
only people whose role includes **View audit log** can open or export all of it
(Owners and Admins by default; see docs/permissions.md). A business unit's
admins read their own unit's part ([below](#business-unit-admins)). For everyone
else the sidebar entry is hidden, and a direct link explains who to ask.

## What is recorded

| Group | Events |
| --- | --- |
| People and roles | People provisioned, linked, updated, reactivated and deprovisioned by SCIM (source SCIM, with the sessions, CLI logins, sandbox access and teams the deprovisioning took away), SCIM groups created, changed and deleted; people invited, joining (by invitation or the invite link), removed (and how many of their runs were cancelled) and restored; invitations resent and revoked; invite link changed or reset; join requests approved and declined; ownership transferred; role changes, with the permissions gained and lost; teams created and deleted (and where their workspaces went); team members and leads, including "Manage teams"; people taken out of a business unit by its admin (`unit.member_removed`), and invitations and role changes a unit's admin makes, which name the unit; custom roles created, changed (field and permission diff) and deleted |
| Sign-in | Sign-ins (method, e.g. passkey, GitHub or email link, and SSO provider) and failed sign-ins, passkeys added, renamed or removed, GitHub accounts linked or unlinked, first-run setup, `gustwork auth link` (source CLI), signing out other sessions or someone else everywhere, what someone's first SSO sign-in ended (sessions, passkeys, GitHub link, CLI sign-ins, sandbox access), SSO providers (OIDC and SAML) added, tested, enabled, disabled or removed, SAML metadata refreshed, sign-ins refused because the domain requires SSO, owners' break-glass sign-ins, domains added, verified, removed and "Require SSO" turned on or off, SCIM tokens created and revoked, session length, "Sign in again every", what happens to deprovisioned people's runs and Gustwork URL changes (also with `gustwork url`, source CLI), and "View Gustwork as" in development |
| Keys and settings | Model providers added (the key's last 4 characters only), enabled, disabled and removed; tool servers added and removed; environments added, removed, made default, and their allowed hosts changed; workspaces created (by the System, with the rule's name, when an ownership rule made one; docs/config-as-code.md) and moved to another team; workspace plan approval rules and automatic review settings changed; the People list exported; setup checklist steps completed (by System, when Gustwork first sees them done), skipped and reopened, and the checklist hidden or shown on Home; the GitHub App created or disconnected from Admin → Setup; a configuration applied with `gustwork config apply` or the admin API (one event, with every object and field it changed; docs/config-as-code.md); encryption keys rotated with `gustwork secrets rotate` (source CLI, with how many stored secrets were re-encrypted; docs/security.md); hosted: the organization suspended or resumed by Gustwork support, and its deletion asked for or cancelled |
| Plans and hand-offs | Hand-offs, with plan version, blueprint, environment, provider, model, harness and branch, and whether the short path for small changes ("Make this change") made them; hand-offs without approval, with the reason; reviews requested, approvals and changes requested, per plan version |
| Runs | AI reviews started; runs cancelled; tool calls approved or denied in answer to the agent (`run.tool_calls_approved`, `run.tool_calls_denied`, with each call's server and tool, never its arguments, and the run); answers that continue an implementation run, a hand-off-level permission (`run.continued`); stack steps retried (`run.retried`, with the step and whether it restacked first) and the choice after a stack's pull request was closed without merging (`stack.after_close_chosen`: drop, keep or close), both with the run they started |
| Budgets | Budgets created and removed, with scope, amount and whether they block (a Slack webhook only as "set") |
| Access and exports | Team access changed (models, environments and tools, before and after); refused attempts at sensitive actions; audit log exports; Usage, chargeback and Insights exports, from the web and the API (source CLI), with the scope (the organization, or the business units it held), the month or period, and the filters; configuration exports; old events deleted by retention; audit streams added, paused, resumed, removed and tested, and failed deliveries retried or discarded; retention periods changed (before and after), model call body storage and redaction settings changed (with the patterns), data deleted by the nightly purge (how much of each kind, as System); a person's data exported or erased; hosted: Gustwork support opening, using and ending access, and organization exports |

Asking questions, answering the agent's plain questions, writing plan versions
and commenting are not audited: they are kept with the session and the plan.
Answers that grant something are: approving or denying tool calls, and an
answer that continues an implementation run. What happens inside a run stays on the
run's timeline, and a hand-off event links to it.

Every event stores the actor, the action, the target, before and after values,
the source (Web, CLI, SSO, SCIM, Agent, System), the client IP and the time. The IP is
recorded only behind a trusted reverse proxy (`GUSTWORK_TRUSTED_PROXIES`, see
docs/security.md); otherwise the client could choose it. The
readable sentence ("Changed Ana Ruiz's role from Member to Admin"), the actor's
name and the target's name are written when the event happens, so removed people
(shown with a "Removed" badge) and renamed objects keep the names they had.
Automatic actions use the actor "System".

## Guarantees

- **Written with the change.** Server actions call `withAudit` (`apps/web/lib/audit.ts`),
  which makes the change and inserts the event in one transaction: both happen or neither.
- **Every action decides.** `apps/web/app/actions.test.ts` fails when a server
  action is in neither `AUDITED` nor `NOT_AUDITED`, and checks that each audited
  action records its event.
- **Refusals are recorded.** `enforce` in `apps/web/lib/auth.ts` records refused
  attempts at sensitive permissions (settings, members, hand-offs, cancellations,
  the audit log itself). A failure to record never turns a refusal into a different error.
- **No secrets.** Provider keys keep only their last 4 characters. As a last line
  of defence, `auditEvent` (`packages/core/src/audit.ts`) replaces values under
  secret-sounding keys, and strings that look like API keys, tokens or private
  keys, with `[redacted]`.
- **Append-only.** Database triggers (migration
  `packages/db/migrations/0002_audit_guards.sql`)
  refuse `UPDATE` and `TRUNCATE` on `audit_events`, and `DELETE` except for rows
  older than the 365-day minimum retention (with a day's slack for clock skew)
  or when their organization is deleted. There is no hash chain yet, so a
  database superuser could still drop the triggers and alter rows. Ship exports
  to storage you control if you need tamper evidence.

## Filters and export

Chips filter by group; dropdowns by actor (including removed people and System),
event, team and workspace. The team filter uses the teams the actor was on when
the event happened, so people who later left the team or Gustwork still show up.
Dates are typed (UTC days) and default to the last 30
days, and clearing **From** means all time. Search matches the sentence, the
actor, the target, or an exact event or object ID. Queries are cancelled after 30
seconds with a prompt to narrow the dates.

**Export** downloads exactly what the filters match, as CSV or JSON Lines, with
ISO 8601 UTC times. The file is streamed, so large exports don't hold the server's
memory. CSV cells that a spreadsheet would run as a formula are prefixed with `'`.
Each export is itself recorded.

## Business unit admins

A business unit's admin (docs/business-units.md) whose role lacks **View audit
log** opens Settings > Audit log too, and sees their units' events only:

- events by people who were on one of the units' teams when the event happened
  (the same stored teams the Team filter uses);
- changes to the units themselves, their teams and their teams' workspaces
  (the target, or the workspace an event names, such as a run's);
- exports of the units' own figures.

The filters, the event pages and **Export** work the same, inside that part:
another unit's events, the organization's own settings and events by people on
no team of theirs are not listed, can't be opened by ID and are never in the
file. Neither are legal holds, even one on a unit's own workspace: only people
who can manage the organization learn of those (docs/data.md, "Legal holds"). The Actor, Team and Workspace lists hold only the unit's. The view is
read-only, and Streaming stays with the Owner. Which teams and workspaces count
is decided when the page is read, so after a team moves to another unit, events
that name it or its workspaces move with it. `apps/web/lib/audit-scope.test.ts`
proves this on a real database.

## Streaming

Admin → Audit log → Streaming copies every new event somewhere else, as well as
keeping it here. Only the Owner can add, pause or remove a stream; those changes
are audited, and so stream too.

| Destination | What it gets |
| --- | --- |
| HTTPS webhook | `POST` with `{"events": [...]}`, signed (below), within seconds |
| Splunk HTTP Event Collector | `/services/collector/event`, one HEC event per audit event, sourcetype `gustwork:audit` unless set |
| Datadog Logs | Logs intake v2 for the chosen site, `ddsource:gustwork`, the sentence as `message` |
| Syslog | RFC 5424 over TLS (default, port 6514), TCP or UDP, octet-counted; structured data `gustwork@32473`; severity warning for refusals and failed sign-ins, notice otherwise |
| Amazon S3 (or MinIO, R2) | One JSON Lines file per hour, `<prefix>/YYYY/MM/DD/HH-<stream>.jsonl`, a few minutes after the hour; an IAM user's key, or the worker's own role when self-hosted |
| Google Cloud Storage | The same files; a service account key, or the worker's own identity when self-hosted |

Every event has the export's JSON shape: `id`, `time`, `action`, `category`,
`event` (the sentence), `actor`, `target`, `changes`, `data`, `source`, `ip`.
Use `id` to drop duplicates: delivery is at least once.

**Verifying a webhook.** Gustwork makes the signing secret (`whsec_...`) and
shows it once. Each request has a `gustwork-signature: t=<unix seconds>,v1=<hex>`
header, where `v1` is HMAC-SHA256 of `<t>.<raw body>`. Reject old timestamps so a
captured request can't be replayed:

```ts
import { createHmac, timingSafeEqual } from "node:crypto";

function verify(secret: string, rawBody: string, header: string, toleranceSeconds = 300) {
  const parts = Object.fromEntries(header.split(",").map((p) => p.split("=", 2)));
  const t = Number(parts.t);
  if (!parts.v1 || !Number.isFinite(t) || Math.abs(Date.now() / 1000 - t) > toleranceSeconds) return false;
  const expected = createHmac("sha256", secret).update(`${t}.${rawBody}`).digest();
  const given = Buffer.from(parts.v1, "hex");
  return given.length === expected.length && timingSafeEqual(given, expected);
}
```

`verifyWebhook` in `@gustwork/core` does the same. Answer with any 2xx.

**Delivery.** The worker sends events in order, 200 at a time, about 10 seconds
after they're written (so a transaction that commits late isn't skipped). With
several workers, one of them delivers each stream at a time, so running more
replicas doesn't send events more than once. A
failed batch is retried with waits doubling from 30 seconds; after 8 tries
(about two hours) it is listed under **Failed deliveries** and the stream moves
on. **Retry all** sends those batches again at the next tick; **Discard** drops
them. A paused stream resumes where it stopped. A new stream starts from the
moment it was added; export older events from the log. **Send test event**
sends a synthetic `audit_stream.tested` event straight from the page and says
whether it was accepted.

On hosted Gustwork a stream can reach only public addresses, and bucket streams
need their own credentials. Destination secrets are encrypted like provider keys
(`audit_streams.secret_enc`, re-encrypted by `gustwork secrets rotate`).

## Retention

Events are kept for 365 days. `GUSTWORK_AUDIT_RETENTION_DAYS` can raise that but
not lower it. The worker deletes older events every 6 hours and records how many
it deleted, as System. Stream the log to keep it longer elsewhere. Retention of
everything else (messages, run events, model call bodies...) is in docs/data.md.

## Erasure

Erasing a removed person's personal data (docs/data.md) rewrites their name,
email and IPs in existing events to a pseudonym. It is the one `UPDATE` the
append-only trigger allows, and it can't change an event's id, action, actor id,
target, source or time. Copies already streamed elsewhere keep the original.

## Not yet

Background exports with progress; showing each object's last 5 events on its
own page; hash chaining.
