# Operator console, support access, export and deletion (hosted)

Hosted Gustwork only (HALL-54, [hosted.md](hosted.md) section 6). None of this
exists on a self-hosted install: the console refuses to start without
`GUSTWORK_HOSTED=1`, and Admin → Organization and `/source` answer "not found".

## Operator console

`apps/console` (image `gustwork-console`) is our own staff page, a separate
process from the web app, reached at its own address behind our own single
sign-on. It shows:

- **Organizations**: name, address, region, state (active, suspended, being
  deleted), runs queued and running. Suspend (with a reason its people see),
  resume, and cancel a deletion during its grace period.
- **Workers and queue**: runs by status, the oldest queued run, the sandbox
  workers that reported in the last two minutes, and the latest `gustwork doctor`
  report. These used to be Admin → System and the sandbox provider list under
  Admin → Environments, which hosted organizations no longer see.
- **Inside an organization** (people, workspaces, recent runs): only under a
  support grant, below.

- **Plan and limits** (on each organization's page, HALL-60): its plan and
  each limit (concurrent runs, sandbox hours, storage, repositories indexed for
  code search, seats), with the plan's value, the override and what applies
  side by side. One form changes the plan and sets or clears each override
  (empty: the plan's value), with an optional note. It writes
  `organization_plans` through the system connection (`gustwork_app` may only
  read it), and the organization's audit log gets a "Plan or limits changed"
  event by `Gustwork support (<email>)` listing each old and new value. The next
  run claim and the next seat check use the new limits. An override can lower
  or raise a limit but not remove one the plan has; for that, put the
  organization on a plan without it. The plans themselves (`billing_plans`) are
  still edited in SQL.
- **GitHub installations** (`/github`, HALL-61): every installation of the
  hosted GitHub App, its account, who installed it, which organization holds
  it (or unclaimed) and which GitHub account claimed it. Each organization's
  page lists its own. Move one to another organization, or leave it unclaimed,
  only after an owner of the GitHub account agreed: the form needs a reason
  (the case and who agreed), which goes into a "github.installation_moved"
  event in both organizations' audit logs. The old holder's workspaces on
  that account pause; the new holder's resume.

Settings:

| Variable | |
| --- | --- |
| `GUSTWORK_HOSTED=1` | Required. |
| `GUSTWORK_CONSOLE_URL` | The console's address, e.g. `https://console.gustwork.example`. The OIDC redirect URI is `<url>/auth/callback`. |
| `GUSTWORK_OPERATOR_OIDC_ISSUER`, `GUSTWORK_OPERATOR_OIDC_CLIENT_ID`, `GUSTWORK_OPERATOR_OIDC_CLIENT_SECRET` | Our own identity provider. The email must be verified. |
| `GUSTWORK_OPERATORS` | Who may sign in: addresses and `@domain`s, comma-separated. Checked on every request, so removing someone signs them out. |
| `DATABASE_URL` | As `gustwork_app`, like the web app: reads under a support grant go through row-level security. |
| `GUSTWORK_SYSTEM_DATABASE_URL` | A role that sees every organization (tables' owner or `BYPASSRLS`). |
| `PORT` | Default 3100. |

Sessions last 8 hours (`operator_sessions`, which `gustwork_app` has no rights
on). Every form carries a CSRF token.

## Support access

An operator can't read an organization's data without an open, unexpired
grant (`support_grants`):

- opened in the console for one support case, with a reason, for 1 to 72
  hours (default 4), read-only unless "read and write" is chosen;
- written to the organization's audit log when opened, every time the
  operator looks at something ("Viewed by support"), and when ended, as
  "Gustwork support (their email)";
- listed for the organization's owners under Admin → Organization, where they
  can end it early. `gustwork_app` may only end a grant (column rights), not
  open, extend or widen one.

In code, the only way in is `withSupportAccess` in `@gustwork/db`: it checks
the grant, records the look, and runs the read on a handle scoped to the
organization, in a read-only transaction unless the grant is for writing.

## Export and deletion

Under Admin → Organization, the owner (permission "Export and delete the
organization") can:

- **Export**: one JSON file with the organization, people, teams, workspaces,
  every session with its messages, every plan with its versions, reviews and
  comments, and the audit log. The export is audited.
- **Delete**: typed confirmation. Everyone loses access at once and no runs
  start; the database sets `purge_after` 7 days later (`DELETION_GRACE_DAYS`),
  so support can undo a mistake. The owner can't undo it or move the date
  (a trigger, migration `0014`). The worker checks every hour and deletes due
  organizations: every row carrying the `organization_id` goes by cascade
  (a test checks no row is left in any table, and that every
  `organization_id` is a cascading foreign key), repo snapshots go at the next
  warm-pool sync, and `github_trials` keeps its row without the id. The
  organization's data keys go first, in the key management service too
  (HALL-53), so its secrets can't be read from a backup either.

A suspended organization can still leave: while it is suspended (and not
being deleted), sign-in and Admin → Organization stay open, so its owner can
sign in, export and delete it. Everything else answers 403 with the reason.
An organization being deleted is closed to everyone.

## Regions and source

- `GUSTWORK_REGION` is this deployment's region (default `eu`). `GUSTWORK_REGIONS`
  lists every region's sign-up address, `eu=https://gustwork.example,us=https://us.gustwork.example`;
  with more than one, sign-up asks where the data lives and sends the person to
  that region's sign-up page with the organization's name and address filled
  in. The person's name and email are not carried over, so they stay out of
  URLs and access logs.
- `/source`, public on every hosted address, shows the running commit and
  links to its source (AGPL). Release images get `GUSTWORK_COMMIT`;
  `GUSTWORK_SOURCE_URL` overrides the repository.
