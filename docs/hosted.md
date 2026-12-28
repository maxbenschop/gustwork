# Hosted Gustwork: design

Status: design. Section 1 (tenant scoping) is built (HALL-48): migration
`0007_tenant_scoping`, `packages/db/src/tenancy.ts`, `organizationFor` in
`@gustwork/auth`, and the tests below. Hosted needs `GUSTWORK_HOSTED=1`,
`GUSTWORK_HOSTED_DOMAIN`, `DATABASE_URL` as a login role granted `gustwork_app`,
and `GUSTWORK_SYSTEM_DATABASE_URL` as the tables' owner or a role with
`BYPASSRLS` (the worker refuses to start without it, or when its role can't
see every organization). Sign-up (section 2, first bullet) is built
(HALL-49), and so is the GitHub account a trial needs (HALL-56): see "Sign-up
as built" below. Section 3 (sandbox isolation) is built (HALL-51): see
"Sandbox isolation as built" at its end. Section 4 (limits, fair queueing and
metering) is built (HALL-52): see "Limits and metering as built" at its end.
Section 6 (running it) is built (HALL-54) except plan and limit overrides in the
console: see [operator-console.md](operator-console.md). The rest is not built yet. The decision to offer a hosted
version, and the business choices behind it (license, who pays for models,
data residency, support), are decision 6 in [decisions.md](decisions.md). This
page is the engineering design those choices lead to, and the list of work.

## What it is

One shared service that serves many organizations:

```
 acme.<hosted domain> ──┐
 globex.<hosted domain> ─┼─► web app ──► Postgres (every row carries organization_id,
 sign-up, billing ───────┘      │                   row-level security on top)
                                ▼
                        queue ──► workers ──► one microVM per run, never shared
                                     │        between organizations
                                     └─► egress proxy, git gateway, model gateway
                                         (per-run credentials, as today)
```

An organization is the tenant. Inside it nothing changes: teams, roles,
workspaces, budgets and the audit log work as on a self-hosted install
(decision 1). A person who works for two customers has two accounts at two
addresses; there is no org switcher.

Hosted behaviour is switched on with `GUSTWORK_HOSTED=1`. Without it Gustwork is
the single-organization install it is today, and every query below still
passes through the same scoping code with the one organization there is.

## Where the code assumes one organization today

Checked against `main` when this was written.

**"The only organization" lookups.** Each of these takes one row from
`organizations`, the oldest or simply the first, and must take the
organization from the request, the signed-in person or the run instead:

| Where | Used for |
| --- | --- |
| `packages/auth/src/install.ts` `firstOrganization()`, called from `apps/web/proxy.ts`, `apps/web/lib/auth.ts`, `apps/web/lib/first-run.ts`, the pages and actions under `apps/web/app/(auth)/` and both OIDC routes | Sign-in, session checks, first-run setup |
| `apps/web/lib/api.ts`, `apps/worker/src/doctor.ts` | The install's base URL |
| `apps/web/lib/issues.ts` | The organization a new issue-started run belongs to |
| `packages/db/src/policy.ts` | The organization's name |
| `apps/worker/scripts/gustwork.ts` | `gustwork auth link` (stays self-host only) |
| `apps/worker/src/notifications.ts` `baseUrl()` and `configuredBaseUrl()`, used by `notifySlack` and the issue report (`apps/worker/src/issues.ts`) | The base URL of links in email, Slack and issue tracker comments. Becomes the organization of the person notified, or of the run |
| `apps/worker/src/tool-gateway.ts` `codeSearchBackend()` | Which code search backend a run's tools use. Becomes the run's organization |
| `apps/worker/src/attach.ts` `audit()` | The organization an audit event for a sandbox connection without a user is written to. Becomes the run's organization |
| `apps/web/app/(app)/admin/code-search/page.tsx` and `actions.ts` | Reading and saving the code search settings. Becomes the signed-in admin's organization |

The last four rows are `.limit(1)` with no ordering, so a search for
`createdAt` misses them. `organizations` has no `organization_id` of its own,
so it needs its own rule (section 1). Two readers of the whole table are
correct and stay: `apps/worker/src/audit-retention.ts` loops over every
organization, and `packages/db/src/seed.ts` is for development.

**Tables without `organization_id`.** 14 tables carry it (`users`, `roles`,
`teams`, `invitations`, `join_requests`, `audit_events`,
`identity_providers`, `budgets`, `deployments`, `reviewer_versions`,
`reviewer_live`, `eval_sets`, `github_apps`, `setup_steps`). The other 45
reach an organization only through a parent row, or not at all:

- Roots with no path to an organization: `workspaces`, `providers`,
  `mcp_servers`, `environments`, `code_repos`, `doc_sources`, `test_maps`,
  `pull_requests`, `slack_channels`, `tracker_projects`.
- Children of those: `sessions`, `messages`, `plans`, `plan_versions`,
  `plan_reviews`, `comments`, `runs`, `run_events`, `takeovers`,
  `sandbox_sessions`, `model_calls`, `stack_items`, `workspace_blueprints`,
  `doc_pages`, `code_files`, `code_symbols`, `eval_cases`, `eval_runs`,
  `eval_results`, `slack_threads`, `readiness_reports`, `budget_alerts`.
- Per person: `team_members`, `identities`, `auth_sessions`,
  `sign_in_links`, `api_tokens`, `device_codes`, `notifications`,
  `notification_settings`, `notification_mutes`, `delivery_status`.
- Belong to the install, not a tenant: `sandbox_workers`, `system_reports`,
  `setup_codes`.

**Names that are unique across the whole database** and must become unique
per organization: `mcp_servers.name`, `environments.name`, `code_repos.repo`,
`pull_requests (repo, number)`, `test_maps (repo, commit)`,
`sessions.issue_key`. Today two organizations that connect the same
repository would share its code index, test map and pull request rows.

**One GitHub App per install.** `GitHubApp.installationFor(repo)` in
`packages/forge-github/src/auth.ts` finds whichever installation of the App
can reach a repository. With one App shared by all tenants, an organization
that types another company's `owner/name` into a workspace would get a token
for it. This is the most dangerous single-tenant assumption in the code.

**One Slack workspace and one issue tracker per install.** Neither is stored
per organization. Slack is `GUSTWORK_SLACK_BOT_TOKEN` and
`GUSTWORK_SLACK_SIGNING_SECRET` in the environment, and
`slack_channels.channel_id` is a primary key across the whole database.
Linear and Jira are `GUSTWORK_LINEAR_API_KEY`, `GUSTWORK_JIRA_URL`,
`GUSTWORK_JIRA_EMAIL`, `GUSTWORK_JIRA_API_TOKEN` and the two webhook secrets, and
`tracker_projects (tracker, project)` is a primary key across the whole
database. With those variables set on a shared service, every organization
would share one workspace and one tracker account. The only per-organization
piece today is the Slack incoming webhook on a budget
(`budgets.slack_webhook_enc`).

**One encryption key.** `packages/db/src/crypto.ts` encrypts every secret
with `GUSTWORK_SECRET_KEY`.

**Shared worker state.** Warm pools and repo snapshots are keyed by
repository and environment (`apps/worker/src/warm.ts`), worker concurrency is
one number per worker (`GUSTWORK_WORKER_CONCURRENCY`), and the allowlist
setting `GUSTWORK_EGRESS_ALLOW` applies to every run.

## Design

### 1. Tenant scoping

- **Which organization.** Before sign-in it comes from the host name
  (`acme.<hosted domain>` → `organizations.slug`); after sign-in from the
  session, and the two must agree or the request is refused. API tokens,
  webhooks and device codes resolve it from their own row. A single function,
  `organizationFor(request)`, replaces `firstOrganization()`; on a
  self-hosted install it returns the only organization.
- **Finding the organization before there is one.** `organizationFor` has to
  read tenant rows before it knows whose they are, which row-level security
  (below) would answer with nothing. It therefore calls a small set of
  `security definer` functions, the resolver, and nothing else may. Each
  takes one key and returns an organization id (and the id of the row found),
  never the row:
  - by slug, from the host name (`organizations.slug`);
  - by the hash of a secret the caller presented: `auth_sessions`,
    `api_tokens`, `device_codes`, `sign_in_links`, `invitations`,
    `sandbox_sessions` (the worker's gateways) and the organization's invite
    link token;
  - by `installation_id`, for GitHub webhooks (`github_installations`,
    section 2), only after the webhook signature has been checked;
  - by run id, for the worker, which takes `{ runId }` from the queue before
    it knows whose run it is.

  Sign-up, which creates an organization, is one more such function. The
  resolver's functions are listed in the schema, and a test fails when one is
  added without being put on the reviewed list.
- **Every tenant table gets `organization_id`**, not null, filled in by a
  migration from the parent row. Denormalising it onto child tables (rather
  than joining up to `workspaces`) is what makes the next two points
  possible.
- **A scoped database handle.** Server code gets `db` from
  `orgDb(organizationId)`, which sets `gustwork.organization_id` on every
  connection it takes from the pool (as built: session level, set again at
  each checkout, rather than one transaction per request). The web app's
  `db` and the worker's take the organization from the request or the job
  (`contextDb`, `withOrganization`).
- **Two database roles.** `orgDb` connects as `gustwork_app`, which owns no
  tables and has no `BYPASSRLS`. It is the only role the web app has
  credentials for, and the one a worker uses for everything it does for a
  run. The unscoped handle is a second connection, as `gustwork_system`, which
  does have `BYPASSRLS`. It is held only by migrations, the operator console
  (its own process) and the worker's jobs that cover every organization
  (audit retention, usage sampling). The worker's queue loop does not need
  it: it asks the resolver for the organization of a run id. A source test
  fails when the unscoped handle is imported outside that reviewed list, and
  the web app's start-up check fails when it is given the system role's
  credentials. The resolver and this role are the only ways past the
  policies.
- **Row-level security, required on hosted.** Every tenant table has a policy
  `organization_id = current_setting('gustwork.organization_id', true)::uuid`,
  enabled but not forced: the tables' owner (the role migrations run as)
  skips it, so a self-hosted install on managed Postgres, which connects as a
  non-superuser owner, and the `SECURITY DEFINER` resolver functions it owns
  keep seeing their rows. Hosted web and worker connect as `gustwork_app`,
  which owns nothing, and refuse to start as anything else, so forcing would
  add nothing there. A schema test fails if a table is forced. With the
  setting missing it compares
  with null and matches nothing, rather than raising. One missed `where`
  clause, or one query outside `orgDb`, then returns no rows instead of
  another company's code. This is not optional: with about 60 tables and
  hundreds of queries, review alone will miss one.
- **`organizations` itself** has no `organization_id`, so it gets the same
  policy on its own key:
  `id = current_setting('gustwork.organization_id', true)::uuid`.
  Through a scoped handle a query on `organizations` can then only ever
  return the caller's own row, whatever its `where` clause says. That covers
  the web app. The worker's lookups in the audit above run outside a request,
  so they are changed to go through `orgDb(run.organizationId)` (or the
  organization of the person being notified).
- **Tests that keep it true**, in the style of the `authorize` invariant:
  1. a schema test that fails when a table has no `organization_id` and is
     not on a short, reviewed list of install-level tables;
  2. a schema test that fails when a tenant table has no RLS policy or a
     unique index that omits `organization_id`;
  3. an integration test that seeds two organizations and calls every server
     action and API route as organization A with ids from organization B,
     expecting "not found" every time. New actions are picked up
     automatically, as with the permission test;
  4. a source test that fails when code reads `organizations` without a
     filter on its id or slug, outside a short reviewed list (the resolver,
     audit retention, the seed script). Tests 1 to 3 cannot see these,
     because `organizations` is not a tenant table. The integration test
     also saves a setting kept on the organization row (code search) as
     organization B, and checks that A's row is unchanged.
- **Workers.** A job carries `{ runId }` as today. The worker asks the
  resolver for that run's organization, then reads the run and does
  everything else for it through `orgDb(organizationId)`.

### 2. Sign-up and GitHub

- **Sign-up** creates the organization (name, slug, region), its owner and a
  verified email, and replaces the one-time setup code, which exists to stop
  strangers claiming a fresh server. Sign-in methods per organization stay as
  they are (email links at first; OIDC per organization already works).
  Slugs are validated against a reserved list (`www`, `api`, `app`, `admin`,
  `status`, …) and cookies are scoped to the organization's own host, never
  the parent domain.
- **Sign-up as built (HALL-49).** The bare domain (`GUSTWORK_HOSTED_DOMAIN`)
  serves `/sign-up` and nothing else; `/` there redirects to it. The form asks
  for a name, work email, organization name and address (slug). Nothing is
  created until the email is proved: Gustwork emails a 6-digit code and a link
  (`signup_requests`, hashed, 30 minutes, 5 code attempts, only the newest
  works). Either creates the organization through `gustwork_sign_up` (slug,
  look-alike skeleton, region from `GUSTWORK_REGION`, default `eu`), its owner,
  and marks setup done, so the organization opens on the setup checklist at
  "Connect GitHub". The browser is then sent to `<slug>.<domain>` with a
  one-time sign-in link, and the session cookie is set there: every cookie the
  web app sets is host-only (no `Domain`), which a test keeps true.
  - Addresses come from configuration, never from the request: the emailed
    link and the organization's stored address are
    `https://<GUSTWORK_HOSTED_DOMAIN>` and `https://<slug>.<GUSTWORK_HOSTED_DOMAIN>`
    whatever `Host` or `X-Forwarded-*` say. For local work over http or on a
    port, set `GUSTWORK_URL` to the bare domain's address
    (`http://gustwork.localhost:3000`); its scheme and port are used only when
    its host is `GUSTWORK_HOSTED_DOMAIN`.
  - Slugs: 3 to 40 of `a-z`, `0-9` and single hyphens, not all digits, not a
    reserved name (`RESERVED_SLUGS` in `packages/auth/src/slug.ts`) or a
    look-alike of one (`slugSkeleton` folds `0/o`, `1/i/l`, `rn/m`, `vv/w`,
    … and drops hyphens). Two organizations can't share a skeleton
    (`organizations.slug_skeleton` is unique), so `acrne` can't sit next to
    `acme`. Deleting an organization writes its slug to `retired_slugs` (a
    trigger), and neither it nor a look-alike can be signed up for 365 days.
  - Limits, per hour across every web process: 3 sign-ups per email
    address (one a minute), 10 per email domain, 5 per client address. The
    client address comes from `GUSTWORK_TRUSTED_PROXIES`; without it every
    request shares one "unknown" address, so the limit fails closed, and
    `gustwork doctor` warns.
  - A hosted web or worker process refuses to start with
    `GUSTWORK_ALLOW_ACT_AS` set, `GUSTWORK_SANDBOX_EGRESS=open`, or no
    `GUSTWORK_HOSTED_DOMAIN` (`hostedSettingProblems` in `@gustwork/db`), and
    `gustwork doctor` reports the same as the "Hosted settings" check.
  - **A trial needs a verified GitHub account (HALL-56).** A new organization
    starts no runs until an owner presses "Verify GitHub account" under
    Admin → Setup. That is the hosted GitHub App's user authorization, the
    same proof the claim flow below uses (`githubUserFromCode` in
    `@gustwork/forge-github`): Gustwork learns the GitHub user id and login, then
    revokes the user token and keeps no access. GitHub returns to the one
    callback URL the App can register, `https://<GUSTWORK_HOSTED_DOMAIN>/github/callback`,
    which only forwards to the organization the `state` names
    (`<slug>.<random>`); that organization's
    `/admin/setup/trial/callback` checks the state against an encrypted,
    10-minute cookie bound to the organization and the owner, deletes the
    cookie whatever happens, and only then exchanges the code. Needs
    `GITHUB_APP_CLIENT_ID` and `GITHUB_APP_CLIENT_SECRET`.
    - One GitHub account starts at most one trial, by its numeric id (a
      renamed login doesn't help). `github_trials` records which account
      started which organization's trial, keeps the row when the organization
      is deleted, and is reachable only through `gustwork_trial()` and
      `gustwork_start_trial()`, which act on the caller's own scoped
      organization; `gustwork_app` has no rights on the table. Proving a second
      account for an organization that already has a trial changes nothing
      and does not use that account up.
    - Enforced twice: `runTarget` in the web app refuses before anything is
      written, and the worker refuses every run, including those started from
      issues, automatic reviews and restacks (`trialProblem` in `@gustwork/db`).
      Self-hosted installs never need a trial.
    - The trial's allowance of sandbox hours and its end are section 4. An
      organization the operator moves to a plan that isn't a trial
      (`organization_plans`) passes `trialProblem` without one.
- **One public GitHub App**, owned by us, replaces the per-install App from
  the manifest flow. A new table `github_installations (installation_id,
  organization_id, account, suspended_at)` maps installations to
  organizations.
- **Claiming an installation.** GitHub sends the browser back with an
  `installation_id` that anyone can forge, so it is never trusted on its own.
  Being able to see an installation is not enough either:
  `GET /user/installations` lists every installation a person can reach, and
  that includes an outside collaborator with read access to one repository.
  A claim is accepted only when all of these hold:
  1. the callback carries a signed, single-use `state` bound to the
     organization and the signed-in Gustwork admin;
  2. that admin has proved a GitHub identity in the same flow (the App's
     user authorization), so we hold their GitHub user id;
  3. the installation is one we know from GitHub's signed
     `installation.created` webhook, and that GitHub user administers the
     account the App is installed on: the account is their own user account,
     or it is an organization and `GET /user/memberships/orgs/{org}` says
     `role: admin`, `state: active`.

  Having installed the App is not enough. GitHub lets a member who is admin
  of one repository install an App on it, an account has one installation
  per App, and an owner who later adds the company's other repositories adds
  them to that same installation. If the webhook's `sender` could claim, a
  contractor with one repository would end up holding tokens for all of
  them. So on an organization account only an owner can claim, and the
  sender is recorded but gives no rights. The callback can arrive before the
  webhook; it then waits for it, and fails closed if it does not come.
- **When the person connecting is not an owner.** A repository admin who
  installs the App, or a member whose install request an owner approved,
  leaves an unclaimed installation. Gustwork tells them so and gives them a
  link to send to an owner of the GitHub account; the owner signs in to
  GitHub there, passes rule 3, and approves the claim for that Gustwork
  organization without needing a Gustwork account. The link carries the same
  kind of signed, single-use `state`.
- **Installations made outside the flow.** Someone who installs the App from
  its GitHub page has no `state`. The webhook records the installation as
  unclaimed, with its account. An unclaimed installation mints no tokens and
  its events are dropped. "Connect GitHub" in Gustwork offers it only to an
  admin who passes rule 3, who then claims it without installing again.
  Unclaimed installations are never offered by name to anyone else.
- **One organization per installation**, and no silent takeover: a claimed
  installation cannot be claimed again. Every claim was made or approved by
  an owner of the GitHub account, so a second claim is a disagreement
  between owners, which is theirs to settle: the Gustwork owner can release
  the installation, uninstalling on GitHub releases it, and an operator can
  move it after checking with the GitHub account's owners (audited on both
  organizations). Repositories added to a claimed installation later
  (`installation_repositories.added`) become available to the organization
  that holds it; that is safe only because of rule 3, and HALL-50 tests it.
- **Tokens.** `installationFor(repo)` is replaced by a lookup limited to the
  run's organization's installations. A workspace can only be created for a
  repository one of those installations covers, and the check is repeated
  when a run mints its token.
- **Webhooks** arrive at one URL and are routed by `installation.id`;
  an event for an unknown, unclaimed or suspended installation is dropped.
  Uninstalling removes the mapping and pauses the workspaces that used it.
- **As built (HALL-50).** `github_installations` is install-level (gustwork_app
  has no rights on it) and reached through the `gustwork_github_*` functions
  (migration 0018, `@gustwork/db` `github-installations.ts`). "Connect GitHub"
  (`/admin/setup/github/connect`) makes a `github_claim_states` row (hashed,
  single-use, 30 minutes, bound to the organization and the admin) and sends
  the browser to the App's install page with state `<slug>.c.<secret>`;
  GitHub returns through the bare domain's relay to
  `/admin/setup/github/claim`. If GitHub sent no `code`, the installation id
  is noted on the state and the person is sent to authorize with the same
  state. The rules are `finishConnect` / `finishApproval` in
  `apps/web/lib/github-claim.ts`; the admin check is `githubAccountAdmin` in
  `@gustwork/forge-github` (user token first; on a 403 only, an installation
  token with "Members: read" asks `GET /orgs/{org}/memberships/{user}`). The
  callback waits up to 8 seconds for the webhook, then fails closed. A
  non-owner gets an approval link, `<org>/github/approve/<secret>` (7 days,
  single use, used up whatever the outcome). Tokens: `GitHubApp.session(…,
  scope)` mints only from the organization's claimed, unsuspended
  installations and re-checks a cached token on every use, because the
  worker's long-lived forges serve several organizations (the worker
  remembers each organization's list for 10 seconds). Workspaces whose
  repository owner is the account pause (`workspaces.github_paused_at`) on
  uninstall or release and resume on a new claim; `runTarget` refuses while
  paused. Operators move an installation on the console's "GitHub
  installations" page (`/github`, HALL-61): `moveInstallation`, with a
  required reason, audited on both organizations. "Find installations"
  (`/admin/setup/github/find`, HALL-61) is the connect round trip without an
  install: the admin only authorizes, and `finishConnect`, seeing a state
  and redirect that name no installation, lists `GET /user/installations`
  with their user token and keeps the ones Gustwork has unclaimed, unsuspended
  and on the same account, for which `githubAccountAdmin` passes. That list
  is sealed (encrypted) into a 10-minute cookie for that admin and
  organization, shown on Admin → Setup, and `/admin/setup/github/pick`
  claims the one they press (`claimFound`). Deleting an organization leaves
  its installations unclaimed. The hosted App must have "Request user
  authorization (OAuth) during installation" and "Redirect on update" on, and
  its webhook URL is `https://<GUSTWORK_HOSTED_DOMAIN>/api/webhooks/github`.

### 3. Sandbox isolation

- **MicroVMs only.** Hosted workers refuse to start with the Docker provider.
  Firecracker is the launch provider; Kubernetes is allowed only with a
  sandboxed RuntimeClass (gVisor or Kata). The Firecracker jailer, open on
  the roadmap, is a launch gate.
- **Nothing warm is shared.** Pools and snapshots are keyed by organization
  first, then repository and environment. A snapshot is only ever restored
  for the organization it was built for, and deleted with it. Snapshot
  storage counts towards that organization's storage limit.
- **Network.** Sandboxes already cannot reach each other or anything but the
  worker's proxy, and proxy credentials are per run (conformance suite).
  `GUSTWORK_EGRESS_ALLOW` is not used on hosted; each organization's allowed
  hosts are its own.
- **No request to a private address, from any process.** Tenants choose
  URLs that our own servers then fetch, not only ones a sandbox reaches
  through the proxy. On hosted, every request to a tenant-supplied URL goes
  through one guarded fetch (in `packages/egress`, next to the proxy's
  check) that requires https, resolves the name, refuses loopback, private,
  link-local, carrier-grade NAT and cloud metadata addresses (IPv4 and
  IPv6), connects to the address it checked so a second DNS answer cannot
  differ, and checks every redirect the same way. It covers:
  - the egress proxy, for allowed hosts;
  - model base URLs: the model gateway (`packages/gateway/src/gateway.ts`)
    and the "list models" check when a provider is saved
    (`apps/web/lib/provider-models.ts`), and the setup page's "test this
    provider" action (`testProvider` in
    `apps/web/app/(app)/admin/setup/actions.ts`), which calls `HttpChatModel`
    from the web process with a base URL straight from the form and shows
    the admin the error text;
    Cloud providers (Bedrock, Vertex AI, Azure OpenAI) are also limited to
    the cloud's own host names, and must store credentials of their own: a
    hosted worker's cloud identity is never used for an organization
    (`allowEnvironment` in `packages/gateway/src/credentials.ts`,
    `hostedProviderProblem` in `apps/web/lib/provider-input.ts`);
  - MCP server URLs (`packages/egress/src/mcp.ts`);
  - OIDC discovery and every endpoint the discovery document names
    (`packages/auth/src/oidc.ts`);
  - a budget's Slack webhook (`postSlackWebhook` in `apps/worker/src/slack-webhook.ts`).

  The URL is also checked when it is saved, so the admin sees the refusal
  then, but the check that counts is the one at request time. Self-hosted
  installs keep today's behaviour, where a model on `localhost` is normal.
  A test registers each kind of URL pointing at `169.254.169.254`, at
  loopback and at a name that resolves to a private address, and expects a
  refusal; a source test fails when `apps/web`, `apps/worker` or a package
  calls `fetch`, or builds an `HttpChatModel`, outside the guarded fetch and
  a reviewed list of fixed hosts.
- **Environment images.** `environments.image` is a tenant's choice too, and
  it is not fetched with `fetch`: the Firecracker provider runs `docker pull`
  on the sandbox host (`rootfs()` in
  `packages/sandbox-firecracker/src/firecracker.ts`), and on Kubernetes the
  node pulls it. A reference such as `localhost:5000/x`, or one on a private
  address, would reach the host's own network. On hosted the reference is
  parsed when the environment is saved and again before every pull, and its
  registry must be on an operator-set list of public registries (Docker Hub,
  `ghcr.io`, `quay.io`, `gcr.io`, `public.ecr.aws` to start with); a
  reference with no registry means Docker Hub. An address, a port, or a name
  off the list is refused. Private images, which need a credential per
  organization, are not in the beta. Root filesystems built from images are
  cached by image id, which is content, so two organizations that use the
  same public image share nothing they could not both pull.
- **Hosts.** Sandbox hosts run nothing else, hold no database credentials
  beyond what a worker needs, and are replaced rather than patched. Custom
  environment images are pulled (under the rule above), never built on the
  host.
- **Refused settings.** `GUSTWORK_SANDBOX_EGRESS=open`, `GUSTWORK_ALLOW_ACT_AS`
  and the install-wide Slack, Linear and Jira variables (see "Out of scope")
  stop a hosted process at start-up, and `gustwork doctor` reports them.

**Sandbox isolation as built (HALL-51).**

- A hosted worker stops at start-up, before it opens the database, with the
  Docker provider (named or by default), with Firecracker without
  `GUSTWORK_FIRECRACKER_JAILER`, and with Kubernetes without
  `GUSTWORK_K8S_RUNTIME_CLASS` (`hostedWorkerProblems` in
  `packages/db/src/tenancy.ts`). Web and worker stop with any
  `GUSTWORK_SLACK_*`, `GUSTWORK_LINEAR_*` or `GUSTWORK_JIRA_*` variable set
  (`hostedSettingProblems`). `gustwork doctor` reports both.
- The jailer is in `packages/sandbox-firecracker` and described in
  [deploy-firecracker.md](deploy-firecracker.md). The weekly KVM job runs
  the conformance suite a second time with it on, and that run first passed
  on 2026-12-04. It must keep passing for the launch gate below to count as
  met.
- Pools and snapshots are keyed by organization first
  (`packages/core/src/warm.ts`). A snapshot's name starts with
  `o-<organization id>-`, its reference only travels from that organization's
  pool to the provider, and an environment or blueprint that names a snapshot
  reference is refused: when the environment is saved (`imageProblem`), when
  a run claims a sandbox, and by the pool timer, which starts no idle sandbox
  and no snapshot build for it. Each minute the worker drops the pools of
  organizations that no longer exist and removes the snapshots stored under
  their names, so a snapshot is deleted with its organization within a minute
  of the row going. Counting snapshot storage towards a limit is section 4.
- `GUSTWORK_EGRESS_ALLOW` is ignored on hosted, with a warning.
- The guarded fetch is `tenantFetch` in `packages/egress/src/guard.ts`, and
  the proxy uses the same check (`resolve`). It is used for every kind of URL
  listed above. Two differences from the list: the worker's own
  `HttpChatModel` is not guarded, because it only calls the worker's model
  gateway on loopback and the gateway makes the guarded request; and a
  budget's Slack webhook has no extra check on save, because the form already
  requires `https://hooks.slack.com/`. A refusal names the host, never the
  address it resolved to, so an error cannot be used to read our internal
  DNS. `packages/egress/test/fetch-sites.test.ts` is the source test.
- Hosted connects to github.com only: the "Connect GitHub" routes refuse a
  GitHub Enterprise Server address, which would otherwise be a URL of a
  tenant's choosing that every later GitHub call goes to.
- Environment images: `imageProblem` in `packages/core/src/images.ts`, with
  the operator's list in `GUSTWORK_IMAGE_REGISTRIES`. It is checked when an
  environment is saved and by the worker before every sandbox it creates for
  a run or a pool, including an image a blueprint pins. The operator's own
  default image (`GUSTWORK_SANDBOX_IMAGE`) is exempt. Nothing builds an image
  on a worker.
- Tests: the two-organization case in the provider conformance suite
  (`packages/sandbox/src/conformance.ts`) and the same scenario with a fake
  provider in `apps/worker/test/warm.test.ts`; the proxy and guard tests in
  `packages/egress/test/`; `apps/worker/test/tenant-urls.test.ts` for each
  kind of URL; `apps/worker/test/hosted-start.test.ts`, which starts the real
  worker.

### 4. Limits and metering

- **Limits per organization**, from its billing plan, in a `billing_plans` table (`plans` is
  already the plan documents) that an operator can override per
  organization: concurrent runs, sandbox hours per month,
  storage (snapshots plus code and docs indexes), repositories indexed for
  code search, seats. They sit beside team budgets, which stay the
  customer's own tool.
- **Fair queueing.** Workers take the next run from the organization with
  the fewest running, up to its concurrency limit, so one organization's
  burst of 200 runs does not delay everyone else. A run over the limit waits
  as "Queued: plan limit reached" and says so.
- **Metering.** A `usage_events` table (organization, kind, quantity, run,
  time), append-only: sandbox seconds (the `metered()` wrapper in
  `packages/core/src/pool.ts` already measures them), storage sampled daily,
  seats sampled daily. `model_calls` stays the record of model spend and is
  shown, not billed, while models are bring-your-own-key. Daily totals go to
  the billing provider; the customer sees the same numbers on a Usage page.
- **Trial.** A fixed allowance of sandbox hours, no card, own model key. It
  ends in "upgrade to continue", following decision 4: new work stops, a
  running step finishes.

**Limits and metering as built (HALL-52).** All of it is off without
`GUSTWORK_HOSTED=1`: a self-hosted worker claims the job's own run as before,
no check below refuses anything, and nothing writes `usage_events`.

- Tables (migrations `0015_hosted_limits`, `0016_hosted_limit_functions`):
  `billing_plans` (install-wide: the operator's catalogue), `organization_plans`
  (an organization's plan and per-limit overrides; null takes the plan's value,
  no row means the `trial` plan), `usage_events` (append-only, by trigger) and
  `billing_reports` (which days went to the billing provider). `gustwork_app` may
  only read the first, second and fourth, and only read and append to
  `usage_events`, so no customer-facing action can raise its own limits. The
  operator changes an organization's plan and overrides in the operator console
  ([operator-console.md](operator-console.md)) and the catalogue in SQL with the
  system role. The seeded `trial` (2 concurrent runs, 20 sandbox hours for
  the whole trial, 5 GB, 5 code search repositories, 5 seats) and `team` plans
  are placeholders until plans and prices are decided.
- Fair queueing: on hosted a run job only wakes a worker. It calls
  `gustwork_claim_next_run` (SECURITY DEFINER, on the reviewed list), which
  under one advisory lock takes the oldest queued run of the organization
  with the fewest runs `running` or `taken_over`, among organizations below
  their concurrency limit, and marks it running for that worker. A job whose
  own run is held leaves it queued and the web app shows "Queued: plan limit
  reached" (`atConcurrencyLimit`). Held runs used their job up, so after
  every run, and every 15 seconds, a hosted worker sends a wake-up job for
  each run that could start now (`claimableRuns`, system handle) when no run
  job is waiting; a `wake:<run id>` singleton key keeps them from piling up.
- Metering: each run attempt's sandbox time (the `metered()` clocks) is added
  to `runs.sandbox_ms` and written as a `sandbox_seconds` event in one
  transaction (`recordSandboxTime`), so the bill always equals the runs'
  sandbox time. An attempt's whole sandbox time counts on the UTC day (and so
  in the month) the attempt ends: a run from 23:30 on 31 January to 00:30 on
  1 February is an hour of February. It isn't split at midnight because the
  event is written when the attempt ends, and back-dating part of it into a
  day that was already sent to the billing provider would leave that part
  unbilled. At 00:10 UTC the `usage-daily` job samples seats (active
  people) and storage (code and docs index content; snapshot sizes are not
  measured yet) per organization, then sends every day of the last 7 that
  isn't in `billing_reports` yet (`reportUnsentUsage`) through a
  `BillingProvider` (`packages/core/src/ports.ts`) once per organization and
  day. So a day whose report failed, or whose job didn't run (a deploy, an
  outage), goes out with a later day's; one missed for longer than 7 days
  has to be sent by hand with `reportDailyUsage`. `GUSTWORK_BILLING_PROVIDER`
  is `none` (default) or `log`; a real provider is a new implementation of
  that interface once one is chosen.
- Sandbox hours: `planProblem` (the trial check plus `sandboxHoursProblem`)
  refuses new runs in the web app (`runTarget`) and the worker, and the
  worker's budget gate pauses a stack before its next PR, as a blocking budget
  does. A trial's hours count from the start; other plans' each UTC month.
  Time is counted when an attempt ends, so a long run can go past the
  allowance by its own length.
- Seats: inviting, accepting an invitation, joining by the invite link,
  approving a join request and restoring a removed person stop at the limit
  (`seatProblem`). Code search: discovery queues at most the plan's number of
  repositories, workspace repositories first. Storage: measured and shown,
  not enforced.
- The customer's Usage page shows the plan and the billed numbers from
  `usage_events` above model spend, which is labelled shown, not billed.
- Tests: `packages/db/test/limits.test.ts` (two organizations with one at its
  limit, monthly totals against runs' sandbox time, append-only and
  read-only rights, trial end, seats, the daily report), plus
  `apps/worker/test/durable.test.ts`, `code-search.test.ts` and
  `billing.test.ts`.

### 5. Encryption

Envelope encryption, built on the rotation work in #99: every organization
has its own data key, stored wrapped by a master key held in a key management
service. Every stored secret that belongs to an organization
(`providers.api_key_enc`, `mcp_servers.authorization_enc`, `environment_files.content_enc`,
`doc_sources.credentials_enc`, `identity_providers.client_secret_enc`,
`budgets.slack_webhook_enc`) is encrypted with the organization's data key
and carries the key's version. Slack and issue tracker tokens are not stored
today (they are environment variables), so there is nothing of theirs to
encrypt until they become per-organization connections. The hosted GitHub
App's private key belongs to us, not a tenant, and is encrypted with the
master key. Deleting an organization
destroys its data key, which makes its secrets in backups unreadable.
Self-hosted installs keep `GUSTWORK_SECRET_KEY` as the master key.

- **As built (HALL-53).** `packages/db/src/keys.ts`. Data keys are rows in
  `organization_keys` (row-level security; the app may add and read them,
  never change or delete them). A stored secret is `k<version>:<base64>`,
  AES-256-GCM bound to the organization and version; values without the
  prefix are the old `GUSTWORK_SECRET_KEY` format and still read. The master
  key on hosted is a Vault or OpenBao transit engine (`GUSTWORK_KMS_URL`,
  `GUSTWORK_KMS_TOKEN`; a hosted process refuses to start without it) with one
  transit key per organization, `gustwork-org-<id>`: `deleteOrganization`
  deletes it before the rows, so a database backup can no longer be
  decrypted. The worker re-encrypts older values at start
  (`reencryptSecrets`); `rotateOrganizationKey` adds a version, re-encrypts
  and retires the old one, the first part of #99. The GitHub App in
  `github_apps` (self-hosted, one per organization) is encrypted with the
  organization's key; the hosted public App's key comes from the environment.
  Sign-in and OAuth state cookies stay on `GUSTWORK_SECRET_KEY`. Tests:
  `packages/db/test/keys.test.ts`.
- **Rotation and other stores (HALL-67, #99).** `gustwork secrets rotate`
  rotates every organization's data key and re-wraps under the current
  master key (docs/security.md, "Rotating keys"). Self-hosted installs may
  use AWS KMS, Google Cloud KMS or Azure Key Vault as the master key; hosted
  refuses them at start, because only a transit engine holds a key per
  organization that deleting the organization destroys. References to an
  external secret store are read with the server's identity, so hosted never
  follows one and refuses `GUSTWORK_EXTERNAL_SECRETS`.

### 6. Running it

- **Operator console**, separate from any organization's admin pages and
  behind our own SSO: organizations, plans and overrides, suspension, worker
  and queue health. The install-level pages (sandbox workers, system
  reports) move here on hosted.
- **Support access** is requested per case, limited in time, read-only by
  default, and written to the organization's audit log, where its owner sees
  it.
- **Leaving.** An owner can export the organization (plans, sessions, audit
  log) and delete it. Deletion removes rows, snapshots, indexes and the data
  key within 30 days; backups age out on the schedule published in the data
  processing agreement. Deletion is refused while a legal hold stands
  (docs/data.md, "Legal holds"); the owner releases the holds first.
- **Regions.** `organizations.region` is recorded from day one. A region is
  a whole separate deployment with its own database and workers; the sign-up
  page sends a new organization to the right one.
- **As built (HALL-54).** The console is `apps/console`, its own process and
  image (`gustwork-console`); support grants, suspension, export and deletion
  are in `packages/db/src/operations.ts`; owners find support access, export
  and deletion under Admin → Organization. Details and settings:
  [operator-console.md](operator-console.md). Admin → System and the
  sandbox provider list under Admin → Environments are hidden on hosted.

## Launch gates

Invite-only beta when all of these hold; open sign-up after the beta has run
for a quarter without a tenant-isolation finding:

- Tenant scoping, row-level security, the resolver and the four tests above
  are on `main`.
- GitHub installation claiming and token lookup are per organization, and
  only an admin of the GitHub account can claim; having installed the App
  gives no claim.
- Every server-side request to a tenant-supplied URL goes through the
  guarded fetch, and environment images come only from the allowed
  registries.
- Hosted workers run Firecracker with the jailer; pools and snapshots are per
  organization.
- Per-organization limits and fair queueing are enforced.
- Per-organization encryption keys are in use.
- Backups and restore are tested (#93); health, metrics and alerts exist
  (#92).
- An outside penetration test aimed at crossing tenants has been done and its
  findings fixed (#105).
- Terms of service, privacy policy, data processing agreement and
  subprocessor list are published, and the license position is reviewed.
  Status, drafts and what the code does (the CLA check, terms accepted at
  sign-up): [legal/README.md](legal/README.md) (HALL-55).

## Out of scope

**Slack and issue trackers, for the beta.** Starting sessions from Slack, and
from Linear and Jira issues, needs one connection per organization: a public
Slack app installed per workspace with its token stored under the
organization's key and events routed by Slack team id, the same for a Linear
OAuth app and a Jira site, and `slack_channels` and `tracker_projects` keyed
by organization. None of that exists, so hosted organizations do not get
these features in the beta, the pages that set them up are hidden, and a
hosted process refuses to start with the install-wide variables set. That
way no two organizations can end up sharing a workspace. Notifications by
email, and a budget's own Slack webhook, do work. Per-organization
connections are the first thing to design after the beta opens.

Also: private environment images, metered models, a second region, custom domains, SAML and SCIM on hosted
(they follow #97), dedicated sandbox hosts per customer, and moving an
organization between self-hosted and hosted.
