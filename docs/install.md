# Install Gustwork on one server

One command puts Gustwork on a single Linux server, on your own domain with
HTTPS, and prints a sign-in link. It takes about ten minutes, most of it
downloading images.

```bash
curl -fsSL https://github.com/maxbenschop/gustwork/releases/latest/download/install.sh | sudo sh
```

> **No release is published yet**, so this command returns 404. Until the first
> one is out, [install from a checkout](#install-from-a-checkout).

This is the small-company path in [Choose your setup](install/README.md).
For Kubernetes, see [deploy-kubernetes.md](deploy-kubernetes.md). For a server
without internet access, see [air-gapped.md](air-gapped.md): the same installer
runs from an offline bundle, with your own certificate. To run
`docker compose` yourself behind your own proxy, see [releases.md](releases.md).

## Before you start

- **A server** running Ubuntu 24.04 or another Linux that Docker supports,
  sized from the [table below](#sizing). The script installs Docker if it is
  missing. An existing Docker needs Compose 2.24 or newer.
- **A DNS name** pointing at the server's public IP address, for example
  `gustwork.example.com`. Certificates need a name, not an IP address; without
  your own domain, a name like `203-0-113-7.sslip.io` (your IP with dashes)
  works.
- **Ports 80 and 443** open to the internet: the certificate is issued over
  them. Port **2222** too, if people will open sandboxes in VS Code or over
  SSH. Nothing else is published.

## What the script does

1. Checks Docker, CPU, memory and disk against the sizing table, and stops on
   a server that is too small (`--force` continues anyway).
2. Asks for the domain and the owner's email.
3. Writes `.env` with generated secrets (`GUSTWORK_SECRET_KEY`, the database
   password), `GUSTWORK_URL` and the owner (`GUSTWORK_OWNER_EMAIL`).
4. Downloads the release's `docker-compose.yml` and layers
   [`compose.server.yml`](../deploy/compose.server.yml) over it: that adds
   [Caddy](https://caddyserver.com), which gets and renews the certificate,
   serves the web app and carries the browser terminal over
   `wss://<domain>/_attach`. Postgres and the web app publish no ports.
5. Pulls the images, applies the database migrations and starts everything.
6. Schedules a nightly backup of the database (a systemd timer, or cron;
   `--no-backup-schedule` skips it; see [Day 2](install/day-2.md#backups)) and
   takes the first one.
7. Waits until `https://<domain>` answers. Behind NAT, or with a name that
   leads here only from other machines, a server can't open its own address.
   Then it is enough that Gustwork answers on the server itself, and the script
   says so.
8. Prints a one-time sign-in link for the owner and runs `gustwork doctor`.

Everything lives in `/opt/gustwork`: `.env`, the two compose files,
`caddy/Caddyfile`, `backups/`, and the `gustwork` command (linked into
`/usr/local/bin`).

Without questions, for scripts:

```bash
curl -fsSL https://github.com/maxbenschop/gustwork/releases/latest/download/install.sh |
  sudo sh -s -- install --domain gustwork.example.com --email you@example.com --yes
```

`--version 0.3.0` installs that release instead of the newest. To try Gustwork
on your own machine, use `--domain localhost`: plain HTTP on
`http://localhost`, published to this machine only.

### Install from a checkout

The same installer can build the images on the server instead of downloading a
release. It needs git, access to the repository and several more minutes the
first time. Running `gustwork install` again rebuilds them too; the rest of this
page applies as written.

```bash
git clone https://github.com/maxbenschop/gustwork.git
cd gustwork
sudo ./deploy/install.sh install --build
```

Keep the checkout where it is: `.env` records its path (`GUSTWORK_SOURCE`), and
later builds use it. To move to newer code, run `git pull` in the checkout and
then `sudo gustwork upgrade`, which backs up the database and rebuilds. To
switch to a published release, name it: `sudo gustwork upgrade X.Y.Z`.

### After it finishes

Open the sign-in link. Admin → Setup then walks you through connecting GitHub
(Gustwork creates the GitHub App for you, with its webhook and secret when
GitHub can reach the install) and adding a model provider. Until then
`gustwork doctor` reports both as missing.

The link works once, for 15 minutes. For another one:

```bash
gustwork auth link you@example.com
```

To send sign-in links, invitations and notifications by email, open
**Admin → Security → Email**, enter your mail server and send a test email
(docs/sign-in.md, "Email"). Nothing on the server changes and nothing restarts.
Alternatively set `GUSTWORK_SMTP_URL` (and `GUSTWORK_EMAIL_FROM`) in
`/opt/gustwork/.env` and run `gustwork install` again; the variables win over
the form, which then shows them read-only.

### Trying Gustwork on a laptop

On `--domain localhost`, or on a machine behind NAT, GitHub can't deliver
webhooks to Gustwork, so the App is created without one. The same goes for a
name only your network can reach: a domain behind a VPN, split-horizon DNS, or a
Tailscale name (`*.ts.net`). Gustwork looks up its own name when it creates the
App, and when the name resolves only to private, loopback, link-local or
Tailscale (100.64.0.0/10) addresses, it leaves the webhook off. Plans, hand-offs and
the pull requests agents open work as usual. For the rest, Gustwork polls
GitHub every 2 minutes instead: it lists pull requests that are new, pushed to
or marked ready for review, `gustwork` and `gustwork:flaky` labels and
`/gustwork` comments in each workspace's repository, and handles them as a
webhook would have.

| Feature | With webhooks | With polling |
| --- | --- | --- |
| Automatic reviews of pull requests | On | Within 2 minutes |
| Work started from a `gustwork` label | On | Within 2 minutes |
| Work started from `/gustwork` comments, `/gustwork fix` included | On | Within 2 minutes |
| Code search updates on push | On | Every 10 minutes |
| Deploy status of merged pull requests | On | Off for GitHub deployments; [reports to the API](deploys.md#any-other-deploy-system-post-apiv1deployments) work |

Admin → Setup and Admin → System show the same list for your install.
`GUSTWORK_GITHUB_POLL_MINUTES` in `.env` changes the interval (1 to 60), and
`off` turns polling off.

To turn everything on without creating the App again, give GitHub a way in
with a tunnel. Any tunnel that gives you a public HTTPS URL for the install
works: Cloudflare Tunnel, ngrok, Tailscale Funnel. With Cloudflare's
[`cloudflared`](https://developers.cloudflare.com/cloudflare-one/connections/connect-networks/downloads/),
no account needed:

```bash
cloudflared tunnel --url http://localhost --http-host-header localhost
```

(For `pnpm dev`, use `--url http://localhost:3000` and leave out the
`--http-host-header` flag.) It prints a URL like
`https://words-words.trycloudflare.com`. Then:

1. Under **Admin → Security**, save that URL as Gustwork's address. Links in
   GitHub comments and emails use it from then on. You can still open Gustwork
   at `http://localhost`, except in Safari, which signs you in only at the new
   address ([sign-in.md](sign-in.md#the-gustwork-url)).
2. Under **Admin → Setup**, in the GitHub step, press **Add webhook**. Gustwork
   sets the App's webhook URL to `<that URL>/api/webhooks/github` with a new
   secret.
3. GitHub's API can't turn a webhook on, so do that on GitHub: open the App's
   settings (Setup links to them), tick **Active**, subscribe to the events
   `pull_request`, `issues`, `issue_comment`, `push`, `repository` and
   `deployment_status`, and save.

Every couple of minutes Gustwork asks GitHub which events the App subscribes to
and whether its latest webhook delivery succeeded. It stops polling for an event
only when GitHub delivers it, and Setup and **Admin → System** show each feature
as on once its events arrive. A missed event checkbox shows as off or checked
every 2 minutes, and System shows the time and result of GitHub's last delivery.
An event that polling and the webhook both see while the webhook comes on is
handled once. A quick tunnel gets a new URL each time it starts. When the old
URL stops working, GitHub's deliveries fail and Gustwork goes back to polling.
The same holds for an App created with a webhook GitHub can't reach: until
GitHub's latest delivery succeeds, Gustwork polls, and Setup and System say
GitHub can't deliver webhooks to the address. (Tailscale Funnel makes a
`ts.net` name public: the App starts by polling, and **Add webhook** turns
webhooks on.)
Save the new URL and press **Add webhook** again. For more than a trial, use a
named tunnel, or install on a domain GitHub can reach.

The webhook route checks GitHub's signature on every delivery, so anyone who
finds the tunnel's URL can't start work through it. The rest of Gustwork is
reachable through the tunnel too, behind its usual sign-in.

### A GitHub organization with an IP allow list

An organization on GitHub Enterprise Cloud can
[accept only the addresses on its list](https://docs.github.com/en/enterprise-cloud@latest/organizations/keeping-your-organization-secure/managing-security-settings-for-your-organization/managing-allowed-ip-addresses-for-your-organization),
for the website, the API and Git. Until Gustwork's address is on it, GitHub
turns Gustwork away, although the App is installed and its credentials work.
Runs, Admin → Setup and `gustwork doctor` say so when that is the reason.

The address to add is the public one that the web app and the worker connect
from: the server's own, or that of the NAT gateway or proxy it goes out through.
When the two leave from different addresses, add both. A run that couldn't clone
shows the address GitHub saw. It can go in either place:

- on the organization's list: an owner adds it on GitHub under **Settings →
  Authentication security → IP allow list**;
- on [the list of the GitHub App itself](https://docs.github.com/en/enterprise-cloud@latest/apps/maintaining-github-apps/managing-allowed-ip-addresses-for-a-github-app),
  when the organization has **Enable IP allow list configuration for installed
  GitHub Apps** on. That suits an App installed on several organizations.

GitHub can take a few minutes to apply a change.

### Running it again

`gustwork install` is safe to run again, and is how you apply a change to
`.env` or move to another domain. It never changes a value that is already in
`.env`, apart from the domain and email you give it: the secret key and the
database password are written once. After a change of domain it saves the new
address in the app too (the one on Admin → Security, which links, emails and
single sign-on use). What it can't reach it tells you: your GitHub App's webhook
and callback URL, and the redirect URL at your identity provider.

It also stays on the release that is installed: run again without `--version`,
it downloads nothing, keeps the compose files it has, and pulls no image that
Docker already has. Moving to a newer release is `gustwork upgrade`. (`gustwork
install --version <x.y.z>` on an existing install moves in the same way: a
backup first, and back to the release you had when it fails.)

`--email` names the owner only until first-run setup has happened, which is the
first start. After that it changes where certificate notices go; the owner
hands over ownership in the app under Admin → People.

Keep a copy of `.env` somewhere else than on this server, and the backups too:
with those two you can [get back from losing it](install/day-2.md#losing-the-server).
Without `GUSTWORK_SECRET_KEY` the saved model API keys and the GitHub App's key
cannot be read.

Local changes to the compose setup go in `/opt/gustwork/compose.override.yml`;
the installer and `gustwork upgrade` replace the other two files.

## gustwork doctor

```bash
gustwork doctor
```

checks what the install depends on and prints a fix under each failure:

| Check | What it looks at |
| --- | --- |
| Secret key | `GUSTWORK_SECRET_KEY` is set and decrypts what is stored |
| Stored secrets | Every stored secret can be decrypted, no key rotation is half done, and with a key management service nothing is still readable without it |
| Database | Postgres answers |
| Migrations | The schema is the one this version expects |
| Worker | A worker reported in during the last two minutes |
| Sandbox access | Docker, the cluster or Firecracker, whichever `GUSTWORK_SANDBOX_PROVIDER` names |
| Sandbox image | The default sandbox image is there |
| Sandbox CPUs | With Docker: a sandbox doesn't ask for more CPUs than the Docker host has |
| Egress proxy | The proxy sandboxes reach the internet through |
| GitHub App | The App's credentials work, it is installed somewhere, and no organization's [IP allow list](#a-github-organization-with-an-ip-allow-list) turns this server away |
| Public address and webhooks | The address answers over HTTPS, and a webhook secret is set. A warning, not a failure, when only the server itself can't open it (behind NAT, for example) |
| Email (SMTP) | The mail server accepts a connection |
| Model providers | At least one provider, and every saved key can be read and is accepted. A cloud (Bedrock, Vertex AI, Azure OpenAI) isn't called |
| Disk space | Warns below 10 GB free, fails below 2 GB |

It exits with 1 when a check fails. The worker runs the same checks every
hour; owners and admins see the latest report, and can run it again, under
**Admin → System**. Outside this install (Kubernetes, a source checkout) the
command is `pnpm gustwork doctor`, or `gustwork doctor` inside the worker
container. In a Pod the fixes name the Helm chart (its Secret and values, the
Ingress, `kubectl`) instead of `.env` and Docker Compose.

## Upgrading

```bash
gustwork upgrade            # the newest release
gustwork upgrade 0.4.0      # a specific one
```

backs up the database to `/opt/gustwork/backups/` (like the nightly
`gustwork backup`: two weeks are kept, at least the ten newest),
downloads that release's compose files, pulls its images and applies its
migrations, all while the release you have keeps running. Then it restarts and
runs `gustwork doctor`. Read the release's "Breaking changes / upgrade steps"
first; [upgrading.md](upgrading.md) explains what is safe to roll back.

If anything fails before the restart (the backup, a mistyped version, a
download, a migration), nothing is restarted and the install goes back to the
release it had. The images of that release stay on the server for a rollback;
those of older releases are removed.

To go back: `gustwork upgrade <previous version>`. The older release runs on the
newer schema within the support window. If you need the old data as well,
restore the backup that the upgrade made first. Everything after it is lost:

```bash
sudo gustwork upgrade <previous version>
sudo gustwork restore /opt/gustwork/backups/gustwork-<date>-<time>.sql.gz
```

Other commands: `gustwork compose <args>` is `docker compose` for this install
(`gustwork compose logs -f worker`, `gustwork compose ps`), and anything else runs
in the worker (`gustwork migrate status`).

## Sizing

Postgres, the web app, the worker and Caddy together need about 1 vCPU and
2 GB. Each agent run is a container that averages about 1 vCPU and 3 GB while
it installs dependencies and runs tests. The installer sets
`GUSTWORK_WORKER_CONCURRENCY` (runs at the same time; the rest queue) from
that: one less than the vCPU count, or what memory allows, whichever is
smaller, up to 8.

| Team | Runs at once | vCPU | Memory | Disk |
| --- | --- | --- | --- | --- |
| Trying it out (the minimum) | 1 | 2 | 4 GB | 40 GB |
| 5 to 15 people | 2 to 4 | 4 to 6 | 8 to 16 GB | 80 GB |
| 15 to 30 people | 5 to 7 | 8 | 24 to 32 GB | 160 GB |

The installer stops below 2 vCPU, 4 GB or 15 GB free, and warns below 4 vCPU,
8 GB or 40 GB free. These are starting points: a monorepo with a heavy test
suite needs more per run. Change `GUSTWORK_WORKER_CONCURRENCY` in `.env` and run
`gustwork install` to apply it.

Disk goes to:

- **Images:** about 10 GB for Gustwork and the default sandbox image, about 3 GB
  more after an upgrade (the previous release's stay, for a rollback), and more
  for each environment image you add.
- **Running sandboxes:** each holds a clone of the repository plus its
  installed dependencies, typically 1 to 5 GB, freed when the run ends.
- **Repo snapshots and warm sandboxes** (for repositories with warm starts
  on): one snapshot per repository, the size of its checkout with
  dependencies installed, typically 1 to 5 GB. During a rebuild (every 30
  minutes by default) the old and the new one exist side by side, so count
  twice that per repository. A worker that starts builds its own, and removes
  what an earlier one left behind within about 10 minutes. Idle warm sandboxes
  (2 per repository by default) share the snapshot's layers and add little until
  a run uses them.
- **Code search:** the index is in Postgres, at most 256 MB of source and
  40,000 files per repository ([code-search.md](code-search.md)). With its
  trigram index, plan for up to three times the indexed source: under 1 GB
  per large repository, far less for most.
- **Postgres otherwise:** plans, comments and run events; under 1 GB for most
  teams in the first year.
- **Backups:** two weeks of compressed dumps, and never fewer than ten.

`docker system df` shows what takes the space. `docker system prune` removes
stopped containers, build cache and images without a name. Don't add `-a`: it
also removes the previous release, and the sandbox image while no agent is
running.

When one server is not enough, move to
[Kubernetes](deploy-kubernetes.md).

## Removing Gustwork

Copy `/opt/gustwork/.env` and `/opt/gustwork/backups` elsewhere first if you may
want it back.

```bash
sudo gustwork compose down        # stop; add -v to also delete the database and certificates
sudo systemctl disable --now gustwork-backup.timer   # or take its line out of `sudo crontab -e`
sudo rm -rf /opt/gustwork /usr/local/bin/gustwork /etc/systemd/system/gustwork-backup.*
```
