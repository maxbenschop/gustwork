# Installing and upgrading

Gustwork's database schema is versioned. Each change is a numbered SQL migration
in [`packages/db/migrations`](../packages/db/migrations), and every database
records the ones it has in the `gustwork_migrations` table. A new release
applies its new migrations before its web app and workers start.

## How migrations run

The migrator (`packages/db/src/migrate.ts`):

- takes a Postgres advisory lock first, so it is safe to run from several
  places at once (replicas, Compose, the Helm hook). The others wait, then
  find nothing left to do;
- applies each pending migration in its own transaction, together with the
  row that records it. If one fails, it is rolled back and the database stays
  at the last migration that worked. Fix the cause and run it again: it
  resumes there;
- warns if a migration file changed after it was applied. Merged migrations
  are never edited.

The web app and the worker check the database when they start. If it is
behind the code they log which migrations are missing and the command to run,
then exit:

```
[worker] The database is behind this version of Gustwork: 1 migration not applied (0003_add_x). Run `pnpm db:migrate` ...
```

If the database is *ahead* of the code (a newer release migrated it), they log
a warning and start anyway; see [Rolling back](#rolling-back).

## Docker Compose

`docker compose up -d` does everything. A one-shot `migrate` service (the
worker image) applies the migrations, and `web` and `worker` start only after
it exits successfully.

- **New install:** an empty Postgres gets the whole schema. No other command.
- **Upgrade:** pull or rebuild the images, apply the new migrations while the
  old release still runs, then restart:

  ```sh
  docker compose pull
  docker compose run --rm --no-deps migrate
  docker compose up -d
  ```

  `docker compose up -d` alone also runs the `migrate` service, which applies
  only what is new. But it removes the old web app and worker first: when a
  migration then fails, Gustwork is down until you have fixed the cause or gone
  back to the images you had. Read `docker compose logs migrate`.
- **On the one-server install:** `gustwork upgrade` works in this order, and goes
  back to the release you had when a step before the restart fails
  ([install.md](install.md#upgrading)).

The old worker stops before the new one starts. It first lets running agents
finish for up to 10 minutes (`GUSTWORK_WORKER_DRAIN_SECONDS`, 600 by default,
under an 11-minute `stop_grace_period`), so `docker compose up -d` and
`gustwork upgrade` can take that long. Runs still going after that are handed
to the new worker with their unpushed work saved, and continue where they left
off. Raise the drain only together with `stop_grace_period`, or Docker kills the
worker before it can save that work.

### The database password

`docker-compose.yml` has no database password of its own: it reads
`POSTGRES_PASSWORD` from `.env` and refuses to start without one. It also
publishes its ports on `127.0.0.1` only ([releases.md](releases.md#docker-compose)).
The one-server installer always worked this way; this is about installs run
by hand with `docker compose`.

An install made from a `docker-compose.yml` older than 0.1.0 has the password
`gustwork`, and published Postgres on every network interface. Postgres only
reads `POSTGRES_PASSWORD` when it creates its volume, so the new file does not
change the password of a database that exists. Before upgrading such an
install, either keep the old password by adding `POSTGRES_PASSWORD=gustwork`
to `.env`, or better, change it:

```sh
new=$(openssl rand -hex 24)
printf '\nPOSTGRES_PASSWORD=%s\n' "$new" >> .env     # replace the line if .env already has one
docker compose exec -T postgres psql -U gustwork -c "alter user gustwork password '$new'"
docker compose up -d
```

The line goes into `.env` first because the new file refuses every
`docker compose` command without it; the order works with the old file too.
If the `alter user` fails, take the line out of `.env` again. The web app and
worker keep the old password until `docker compose up -d` recreates them.

Two more things change for such an install:

- If people reached it from other machines, it stops answering them. Move to
  the installer ([install.md](install.md)), which adds HTTPS, or set
  `GUSTWORK_BIND=0.0.0.0` in `.env` to publish the web app, the terminal
  gateway and SSH as before. Postgres stays on `127.0.0.1` either way.
- If the server had a public address, treat the database as exposed: rotate
  `GUSTWORK_SECRET_KEY` ([security.md](security.md), "Rotating keys") and the
  credentials stored in Gustwork.

`gustwork doctor` and Admin → System warn while the password is still
`gustwork`. A checkout used for development keeps it (`.env.example`), on
`127.0.0.1`; if your `.env` is older than this change, add
`POSTGRES_PASSWORD=gustwork` to it.

## Kubernetes (Helm)

The chart runs a `migrate` Job (the worker image) as a `pre-install` and
`pre-upgrade` hook. Helm waits for it; if it fails, the upgrade stops before
any Deployment changes and the old Pods keep running. Its logs:
`kubectl -n gustwork logs job/<release>-migrate` (a failed Job is kept until the
next attempt). Set `migrate.enabled=false` only if you run migrations yourself.

After the Job, web Pods are replaced one by one, then workers one by one. A
worker lets its runs finish for `worker.drainSeconds` before it stops; what
is still running then continues on another worker
([deploy-kubernetes.md](deploy-kubernetes.md#scaling-and-upgrades)).

`helm upgrade --wait` and `--atomic` need a `--timeout` that covers this:
workers × (`worker.drainSeconds` + 2 minutes), so `--timeout 40m` for three
workers with the default 600 seconds. Helm's default of 5 minutes fails the
upgrade while workers are still draining, and `--atomic` then rolls back to
the old version with the new migrations already applied.

## From a source checkout

```sh
pnpm db:migrate            # apply pending migrations
pnpm gustwork migrate status # list applied and pending ones; exits 1 if any are pending
```

## Databases created with `db:push`

Before versioned migrations, the schema was applied with `pnpm db:push`. The
first time the migrator sees such a database (Gustwork's tables are there, but
`gustwork_migrations` doesn't record `0001_baseline`) it adopts it:

1. `0000_legacy_upgrades` runs as before: it converts tables from older
   releases in place (the HALL-8 inbox, provider budgets, plan review notes)
   and does nothing if they are already converted.
2. `0001_baseline`, the schema as of this change, runs in an idempotent form:
   it creates only what is missing (tables, columns, indexes, constraints)
   and changes nothing that is there. A database pushed at the latest schema
   comes out exactly as it was.
3. Everything after the baseline runs normally.

Both adopted migrations are recorded with `adopted = true`. Existing columns
keep their type. If a missing column is `NOT NULL` without a default and its
table has rows, the baseline fails and is rolled back, naming the column; add
it by hand and run the migrator again.

`pnpm db:push` no longer exists.

## Rolling back

Migrations only go forward; there are no down migrations. To roll back a
release, deploy the previous images. Because every migration is
expand/contract (below), the previous release works with the newer schema:
it logs that the database has migrations it doesn't know and starts. When
you upgrade again, nothing is re-applied.

If a migration itself was wrong, the fix is a new migration in a new release,
not a restored backup. Take a backup (`pg_dump`) before upgrading anyway.

## Organization data keys

Stored secrets (model API keys, tool server headers, docs source sign-ins,
single sign-on client secrets, budget Slack webhooks, the GitHub App) can be
encrypted with a data key per organization, wrapped by `GUSTWORK_SECRET_KEY`
or a key management service (docs/hosted.md section 5). Nothing needs to be
re-entered: values saved before are still read with `GUSTWORK_SECRET_KEY`.

This release reads both formats but keeps writing the old one, so the
previous release can still read everything after a rollback. Set
`GUSTWORK_ORGANIZATION_KEYS=1` (or `GUSTWORK_KMS_URL`) to switch now: new
secrets use the data key and the worker re-encrypts the stored ones at start.
After that, don't roll back past this release. The next release turns it on
for everyone.

## Agent branch names (migration 0034)

Migration `0034_branch_patterns` adds three nullable columns:
`organizations.branch_pattern`, `workspaces.branch_pattern` (Admin → Policies
and a workspace's settings, "Agent branch names") and `runs.branch_prefix`, the
prefix the git gateway holds each run to. Nothing changes until someone sets a
pattern: runs keep getting `gustwork/` branches, and a run without a stored
prefix is held to `gustwork/`, as before.

Set a pattern other than the default only once every worker runs this release.
An older worker only grants pushes under `gustwork/`, so a run with another
prefix that it picks up (during a rolling upgrade, or after a rollback) fails
when it pushes. Rolling back is safe otherwise: the old release ignores the new
columns. Changing a pattern later never touches runs already started; they and
the runs that continue their branch keep their prefix.

## More than one code host (migration 0056)

Migration `0056_multiple-code-hosts` adds three nullable columns. The first,
`workspaces.code_host`: Null means the install's default host, which is every
workspace before this release, so a single-host install needs no action. The
column is set only once a second code host is connected under Admin → Setup.
Connect a second host only once every worker runs this release: an older
worker ignores the column and would run a workspace on another host against
the default one. Rolling back is safe until then.

The second, `code_repos.code_host`:
null is the default host, so a single-host install's code search index is
what it was. An older worker indexes the default host only and leaves the
other hosts' rows alone.

The default host now follows the connection made first under Admin → Setup
before a host configured only in `.env` (gustwork#212), so adding a host in
`.env` never moves workspaces. An install that has a stored connection it no
longer uses (a GitHub App made in setup, then `GITLAB_TOKEN` in `.env` to
move to GitLab) would now default to the stored one: set
`GUSTWORK_CODE_HOST` to the host it uses, or disconnect the old one under
Admin → Setup, before upgrading. The worker logs which host is the default when it starts.

The third is `organizations.default_code_host`. The worker of this release records the default host there once one
is configured, and from then on it stays the default while it is configured,
whichever way another host is added. An older worker ignores the column.
Upgrade and let the worker start once before adding a second host in `.env`;
a default no longer configured (an install that moved hosts) is ignored and
replaced.

## Code host connection scopes (migration 0070)

Migration `0070_code-host-scope-path` is the first of two releases that allow
several GitLab, Bitbucket or Azure DevOps connections per install, each scoped
to a group or project (HALL-128). It adds `scope_path` (text, not null,
default `''`, meaning every repository) to `gitlab_connections`,
`bitbucket_connections` and `azure_devops_connections`, and a unique index on
`(organization_id, scope_path)` to each.

This release upserts a connection on that index and stores a scope when the
connect form sends one. The setup page asks for one on Bitbucket Cloud only: the
workspace, which Gustwork needs to list repositories (gustwork#392). It keeps the
unique `organization_id`, because the previous release upserts on it; so an
organization still has one connection per host, and connecting again with
another scope is refused until the old one is disconnected (a Bitbucket
connection without one makes way). Everything still reads that one connection.
Rolling back is safe: the previous release ignores the column, and its
connections get the empty scope.

The next release drops the unique `organization_id` and picks a workspace's
connection by the longest scope that matches its repository. Don't skip this
release on the way there: a release that still upserts on `organization_id`
fails against that schema.

## Writing a migration: the expand/contract rule

During an upgrade the old and new release run at the same time (Kubernetes
rolls Pods one by one; Compose restarts services one after the other), and a
rollback runs the old release against the new schema. So every migration must
keep the previous release working:

- **Allowed in one release:** new tables; new columns that are nullable or
  have a default; new indexes; widening a constraint.
- **Rename** a column or table in two releases: first add the new one and have
  the code write both and read the new one (copying existing data in the same
  migration); in a later release, drop the old one.
- **Drop** a column or table in two releases: first stop using it in the
  code; in a later release, drop it.
- **Make a column `NOT NULL`:** first write it everywhere and backfill; later
  add the constraint.
- Avoid statements that hold long locks on big tables (for example adding a
  column with a volatile default, or building an index on `run_events`
  without `CONCURRENTLY`). Migrations run inside a transaction, so
  `CREATE INDEX CONCURRENTLY` can't be used; for a large table, ship the index
  in a release note for operators instead.

To add a migration: edit `packages/db/src/schema.ts`, then

```sh
pnpm db:generate --name add_thing   # writes packages/db/migrations/NNNN_add_thing.sql
pnpm db:migrate
```

and commit the SQL file with the `meta/` changes. For SQL drizzle can't
generate (moving data, triggers), start from an empty one:
`pnpm --filter @gustwork/db exec drizzle-kit generate --custom --name move_thing`.
CI (`pnpm --filter @gustwork/db check:migrations`) fails when `schema.ts` and the
migrations disagree.
