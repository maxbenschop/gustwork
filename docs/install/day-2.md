# Day 2: running Gustwork

What to do after the install, for each path in [Choose your setup](README.md).

## Upgrades

Releases are signed and versioned. The two latest minor versions get fixes;
security fixes go out as patches for both ([releases.md](../releases.md)). Read
a release's "Breaking changes / upgrade steps" before you move.

| Path | Upgrade | Roll back |
| --- | --- | --- |
| Small | `gustwork upgrade` (or `gustwork upgrade 0.4.0`): backs up the database, pulls, migrates, restarts, runs `gustwork doctor`. If something fails before the restart, the release you have keeps running | `gustwork upgrade <previous version>` ([install.md](../install.md#upgrading)) |
| Medium, large | `helm upgrade gustwork oci://ghcr.io/maxbenschop/charts/gustwork --version X.Y.Z`: the `migrate` hook Job runs before any Pod changes | `helm rollback`, or `helm upgrade` to the previous version |

Migrations only add during a release, so the previous release keeps working on
the new schema and a rollback needs no database restore within the support
window ([upgrading.md](../upgrading.md)). Take a snapshot of a managed
database before a minor upgrade anyway.

Stay within the support window: upgrade at least once per minor release.

## Backups

Back up three things: the database, `GUSTWORK_SECRET_KEY`, and the GitHub App's
private key ([backup-and-restore.md](../backup-and-restore.md)). The key is
never in a backup, and without it a restored database can't read its model
keys.

**Small.** `gustwork install` schedules a nightly backup at 03:15: a systemd
timer (`systemctl list-timers gustwork-backup.timer`), or a root crontab entry
where systemd isn't running (`sudo crontab -l`). It also takes the first one
right away. A server installed before nightly backups existed gets the schedule
at its next `gustwork upgrade`. Each run is `gustwork backup`, which you can also run yourself:

```bash
sudo gustwork backup
```

It dumps the database to `/opt/gustwork/backups/gustwork-<time>.sql.gz`,
readable by root only, and exits with an error, keeping nothing, if the dump
fails or is cut off halfway. Two weeks of backups are kept, and never fewer
than the ten newest. `gustwork upgrade` writes to the same folder.

Copy them off the server. Name a target once and every backup after it is
copied there too (saved in `.env` as `GUSTWORK_BACKUP_TO`):

```bash
sudo gustwork backup --to /mnt/nas/gustwork         # a directory, such as a mounted share
sudo gustwork backup --to s3://my-bucket/gustwork   # S3, with the aws CLI (sudo aws configure)
sudo gustwork backup --to offsite:gustwork-backups  # an rclone remote (sudo rclone config)
sudo gustwork backup --to off                       # stop copying
```

For S3-compatible storage other than AWS (MinIO, R2, Backblaze), also set
`GUSTWORK_BACKUP_S3_ENDPOINT=https://...` in `.env`. The installer installs
neither the aws CLI nor rclone. A directory target keeps two weeks, like the
local folder; for S3 or an rclone remote, set an expiry rule on the bucket.
The target is saved only after a copy to it worked. After that, a failed copy
makes the run exit with an error but keeps the local backup. The cron entry
runs with the `PATH` of whoever installed, so an aws CLI or rclone found by
hand is found at night too; install either before `gustwork install`, or run
it again after.

`gustwork doctor` reports the newest backup's age: a warning when it is older
than 36 hours, a failure when there is none. It also says when nothing runs the
backup nightly, and, with a target set, warns when no copy reached it in 36
hours. When the nightly run fails, read
`sudo systemctl status gustwork-backup.service` (or
`/opt/gustwork/backups/backup.log` under cron).

To schedule backups yourself instead, run `sudo gustwork install
--no-backup-schedule` (`--backup-schedule` turns them back on), and run
`gustwork backup` from your own scheduler, or a script of your own. Doctor
counts any `*.sql.gz` in `/opt/gustwork/backups/`. The manual version of
what `gustwork backup` does, for reference:

```sh
#!/bin/sh
set -eu
dir=/opt/gustwork/backups
file="$dir/nightly-$(date +%F).sql.gz"
mkdir -p "$dir"
umask 077
# The pipeline's status is gzip's, so record pg_dump's failure separately.
rm -f "$file.failed"
{ /usr/local/bin/gustwork compose exec -T postgres pg_dump -U gustwork gustwork || touch "$file.failed"; } | gzip > "$file"
# A complete dump ends with this marker; one cut off halfway doesn't.
if [ -f "$file.failed" ] || ! gzip -dc "$file" | tail -n 5 | grep -q 'PostgreSQL database dump complete'; then
  rm -f "$file" "$file.failed"
  echo "Nightly Gustwork backup failed" >&2
  exit 1
fi
find "$dir" -name 'nightly-*.sql.gz' -mtime +14 -delete
```

To put a backup back:

```bash
sudo gustwork restore /opt/gustwork/backups/gustwork-20261226-031502.sql.gz
```

It loads the backup next to the database in use while Gustwork keeps running,
so a backup that can't be loaded changes nothing. Then it stops the web app and
the worker (running agents get up to 10 minutes to finish), backs up the
database as it is, puts the restored one in its place and starts again. Until
that is done there must be room on the disk for both. Runs that were in
progress when the backup was made are marked failed, for someone to start
again. It asks first; `--yes` answers. On a new server, see
[Losing the server](#losing-the-server).

**Medium and large.** Point-in-time recovery on the managed database, plus a
nightly `pg_dump` to object storage in another region
([backup-and-restore.md](../backup-and-restore.md#kubernetes-and-managed-databases)).

Test a restore once a quarter, on a machine you throw away afterwards. On the
small path, follow [Losing the server](#losing-the-server) with last night's
backup and `--domain localhost`, then run `sudo gustwork compose stop worker`,
so that it doesn't start the runs that were queued in the backup a second time.
**Stored secrets** in `sudo gustwork doctor` says whether the `.env` you kept
fits the backup.

## Losing the server

For the small path. Two things have to be somewhere else than on the server:
its newest backup (`gustwork backup --to`, above) and its
`/opt/gustwork/.env`, in a password manager for example. Everything else is
downloaded again.

1. On the new server, put `.env` back:

   ```bash
   sudo mkdir -p /opt/gustwork
   sudo install -m 600 saved.env /opt/gustwork/.env
   ```

   Do the same with `compose.override.yml` and `caddy/certs/` if you had them.
2. Point the domain at the new server.
3. Run the [installer](../install.md). It finds the domain, the owner and every
   secret in `.env`, so press Enter at its questions. It installs the release
   that `.env` names (`GUSTWORK_VERSION`), or else the newest: a backup from an
   older release is brought up to date when you restore it.
4. Restore the backup:

   ```bash
   sudo gustwork restore gustwork-20261226-031502.sql.gz
   ```

5. Read what `gustwork doctor` says at the end. If the new server is larger or
   smaller than the old one, set `GUSTWORK_WORKER_CONCURRENCY` in `.env` to
   what it can run ([Sizing](../install.md#sizing)) and run
   `sudo gustwork install`.

What people did after the backup was made is lost, apart from what agents had
pushed to your code host by then. Without the old `.env`, leave out step 1.
People, plans and run history still come back, but no secret that was saved in
the app can be read: enter the model keys and the mail server's password again,
and connect your code host and single sign-on again.

## Monitoring

- **Every path:** `gustwork doctor` (on Kubernetes, `gustwork doctor` inside a
  worker Pod) checks the database, migrations, workers, sandboxes, GitHub,
  SMTP, models and disk. The worker runs it every hour; the result is on
  **Admin → System** with running and queued runs.
- **Medium and large:** health probes for Kubernetes, Prometheus metrics from
  the web app (`/api/metrics`, with `GUSTWORK_METRICS_TOKEN`) and the workers
  (port 9464), OpenTelemetry traces, structured JSON logs, and a Grafana
  dashboard with alert rules for a backed-up queue, failing runs, provider
  errors, sandboxes failing to start and high model spend
  ([monitoring/](../monitoring/README.md)).
- **Spend:** Admin → Usage, and budget alerts by inbox, email and Slack
  ([access-and-budgets.md](../access-and-budgets.md)).

## Rotating secrets

| Secret | How |
| --- | --- |
| Model provider API key | Admin → Models: enter the new key, then revoke the old one at the provider. No restart. |
| GitHub App private key, in `.env` or a Kubernetes Secret | Generate a new key in the App's settings on GitHub, replace `GITHUB_APP_PRIVATE_KEY`, restart the web app and the workers, then delete the old key on GitHub. |
| GitHub App created from Admin → Setup | Replacing its key in the app is not built yet. Disconnecting it under Admin → Setup and connecting again creates a new App, which then needs installing on your repositories again. |
| `GITHUB_WEBHOOK_SECRET` | Set the new secret in the App's settings on GitHub and in `.env` or the Secret at the same time, then restart the web app. Deliveries in between are refused; redeliver them from the App's Advanced tab. |
| OIDC client secret | Create a new one at the identity provider, enter it under Admin → Security, then delete the old one. |
| SMTP set under Admin → Security | Enter the new password there and send a test email. No restart. |
| SMTP in `.env` (`GUSTWORK_SMTP_URL`), Slack, Linear, Jira, metrics token | Replace the variable, restart (`gustwork install` on the small path, a rollout on Kubernetes). |
| `GUSTWORK_SECRET_KEY` | In three steps with `GUSTWORK_SECRET_KEY_NEXT` and `GUSTWORK_SECRET_KEY_PREVIOUS`, then `gustwork secrets rotate` ([security.md](../security.md#rotating-keys)). Never just replace it: every stored key is encrypted with it. Keep the old key with backups made before the rotation. |

Rotating credentials never touches running sandboxes: they hold only per-run
keys that end with the run.

## Offboarding people

1. **Remove them in Gustwork** (Admin → People → their page → **Remove from organization**). Their
   sessions end at once. Choose whether their running agents finish or are
   cancelled. Their name stays on what they did, and they can be restored
   with the same role and teams ([permissions.md](../permissions.md#members-invitations-and-removal)).
2. **Remove them in your identity provider.** With SCIM this does step 1 for
   you: Gustwork ends their sessions and tokens at once
   ([sign-in.md](../sign-in.md#deprovisioning)). Without SCIM it only blocks
   new sign-ins, so do step 1 as well.
3. If they were the **owner**, transfer ownership first (Admin → People): the
   last owner can't be removed.
4. If they could reach the server, rotate what they could read: `.env` values
   and the GitHub App key. Rotate `GUSTWORK_SECRET_KEY` too if they could
   read it ([security.md](../security.md#rotating-keys)).
5. Check the audit log for what they changed recently, and export the People
   list for your access review.

Removing someone from an identity provider group takes them out of the mapped
teams at their next SSO sign-in, not before ([sign-in.md](../sign-in.md)).
