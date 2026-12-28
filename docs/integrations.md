# Slack and the terminal

Work can start where engineers already are: a Slack thread or a shell. Questions
and results come back to the same place. Both paths call the same functions as
the web app (`apps/web/lib/work.ts`) with the person they act for, so roles and
permissions apply exactly as in the browser.

## Slack

### Install

1. **Settings > Integrations > Create Slack app from manifest.** It opens
   api.slack.com with Gustwork's request URLs and these scopes filled in:
   `app_mentions:read`, `channels:history`, `groups:history`, `reactions:read`,
   `chat:write`, `users:read`, `users:read.email`.
2. Install the app to your Slack workspace and set, on both the web app and the worker:
   `GUSTWORK_SLACK_BOT_TOKEN` (Bot User OAuth Token) and `GUSTWORK_SLACK_SIGNING_SECRET`. Restart both.
   It is the same token Slack notifications use (docs/notifications.md), so one app does both.
   Links use the Gustwork URL from first-run setup (Settings > Security), or `GUSTWORK_URL`.
3. Optional: add custom emoji named `:gustwork:` and `:gustwork-ship:`.
4. Map channels to workspaces on the same page (needs *Manage workspaces*), and
   `/invite @Gustwork` in each channel.

People are matched to their Gustwork account by the email on their Slack profile.
Anyone without a match is told to ask an admin to add them.

### Start

| In a thread | Starts |
| --- | --- |
| `@Gustwork <request>` | A session in the channel's workspace, Plan first (or Implement, if that is the channel's default) |
| `@Gustwork workspace=platform <request>` | The same, in another workspace (name or `owner/repo`) |
| `@Gustwork implement <request>` | A hand-off straight to implementation: the request and thread become version 1 of a plan, handed off if the workspace's approval rule allows it |
| `:gustwork:` reaction | Like a mention, with the reacted message as the request |
| `:gustwork-ship:` reaction | Like `implement` |

Options count only before the request text, so "please implement X" is a request.
The whole thread is the agent's context, with Gustwork's own messages left out.
Secrets (the same patterns as the push scan), card numbers and email addresses
are redacted first, and the status message says when that happened. Thread text
reaches the agent fenced as untrusted data, like every other input
(docs/security.md).

A second mention in a thread that already has a session is a follow-up in that
session, or the answer to its open question. Two starts in the same second (a
mention and a reaction) make one session: the thread is claimed first, and the
start that loses the claim becomes a follow-up.

### The same rules as the web app

Slack and the CLI call the same functions as the web app (`apps/web/lib/work.ts`),
as the person who asked, so every start meets the same checks:

- **Workspace access.** You can only start in, follow, or `gustwork ls` runs of
  workspaces your teams own (or all, with *Manage workspaces*).
  `workspace=<name>` for one you can't open is answered as if it didn't exist; a
  channel mapped to one says "You don't have access to the X workspace in Gustwork".
- **Models, environments and budgets** the workspace's team may use. Slack and the
  CLI pick the workspace's first allowed model unless `--model` names one.
- **Plan approvals.** `implement`, `:gustwork-ship:`, `gustwork handoff` and the
  *Hand off to agent* button meet the workspace's approval rule. A plan written
  outside Gustwork becomes version 1, written by you, so it needs the approvals any
  plan of yours would. When it doesn't have them it is saved for review and not
  handed off: Slack replies "Saved the plan for review, not handed off: …", and
  `gustwork handoff` prints the same with the session URL and exits 3. Handing off
  without approval (with a reason) is only offered in the web app.
- **One hand-off per version**, under the same row lock as the web.
- **The audit log** records hand-offs and cancellations with their source (Slack
  or CLI), and refused attempts at sensitive actions.

### Follow

Gustwork keeps **one status message per thread**, edited in place: the status word
first (Queued, Planning, Researching, Plan ready, Implementing step 2 of 5,
Needs you, PR opened, Failed), then the workspace and who started it, and the
buttons *Open in Gustwork*, *Hand off to agent* (when a plan is ready) and
*Cancel* (while a run is queued or running).

A **new reply** goes out only when a person must act: "@max The agent has a
question: … Reply in this thread to answer." A reply from the person who started
the session becomes the answer, confirmed with "Answer sent to the agent". A
question asking to approve tool calls is answered with Approve or Deny on the
session page instead. A question from another repository of the change
([blueprints.md](blueprints.md#a-change-across-repositories-and-forks)) is
announced without its text and answered in Gustwork, because people in the
channel may not be allowed to open that repository's workspace.
Questions stay answerable in the web app and the CLI if Slack is down.

The worker updates the status message when a run starts, at each step, on a
question, plan or PR, and when the run ends. Slack failures are logged and never
fail a run.

## The `gustwork` CLI

```sh
pnpm install && pnpm --filter @gustwork/cli link --global   # or: node apps/cli/bin/gustwork.mjs
gustwork login --url https://gustwork.example.com
```

`gustwork login` uses a device code: the browser shows the code and who you are
signed in as, and asks two things before *Authorize CLI*:

- **Access**: *Read only* (`read`), *Read and write* (`read`, `write`, the
  default) or *Read, write and admin* (`read`, `write`, `admin`). `read` covers
  `GET` requests, `write` every other request outside `/api/v1/admin`, and
  `admin` the admin API under `/api/v1/admin` (`gustwork config`). A request
  outside the token's scopes gets 403 `insufficient_scope`. Scopes only narrow
  a token: your role still decides what it can do.
- **Expires after**: 7 days, 30 days, 90 days (the default) or 1 year. An
  expired token gets 401 `token_expired`; run `gustwork login` again.

The token (`gustwork_…`, stored hashed on the server) is saved to
`~/.config/gustwork/config.json` with mode 600. Your sign-ins, with their access
and expiry, are under Settings > Integrations, where you can sign one out.
Admins see everyone's on the member page (Settings > People) and can sign them
out there. **Sign out everywhere** signs out the CLI too (docs/sign-in.md,
"Sessions"). Approving, with the access and days chosen, and signing out a CLI
are in the audit log.

Tokens made before tokens expired have no expiry and no scopes ("Full access").
They keep working until the owner sets a cut-off under Settings > Security,
Sessions (**CLI sign-ins without an expiry stop working on**).

Anyone can ask for a login code, so `/api/cli/device` deletes expired codes as it
makes new ones, allows 10 codes a minute per client address, and refuses when 500
are already waiting. Client addresses are only known behind proxies listed in
`GUSTWORK_TRUSTED_PROXIES` (docs/security.md); without one, every caller shares
the per-address limit. `GUSTWORK_URL` and `GUSTWORK_TOKEN` override the file, for scripts.

| Command | Does |
| --- | --- |
| `gustwork start "<request>" [--research] [--watch]` | Starts a session (Plan first unless `--research`) and prints its URL |
| `gustwork handoff plan.md [--stack] [--base B] [--title T]` | Hands off a local plan (`-` reads stdin); one PR unless `--stack`, against the workspace's base branch unless `--base` names another. Exits 3 when the plan needs approval first: the plan is saved for review with its `--base`, which the hand-off dialog then proposes |
| `gustwork ls [--all]` | Your runs, newest first |
| `gustwork watch <run>` | Streams events; exits 0 succeeded, 1 failed or cancelled, 3 needs you |
| `gustwork answer <run> "text"` | Answers the run's question; prints the run that continues it (or says it waits for the agent's current turn) |
| `gustwork attach <run>` | Watches and prompts for answers as questions come |
| `gustwork cancel <run>` | Cancels a queued or running run |
| `gustwork blueprint check [--server] [path ...]` | Checks blueprint files (docs/blueprints.md) |
| `gustwork config export`, `plan <file>`, `apply <file> [--yes]` | Configuration as code: providers, environments, tools, roles, teams, budgets, reviewers, ownership rules and workspaces as YAML ([config-as-code.md](config-as-code.md)) |
| `gustwork whoami`, `gustwork workspaces`, `gustwork logout` | |

The workspace comes from `--workspace`, `GUSTWORK_WORKSPACE`, or the `origin`
remote of the current directory. Runs can be named by the 8-character prefix
`gustwork ls` prints. Every command takes `--json` (one JSON object per line).
Output has no color when `NO_COLOR` is set or stdout isn't a terminal, spinners
only run on a terminal, and lines are cut to the terminal's width.

### API

The CLI uses a small JSON API with `Authorization: Bearer gustwork_…` (a service
account's `gustwork_svc_…` token works only on the routes its scopes name, above):
`GET /api/v1/me`, `GET /api/v1/workspaces`, `GET /api/v1/runs`,
`GET /api/v1/runs/:id?after=<event id>`, `POST /api/v1/sessions`,
`POST /api/v1/handoffs`, `POST /api/v1/runs/:id/answer`,
`POST /api/v1/runs/:id/cancel`. Usage and finance:
`GET /api/v1/insights` ([insights.md](insights.md#api)) and
`GET /api/v1/chargeback?month=YYYY-MM` ([business-units.md](business-units.md#cost-centres-and-chargeback)). Login: `POST /api/cli/device`, then poll
`POST /api/cli/token` (RFC 8628 error codes). The admin API under
`/api/v1/admin` reads and changes configuration ([config-as-code.md](config-as-code.md#admin-api)).

`POST /api/v1/sessions` takes `workspace`, `request`, and optionally `mode` and
`model`. `mode` is `plan` (the default) or `research`; any other value gets 400
`invalid` and starts nothing.

### Service accounts

CI and deploy systems should not use a person's sign-in: it carries that
person's whole role, and stops working the day they leave. Give them a
**service account** instead (Settings > People > Service accounts, for people who
can Manage members across the organization). A service account:

- never signs in, takes no seat and is not listed with the members;
- belongs to an **owner team**. When that team is deleted the account is
  disabled ("Service account disabled" in the audit log) and its tokens get 401
  until someone picks a new owner team and enables it again;
- has no role, only **scopes**. Its tokens work on these routes and nowhere else
  (any other route gets 403 `insufficient_scope`, `/api/v1/admin/config` included):

| Scope | Route |
| --- | --- |
| `deployments:write` | `POST /api/v1/deployments` ([deploys.md](deploys.md#any-other-deploy-system-post-apiv1deployments)) |
| `test-maps:write` | `POST /api/v1/test-maps`, `gustwork tests upload` ([test-selection.md](test-selection.md#uploaded-from-ci)) |
| `runs:read` | `GET /api/v1/runs`, `GET /api/v1/runs/:id` |
| `config:read` | `GET /api/v1/admin/config`, `gustwork config export` |

As with roles, you can't grant permissions you don't hold. Each scope stands in
for permissions: `deployments:write`, `test-maps:write` and `runs:read` need
Manage workspaces, and `config:read` needs the permission of every configuration
section (Manage models, environments, tools, members, budgets, reviewers and workspaces).
You need them to give an account those scopes, and to create or rotate a token
for an account that has them. Revoking, disabling and deleting need only Manage
members.

Create one token per pipeline on the account's page. Each token:

- starts with `gustwork_svc_` (stored hashed), so secret scanners can tell it
  from a person's;
- **expires** after 7, 30, 90 (the default) or 180 days, or 1 year at most. An
  expired token gets 401 `token_expired`;
- reaches **all workspaces** or only the ones chosen. A limited token reports
  deployments only for those workspaces' repositories, uploads maps only to
  them, and lists only their runs. It can't export configuration, which is the
  whole organization's;
- shows when it was last used.

**Rotate** issues a new token with the same name, workspaces and lifetime, and
the old one keeps working for 24 hours (never longer than it had), so you can
update the CI secret without a failed run. **Revoke** stops a token at once;
**Disable** stops all of an account's tokens until it is enabled again. Creating,
changing, rotating and revoking are in the audit log, and what a service
account does over the API is recorded as "<name> (service account)" with the
token it used. Tokens never belong to a person, so removing anyone, the person
who created them included, doesn't affect them.

```sh
GUSTWORK_URL=https://gustwork.example.com GUSTWORK_TOKEN=gustwork_svc_… \
  gustwork tests upload test-map.json --workspace acme/payments-api
```

## Docs sources

Research and plan runs read and cite a workspace's connected docs (the
workspace's **Docs** tab; how they are searched and fenced is in
docs/security.md, "Internal docs"). Four kinds of source:

| Source | What is indexed | Read with |
|--------|-----------------|-----------|
| GitHub folder | Markdown and text files in a folder of a repository | The Gustwork GitHub App's read-only installation token |
| Notion | The pages and databases the person shares with Gustwork in Notion's picker, with their subpages and rows | Their OAuth token |
| Confluence Cloud | Current pages of the spaces they name; titles keep the page tree ("Engineering / Runbooks / Payouts") | Their OAuth 2.0 (3LO) token |
| Google Drive | Google Docs (as Markdown), Slides and PDFs (as text), Markdown and text files in the folders or shared drives they paste, and subfolders | Their read-only OAuth token |

Notion, Confluence and Drive index only what the connecting account can read,
and the Docs tab shows that scope ("…read as Jane Doe (jane@acme.com)").
Tokens are stored encrypted with `GUSTWORK_SECRET_KEY`, renewed by the worker,
and revoked on Disconnect where the service allows it (Google, Notion).
Atlassian has no revocation endpoint: after disconnecting Confluence, remove
Gustwork at https://id.atlassian.com/manage-profile/apps.

### Syncing

The worker lists every page (metadata only), reads only the pages whose
version changed (Notion's last edit, Confluence's version number, Drive's
modified time, the Git blob), writes them in batches, and then removes pages
it no longer lists: deleted, archived, trashed, moved out or unshared.
A sync that fails halfway keeps what it read; the next one continues from
there. Every source is synced again every `GUSTWORK_DOCS_SYNC_MINUTES` (60 by
default, 0 turns it off); Re-index runs one now.

Gustwork deliberately lists every page's metadata on each sync instead of
following the services' change feeds (Drive `changes.list`, Confluence CQL
`lastmodified`, Notion's `last_edited_time` sort). The full listing is what
finds deleted and unshared pages, which no feed reports reliably (Notion's
search has no "unshared" event; Drive's feed only covers what the account can
still see). The listing is cheap next to reading content: about 200 Notion
search calls or 80 Confluence calls for 20,000 pages, and page bodies are
fetched only when they changed. Change feeds could later skip the listing
between full syncs for very large sources.

A page Gustwork can't read on its own (a Drive file whose owner turned off
downloading and copying, a page that vanished mid-sync) is skipped. The rest
of the source still indexes, and the scope says how many pages were skipped and
why.

A failed sync says why and how to fix it: an expired or revoked sign-in
(Reconnect), missing access (Reconnect with an account that can read it, or
share the pages with Gustwork), a rate limit (Gustwork waits out `Retry-After`
first; Re-index later to continue), or a missing space or folder.

### Setting up the OAuth apps

Each service needs an OAuth app registered once per install. Its redirect URI
is `<your Gustwork URL>/api/docs/oauth/callback`. Set the client id and secret
on **both** the web app (to connect) and the worker (to renew tokens).

- **Notion**: at https://www.notion.so/profile/integrations create a *public*
  integration with *Read content* only, add the redirect URI, and set
  `GUSTWORK_NOTION_CLIENT_ID` and `GUSTWORK_NOTION_CLIENT_SECRET`.
- **Confluence**: at https://developer.atlassian.com/console/myapps create an
  OAuth 2.0 (3LO) app. Under Permissions add the Confluence API with the
  granular scopes `read:page:confluence` and `read:space:confluence`, and the
  User identity API (`read:me`). Add the callback URL and set
  `GUSTWORK_ATLASSIAN_CLIENT_ID` and `GUSTWORK_ATLASSIAN_CLIENT_SECRET`.
- **Google Drive**: in Google Cloud, enable the Google Drive API, configure
  the OAuth consent screen (*Internal* for a Workspace organization) with the
  `drive.readonly` scope, create a *Web application* OAuth client with the
  redirect URI, and set `GUSTWORK_GOOGLE_CLIENT_ID` and
  `GUSTWORK_GOOGLE_CLIENT_SECRET`.

Until a service's app is set up, its Connect button says which variables are
missing.

## Not built yet

- Pasting the bot token and signing secret in the UI (they are environment variables for now).
- Linking a Slack account whose email differs from the Gustwork one.
- Answers from collaborators other than the starter; App Home; Slack DMs for questions from CLI runs.
- The Slack assistant pane.
- Picking Confluence spaces and Drive folders from a list after signing in (they are typed or pasted for now).
- Drive's `changes.list` and Confluence's CQL `lastmodified` as change cursors: syncs list every page's metadata, which is cheap, but very large sources could skip even that.
- Google Sheets, images, and scanned PDFs (no OCR) in Drive.
