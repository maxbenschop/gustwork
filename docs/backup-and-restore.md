# Backups, restore and disaster recovery

Gustwork keeps plans, review history, run logs and encrypted model provider keys.
This page says what to back up, how to restore it, and how fast you can expect
to be back.

## What is state

| Thing | Where | Back it up? |
| --- | --- | --- |
| Postgres database | `pgdata` volume (compose) or your managed database | **Yes.** Everything Gustwork knows: organization, people, workspaces, sessions, plans and comments, runs and their events, providers, environments, and the run queue (pg-boss). |
| `GUSTWORK_SECRET_KEY` | `.env` or your secret manager | **Yes, separately.** It encrypts provider API keys in the database. Lose it and every stored key is unreadable; a backup can't help. It is never written into a backup. |
| GitHub App private key | `github-app.private-key.pem` or `GITHUB_APP_PRIVATE_KEY` | **Yes, separately.** You can generate a new one in the App's settings on GitHub, so losing it is an inconvenience, not data loss. |
| `.env` | the install's directory | **Yes.** It is small; keep a copy with the two keys above. |
| Sandbox images and registry | Docker or your registry | No. Rebuild with `pnpm sandbox:build` or your image pipeline. |
| Sandboxes, warm pools | Docker | No. Each run starts a fresh sandbox. |
| Blueprints and prompts | `blueprints/`, `prompts/` in this repository | Keep them in git, like the rest of your changes. |

After rotating `GUSTWORK_SECRET_KEY` ([security.md](security.md#rotating-keys)),
keep the old key with the backups made before the rotation: restoring one of
them needs it as `GUSTWORK_SECRET_KEY_PREVIOUS`, followed by `gustwork secrets
rotate`. With a key management service as the master key, a restore needs that
service and the same key in it; the backup holds only wrapped data keys.

Store `GUSTWORK_SECRET_KEY` and the GitHub App key in a password or secret
manager that does not live on the Gustwork server. The setup checklist on the
home page reminds the owner until someone confirms it is done.

## Docker compose installs

Three kinds of install, each with its own commands:

- **The one-server install.** `gustwork install` already schedules a nightly
  `gustwork backup` (a compressed `pg_dump`, two weeks kept, optionally copied
  off the server), and `gustwork restore <file>` puts one back, on the same
  server or a new one: [install/day-2.md](install/day-2.md#backups).
- **Only `docker-compose.yml` and `.env`,** with the published images: see
  [Without a checkout](#without-a-checkout).
- **A checkout** run with `docker compose`: `pnpm gustwork backup` and
  `pnpm gustwork restore`, below.

### Without a checkout

Back up, from the folder with `docker-compose.yml`:

```bash
docker compose exec -T postgres pg_dump -U gustwork gustwork | gzip > gustwork-$(date +%F).sql.gz
gunzip -c gustwork-$(date +%F).sql.gz | tail -n 5      # must say "PostgreSQL database dump complete"
```

Restore, on the same machine or on a new one with the same `.env`. This
replaces what is in the database now, so back that up first if you need it:

```bash
docker compose stop web worker                         # does nothing on a new machine
docker compose run --rm migrate                        # starts Postgres; on a new machine it makes the database's roles
docker compose exec -T postgres psql -U gustwork -d postgres -c 'drop database gustwork' -c 'create database gustwork'
gunzip -c gustwork-2026-12-26.sql.gz | docker compose exec -T postgres psql -U gustwork -d gustwork -q -1 -v ON_ERROR_STOP=1
docker compose exec -T postgres psql -U gustwork -d gustwork -c "update runs set status = 'failed', error = 'Interrupted: Gustwork was restored from a backup while this run was in progress. Start it again.', finished_at = now() where status = 'running'"
docker compose up -d
```

If loading it fails, the database is empty and Gustwork stays stopped. Fix the
cause and load it again, or load the backup you made first.

### Back up

```bash
pnpm gustwork backup                       # writes ./gustwork-backup-<time>/
pnpm gustwork backup --out /backups/gustwork-nightly
```

A backup is a folder with two files:

- `gustwork.dump`: `pg_dump` in the custom format, from a single consistent
  snapshot, so it is safe to take while Gustwork is running.
- `manifest.json`: Gustwork's version, the schema level (how many migrations in
  `packages/db/migrations` it knew), the Postgres version, the dump's SHA-256, the
  row count of every table, and a one-way fingerprint of `GUSTWORK_SECRET_KEY`
  (enough to tell keys apart, useless for decrypting).

`pg_dump` runs inside the compose `postgres` service, so its version always
matches the server. Run the command from the Gustwork checkout; it reads `.env`.

The dump contains plans, comments and encrypted provider keys: treat it as
sensitive. Both files are created readable by their owner only. Copy backups
off the machine (object storage with versioning, another host) and keep them
at least as long as you need run history; audit logs are meant to be kept for
a year.

A nightly cron entry:

```cron
15 3 * * * cd /opt/gustwork && pnpm -s gustwork backup --out /backups/gustwork-$(date +\%F) && rclone copy /backups remote:gustwork-backups
```

### Restore

```bash
docker compose up -d postgres              # an empty install: fresh volume
pnpm gustwork restore ./gustwork-backup-2026-12-02T03-15-00Z
docker compose up -d                       # web and worker
```

Restore checks, in this order, and stops without changing anything if one fails:

1. The dump matches the SHA-256 in its manifest.
2. The backup is not from a **newer** Gustwork version or schema level. Upgrade
   Gustwork first, then restore. Backups from older versions restore fine; if
   the schema level is older, restore tells you to run `pnpm gustwork migrate` (with Docker Compose,
   `docker compose up -d` runs the `migrate` service first, which does it).
3. `GUSTWORK_SECRET_KEY` is the key the backup was made with. If you have truly
   lost it, `--ignore-key-mismatch` restores anyway; then re-enter every
   provider key under **Models**.
4. The database has no workspaces, sessions, runs or providers. To restore
   over an install that is in use, take a backup of it first, stop the web
   app and worker (`docker compose stop web worker`) so nothing writes to the
   database or recreates the queue meanwhile, then pass `--force`.

Restore then drops Gustwork's schemas (`public`, which holds the `gustwork_migrations` journal, `pgboss` and the legacy `drizzle`) and loads
the dump **in the same transaction**: if anything fails part way (a damaged
dump, an object the server can't create, a dropped connection, Ctrl-C), the
transaction rolls back and the database keeps its old data. Finally it checks
every table's row count against the manifest.

### After a restore

- **Runs that were in progress** when the backup was taken are marked failed
  with "Interrupted: Gustwork was restored from a backup…". Their sandboxes are
  gone; start them again. Anything they pushed is still on GitHub.
- **Queued runs** keep their queue jobs and start when the worker does.
- **Sandboxes and warm pools** rebuild themselves on the next run.
- Restore does not touch GitHub. Draft PRs opened after the backup still
  exist there but are not linked to a run any more.
- Code search and docs indexes (planned) are derived data and will re-sync
  from the repositories; they are not part of a backup.

## Kubernetes and managed databases

When you run Gustwork on Kubernetes ([deploy-kubernetes.md](deploy-kubernetes.md)), use a managed
Postgres (RDS, Cloud SQL, Azure Database, Crunchy, CloudNativePG) and let it
do backups:

- Turn on **point-in-time recovery** with at least 7 days of retention, and
  automated daily snapshots kept as long as your run-history policy requires.
- Restore into a new instance, point `DATABASE_URL` at it, then mark runs
  that were in progress as interrupted (below).

For an extra copy outside the provider, or for self-run Postgres, a CronJob
can write `pg_dump` files to S3 or GCS:

```yaml
apiVersion: batch/v1
kind: CronJob
metadata: { name: gustwork-pg-dump }
spec:
  schedule: "15 3 * * *"
  concurrencyPolicy: Forbid
  jobTemplate:
    spec:
      backoffLimit: 1
      template:
        spec:
          restartPolicy: Never
          volumes: [{ name: dump, emptyDir: {} }]
          initContainers:
            - name: dump
              image: postgres:17          # match your server's major version
              command: ["sh", "-c", 'pg_dump -Fc --no-owner --no-privileges -d "$DATABASE_URL" -f /dump/gustwork.dump']
              envFrom: [{ secretRef: { name: gustwork-env } }]   # holds DATABASE_URL
              volumeMounts: [{ name: dump, mountPath: /dump }]
          containers:
            - name: upload
              image: amazon/aws-cli:2.22.0  # or google/cloud-sdk with gsutil cp
              command: ["sh", "-c", 'aws s3 cp /dump/gustwork.dump "s3://my-gustwork-backups/$(date +%F)/gustwork.dump"']
              volumeMounts: [{ name: dump, mountPath: /dump }]
```

Give the job credentials through IRSA or Workload Identity rather than keys,
and turn on bucket versioning and a lifecycle rule for retention.

These dumps have no manifest. Restore one with `pg_restore` into an empty
database of the same or a newer Gustwork version, then mark the runs that were in
progress as interrupted:

```bash
pg_restore --no-owner --no-privileges --single-transaction -d "$DATABASE_URL" gustwork.dump
psql "$DATABASE_URL" -c "update runs set status = 'failed', error = 'Interrupted: Gustwork was restored from a backup while this run was in progress. Start it again.', finished_at = now() where status = 'running'"
```

`pnpm gustwork backup --local` and `pnpm gustwork restore --local` use `pg_dump`,
`pg_restore` and `psql` from `PATH` against `DATABASE_URL` instead of the
compose service, with all the checks above. The client tools must be the same
major version as the server, or newer.

With `sslmode=verify-full` or `verify-ca` in `DATABASE_URL`, the tools check the
server's certificate against `sslrootcert` from the address, or else
`PGSSLROOTCERT`, or else `NODE_EXTRA_CA_CERTS`. With none of these they use
`~/.postgresql/root.crt`, or, for `verify-full` with client tools from version 16
on, the authorities your system trusts.

## Recovery objectives

RPO is how much work you can lose; RTO is how long until Gustwork is back.

| Install | Backups | RPO | RTO |
| --- | --- | --- | --- |
| Evaluation or small team, one server | Nightly `gustwork backup`, copied off the server | 24 hours | About 1 hour: [new server](install/day-2.md#losing-the-server), install, restore |
| Team in production, compose or Kubernetes | Managed Postgres with point-in-time recovery, plus a nightly dump to object storage | 5 minutes | Under 1 hour |
| Large organization | Managed Postgres with point-in-time recovery and a standby or cross-region replica, nightly dumps in another region | Under 5 minutes | Under 30 minutes, practised twice a year |

Whatever the tier, a restore only works with `GUSTWORK_SECRET_KEY`. Test one:
restore last night's backup into a throwaway install and open the home page.
CI does exactly this before every change reaches `main` (the `backup-restore` job in
`.github/workflows/ci.yml`).
