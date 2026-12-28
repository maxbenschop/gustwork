# Data

What Gustwork stores, how long, what leaves your install, and how to answer a
person's request for their data. Admin → Data holds the settings; only the Owner
(**Manage organization**) can change them, and every change is in the audit log.
Business units and workspaces can set shorter periods of their own, one session
can be deleted on its own, and a legal hold keeps what a dispute or an
investigation needs (gustwork#223).

## Inventory

Everything lives in your Postgres database unless the table says otherwise.

| Data | Where | Kept | Notes |
| --- | --- | --- | --- |
| People: name, email, GitHub login, role, IdP groups, last active | `users` | Until erased | Erasure keeps the row under a pseudonym ([below](#personal-data-requests)) |
| Sign-in identities, browser sessions, CLI and API tokens | `identities`, `auth_sessions`, `api_tokens` | Until revoked, removed or erased | Session IPs only behind a trusted proxy |
| Sessions, plans and plan versions, review comments | `sessions`, `plans`, `plan_versions`, `comments` | Until the session is deleted, or **Sessions and plans** retention | Off by default; a whole session goes, never a plan on its own |
| Conversation messages | `messages` | **Messages** retention | Redacted when written |
| Run timelines (steps, tool calls, PR details) | `run_events` | **Run events** retention | Redacted when written |
| Sandbox output (logs, checks, tests, agent activity, tool results, blocked egress) | `run_events` (those types) | **Sandbox logs** retention | Usually shorter than run events |
| Model call metadata: model, tokens, cost, status, time, who | `model_calls` | Kept | Usage, budgets and Insights need it |
| Model call request and response bodies | `model_call_bodies` | **Model call bodies** retention (30 days) | Only when "Store model call bodies" is on (off by default); first 256 KB each way, redacted |
| Docs page copies for search | `doc_pages` | **Docs page copies** retention | Read again at the next sync if still shared |
| Code search index (files and symbols) | `code_files`, `code_symbols` | Until the repository leaves; archived ones per **Code search index of archived repositories** (30 days) | Counted from when Gustwork saw the archive; unarchiving re-indexes |
| Audit log | `audit_events` | 365 days, more with `GUSTWORK_AUDIT_RETENTION_DAYS` | Append-only; see docs/audit-log.md |
| Audit streams and failed deliveries | `audit_streams`, `audit_stream_failures` | Until removed or discarded | Destination secrets encrypted like provider keys |
| Webhook deliveries already handled | `webhook_deliveries` | 7 days | The host's delivery id or a hash of the body, never the payload; stops a redelivery from starting work twice. Ignored and failed deliveries are not kept |
| Legal holds: what is held, why, who placed it | `legal_holds` | Until released | Releasing deletes the row; the audit log keeps the history |
| Provider keys, integration secrets | Encrypted columns (docs/security.md) | Until removed | |
| Sandboxes and their disks | Your sandbox provider | For the run (and its hold time) | Gustwork keeps only what the run records above |
| An agent's unpushed changes, saved so a run resumed after a worker restart keeps them, and the next run on the branch when this one ended without being able to push them | `run_wip` | While the run is unfinished: removed by its next push, when it ends, or by the reaper within minutes of it ending. After a run that ended with work it couldn't push: until the next run on its branch takes it over, at most 7 days | `git diff` of the working tree, **not redacted** (the outgoing secret scan runs on push, so what it refused can be in here); one row per run |
| Repository contents | GitHub, and clones inside sandboxes | GitHub's own | Gustwork stores no copy outside the search index, apart from agents' unpushed changes in `run_wip` |

Retention periods are set per kind on Admin → Data. Empty means "keep until what
it belongs to is deleted"; the defaults are in the table. Shortening a period
takes effect at the next nightly purge.

**Sessions and plans** (off by default) deletes whole sessions with nothing new
in them for the period: no message and no run started or finished since, and no
run queued or running. The session goes as in [Deleting a
session](#deleting-a-session). Pull requests on the code host are not touched.

### Per business unit and workspace

A business unit (People → Business units → Retention, Owner only) and a
workspace (Settings → Retention, its managers) can set their own period for any
kind except the archived repositories' index, which belongs to the
organization. An empty field follows the organization (and, for a workspace, its
unit). What applies to a workspace is the **strictest** of the organization's,
its unit's and its own, so a regulated unit can keep messages 7 days while the
organization keeps 90.

By default a unit or workspace can only shorten a period: saving a longer one is
refused with the organization's period named. **Let business units and
workspaces keep data longer** on Admin → Data lifts that: a unit's or
workspace's own period then replaces the organization's (the strictest of the
unit's and the workspace's still applies). Data that belongs to no workspace
(model call bodies of calls outside a run) follows the organization.
Changes are audited as `retention.changed`, `unit.retention_changed` and
`workspace.retention_changed`; the columns are `organizations.retention_scopes_longer`,
`business_units.retention` and `workspaces.retention` (null: none of its own).

## Deleting a session

A workspace manager can delete one session from its ⋯ menu, for a conversation
that quoted something it should not have, without deleting the workspace. It
removes the session's messages, plans, plan versions, reviews, comments and
notifications, and its runs with their timelines, sandbox access records, pull
request records and stored model call bodies, including runs of the session in
other workspaces (a change across repositories). Model call metadata stays for
usage and budgets, as when a workspace is deleted, but without its run: the
spend is still counted in totals and is no longer charged to a team, a
business unit or a person, in a closed month too
([business-units.md](business-units.md#closed-months)), and the runs' sandbox
cost is no longer reported. Branches and pull requests on the code host stay.

It is refused while a run of the session is queued, running or taken over, and
while a legal hold covers the session. It is recorded as `session.deleted` with
the session's title and how many messages, plans and runs went. It can't be
undone.

## Legal holds

An Owner places a hold on Admin → Data → Legal holds, on:

- **a workspace**: everything in it;
- **a session**: the session with its plans, messages and runs;
- **a person**: the sessions and runs they started and the messages they wrote,
  in every workspace. A session they took part in is kept whole.

Each hold needs a reason (a case number, say). While it stands, the nightly
purge skips what it covers, and deleting a held session or a workspace with held
data in it, and erasing a held person's data, are refused. Only people who can
manage the organization (Owners) learn which hold it is and why: they see it in
the refusal, on the session and in the workspace's settings, and in the list on
Admin → Data. Everyone else, a business unit's admins included, reads that a legal
hold keeps the data and whom to ask. On hosted Gustwork, an organization with a hold
can't be deleted either: release its holds first. Holds are audited as
`legal_hold.placed` and `legal_hold.released`, which a business unit's admins
don't find in their part of the audit log. Releasing one lets the next purge
delete what is past its period.

## What leaves your install

- **Model providers** (Anthropic, OpenAI, Bedrock, Vertex, Azure...): prompts,
  plans, code and tool output the agent sends while it works, through the
  gateway. Their own retention applies.
- **GitHub**: branches, commits, pull requests and comments Gustwork writes.
- **Integrations you connect**: issue trackers, Slack and other notifications,
  tool servers, docs sources (docs/integrations.md).
- **Audit streams you add**: every audit event, including names, emails and IP
  addresses (docs/audit-log.md, "Streaming").
- **Traces and metrics**, only to an OpenTelemetry collector you configure
  (docs/monitoring). They carry ids and timings, not message content.
- Nothing is sent to Gustwork itself.

## The nightly purge

The worker runs it at 02:30 UTC (`GUSTWORK_RETENTION_CRON`, a cron expression;
`off` turns it off) for each organization. It deletes in batches, so a large
first purge doesn't hold long locks, and records one `data.purged` event as
System with how much of each kind went, how much a legal hold kept (`skipped`),
and the periods it applied. Admin → Data lists the last ten. Deleting is final: restore from a backup (docs/backup-and-restore.md)
if a period was set too short.

## Redaction

API keys, tokens and private keys are always replaced with `[redacted]`. Admin →
Data adds card numbers (13 to 19 digits that pass the Luhn check) and up to 20
regular expressions of your own. Redaction applies, from the next minute on, to
what Gustwork **stores**: messages (including queued messages, answers to the
agent's questions, hand-off requests, comments from an issue tracker and work
started from issues or repository blueprints), session titles, the instructions
a run starts with, run events, model call bodies and gateway errors. The agent
reads the redacted text too. Data already stored is not changed.

Because messages are redacted when written, the agent reads the redacted text
too. What the agent sees inside its sandbox (files, command output, model
responses) is not changed: redaction stops the copy Gustwork keeps, not the
work.

## Personal data requests

From a person's page under Admin → People:

- **Export personal data** (Manage members) downloads one JSON file: their
  profile, teams, identities, tokens (names and dates only), the sessions, runs
  and plan versions they started, their messages, comments and reviews, sandbox
  access, a model usage total, and the audit events where they are the actor or
  the target. The export is audited (`person.data_exported`).
- **Erase personal data** (Owner) needs the person removed first, and no legal
  hold on them. In one
  transaction it replaces their name and email with a pseudonym ("Former member
  1a2b3c"), deletes their identities, sessions, tokens, invitations and join
  requests, clears IPs from their sandbox access, and rewrites the audit log:
  their name and email in event text become the pseudonym and the IPs on their
  own events are cleared. What they did stays, attributed to the pseudonym.
  Optionally it also replaces the messages and comments they wrote. It is
  recorded as `person.data_erased`, and erased people are listed on Admin → Data.

Erasure can't be undone. Copies outside Gustwork are not touched: audit streams
that already received events, GitHub, and model providers' logs.

The audit log's append-only trigger allows exactly this rewrite: an `UPDATE`
only while `gustwork.audit_erasure` names an erased person of the same
organization, and never of the event's id, action, actor id, target, source or
time (migration `0024_audit_streaming_retention.sql`).
