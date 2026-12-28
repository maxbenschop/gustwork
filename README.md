<p>
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="docs/design/brand/gustwork-lockup-reverse.svg">
    <img src="docs/design/brand/gustwork-lockup.svg" alt="Gustwork" height="40">
  </picture>
</p>

**Plan with your team. Hand the work to background agents. Ship reviewed PRs.**

Gustwork is an open-source, self-hostable platform for running coding agents
the way the best engineering orgs do internally: an agent researches your
code, writes a plan your team reviews and comments on, then hands the approved
plan to an unattended agent that works in a sandbox, opens a draft PR, fixes
CI once, and runs preset AI reviewers before a human approves.

It runs in your cloud, with your models: hosted APIs or self-hosted ones.

```
 Ask / plan ──► Plan document ──► Team comments ──► Hand off ──► Agent in sandbox
 (research)     (versioned)       (inline)                         │
                                                                    ▼
          Human approves ◄── Preset reviewers ◄── CI (≤2 rounds) ◄── Draft PR
```

## Why

Companies like Stripe, Ramp and Spotify built internal platforms like this and
now merge thousands of agent-written PRs a week. Each took a dedicated team.
Gustwork packages the same ideas so a 50-person team can run them too:

- **Plans are first-class.** Versioned, commentable, approved, then executed as a stack of small PRs.
- **Blueprints, not vibes.** Workflows mix deterministic steps (clone, lint, push, wait for CI) with agent steps. Deterministic steps never call a model.
- **Bring your own models.** The org owner registers Anthropic, OpenAI, Amazon Bedrock, Google Vertex AI, Azure OpenAI or any OpenAI-compatible endpoint (vLLM, Ollama, LiteLLM) once; everyone can use them. The clouds are called natively, with the worker's IAM role, Workload Identity or managed identity when you want no stored keys ([docs/cloud-providers.md](docs/cloud-providers.md)). Keys are encrypted at rest and never enter a sandbox: agents get a per-run, budget-capped key for the built-in model gateway, which also falls back to other models when a provider is down and logs every call.
- **The agents you know.** Gustwork drives Claude Code and Codex CLI headlessly instead of shipping its own agent loop.
- **Take over when the agent is stuck.** Open a terminal, VS Code or Cursor in the agent's sandbox, fix what it could not, and hand back with a note.
- **Sandboxed by default.** Every run gets a fresh container with no internet except an allowlist of hosts. Sandboxes run as Docker containers, Kubernetes Pods (optionally gVisor or Kata) or Firecracker microVMs: set `GUSTWORK_SANDBOX_PROVIDER`.
- **Preset reviewers.** Correctness, tests, security and API design prompts you can edit, run on every agent PR or any human PR.
- **Reviewer evals.** Replay past pull requests that caused incidents through a reviewer, see what each prompt version catches and how much noise it adds, then promote the better one ([docs/evals.md](docs/evals.md)).
- **Fast feedback before CI.** Before every push, agents run the repo's checks and only the tests their change affects, picked from a coverage map or the test runner's own graph, so a broken test costs seconds instead of a CI round ([docs/test-selection.md](docs/test-selection.md)).
- **Humans stay in charge.** Agents never merge. After two failing CI rounds the run comes back to a person.

## Quick start

### Try it

Not sure which setup fits your company? [Choose your setup](docs/install/README.md)
compares one server, Kubernetes and a large multi-pool install, with what to
prepare, sizing and cost, and running it afterwards.

> **No release is published yet.** The release downloads, the images and the
> Helm chart below return 404 or "not found" until the first one is out.
> For now, [install from a checkout](#install-from-a-checkout).

#### Install from a checkout

This builds the images on the machine itself. You need Docker, git and access
to this repository. On a Linux server with a DNS name pointing at it, the
installer sets up HTTPS and prints your sign-in link:

```bash
git clone https://github.com/maxbenschop/gustwork.git
cd gustwork
sudo ./deploy/install.sh install --build
```

Keep the checkout: `git pull` in it, then `sudo gustwork upgrade`, moves to newer
code ([docs/install.md](docs/install.md#install-from-a-checkout)).

To try it on one machine, on `127.0.0.1` only and over plain HTTP, run this in the checkout instead:

```bash
cp .env.example .env
# in .env: set GUSTWORK_SECRET_KEY (openssl rand -base64 32) and POSTGRES_PASSWORD (openssl rand -hex 24)
docker compose -f docker-compose.yml -f docker-compose.build.yml up -d --build
docker compose logs web         # the setup code for step 1 below
```

#### Install on a server

On a Linux server with a DNS name pointing at it, one command sets up Docker,
HTTPS and Gustwork, and prints your sign-in link ([docs/install.md](docs/install.md)):

```bash
curl -fsSL https://github.com/maxbenschop/gustwork/releases/latest/download/install.sh | sudo sh
```

Afterwards `gustwork doctor` checks the install and prints a fix for anything
that is wrong, and `gustwork upgrade` moves to a new release.

#### Run a release by hand (Docker only)

For trying Gustwork on one machine: everything answers on `127.0.0.1` only, over plain HTTP.
On a server, use the installer above.

```bash
curl -fsSLO https://github.com/maxbenschop/gustwork/releases/latest/download/docker-compose.yml
curl -fsSL -o .env https://github.com/maxbenschop/gustwork/releases/latest/download/env.example
# in .env: set GUSTWORK_SECRET_KEY (openssl rand -base64 32), POSTGRES_PASSWORD (openssl rand -hex 24)
# and the GitHub App settings
docker compose up -d            # Postgres, schema upgrade, web on http://localhost:3000 + worker
docker compose logs web         # the setup code for step 1 below
```

Or on Kubernetes: `helm install gustwork oci://ghcr.io/maxbenschop/charts/gustwork`
([docs/deploy-kubernetes.md](docs/deploy-kubernetes.md)). Images are signed and
versioned; see [docs/releases.md](docs/releases.md) for upgrading, verifying and
the support window. No internet access where it runs? Every release has an
offline bundle: [docs/air-gapped.md](docs/air-gapped.md).

After installing:

1. **Set up:** the web server logs `Gustwork is not set up. Open http://localhost:3000/setup and enter setup code 4821-7730`. Open it, enter the code and create the owner account. (The installer, and any install with `GUSTWORK_OWNER_EMAIL` set, prints a sign-in link for the owner instead.)
2. **Admin → Setup** (also on Home until it's done) walks the owner through the rest, each step checked against live data, skippable and reopenable:
   - **Connect GitHub:** one click creates Gustwork's GitHub App (on your account, an organization, or GitHub Enterprise Server) and takes you to install it.
   - **Add a model:** presets for Anthropic, OpenAI and OpenAI-compatible servers, with **Test connection** and a rough cost per run.
   - **Set a monthly budget:** an amount suggested from your team size and model, with alerts at 80% and 100%.
   - **Sign-in**, **choose how plans are approved** (whether a plan needs a teammate's approval before an agent starts) and **invite people**, then **create a workspace** for your team (a new organization starts with one, named after it) from a repository the App can reach, with its readiness report.
   - **Hand off a first task:** the readiness report's suggested fix, or a small starter task, ending in a draft PR. Neither waits for a plan approval.
3. After that: start a session, ask a question or choose **Write a plan**, comment, **Revise plan**, and **Hand off to agent**. Watch it under **Runs**.

With Docker only, `docker compose up -d` runs the published images (above): Postgres, the database
migrations, then the web app and a worker. Add `-f docker-compose.build.yml` to build them from
your checkout. To upgrade, set `GUSTWORK_VERSION` in `.env` and follow
[docs/upgrading.md](docs/upgrading.md#docker-compose). People sign in with single sign-on (OIDC or SAML), email links, passkeys or GitHub; see
[docs/sign-in.md](docs/sign-in.md).
Keep `GUSTWORK_SECRET_KEY` in a secret manager and back up the database: the installer schedules it
nightly, a checkout has `pnpm gustwork backup`, and with only the compose file it is this command
(restoring is in [docs/backup-and-restore.md](docs/backup-and-restore.md#without-a-checkout)):

```bash
docker compose exec -T postgres pg_dump -U gustwork gustwork | gzip > gustwork-$(date +%F).sql.gz
```

### Develop Gustwork

Requirements: Node 22.19+, pnpm 10, Docker.

```bash
cp .env.example .env            # set GUSTWORK_SECRET_KEY (and GUSTWORK_URL if not localhost:3000)
pnpm install
pnpm bootstrap                  # starts Postgres and applies the database migrations
pnpm db:seed                    # optional: demo data to click around
pnpm sandbox:build              # builds the agent sandbox image
pnpm dev                        # web on http://localhost:3000 + worker
```

Then follow the steps under "After installing" above, on http://localhost:3000.
After `pnpm db:seed`, skip step 1 and sign in as the demo owner with
`pnpm gustwork auth link sam@acme.com`.

### Connecting GitLab or Bitbucket instead

Code on GitLab (gitlab.com or self-managed)? Choose **Connect GitLab instead**
in the first setup step and paste an access token, or set `GITLAB_TOKEN`
in `.env`. Pages then say "merge request", and everything below works the same
way. On Bitbucket (Cloud or Data Center), choose **Connect Bitbucket instead**
and paste an access token, or set `BITBUCKET_TOKEN` (and `BITBUCKET_WORKSPACE`
for Cloud). See [docs/code-hosts.md](docs/code-hosts.md). An install can use
several code hosts: each workspace is on one.

Azure DevOps works the same way: choose **Connect Azure DevOps instead** and sign
in with a service principal, a managed identity or a personal access token, or set
`AZURE_DEVOPS_ORG` and a credential in `.env`.

GitLab, Bitbucket and Azure DevOps are in **beta**: they pass the same tests as
GitHub, but only GitHub has had full runs against the real service.

### Connecting GitHub

Gustwork talks to GitHub as a GitHub App. The easiest way to create it is
**Admin → Setup → Connect GitHub**: it uses GitHub's
[manifest flow](https://docs.github.com/apps/sharing-github-apps/registering-a-github-app-from-a-manifest)
from the browser, stores the App's id and private key encrypted in the
database, and sends you on to install it. The worker picks it up within a
minute; nothing to restart. GitHub must be able to redirect your browser back
to Gustwork, so set Gustwork's URL (Admin → Security, or `GUSTWORK_URL`) when it sits
behind a proxy. When that URL is reachable from GitHub (not localhost or a
private network), the App is created with its webhook and secret too, so
automatic reviews and work from issues need no `.env` changes either. When it
isn't, Gustwork polls GitHub instead, and a tunnel plus **Add webhook** turns
webhooks on later (docs/install.md, "Trying Gustwork on a laptop").

To keep the App in `.env` instead, `pnpm github:app` creates it from the same
manifest ([`packages/forge-github/src/manifest.ts`](packages/forge-github/src/manifest.ts);
add `--org <name>` for an organization): it saves the private key to
`github-app.private-key.pem` (gitignored) and prints `GITHUB_APP_ID` and
`GITHUB_APP_PRIVATE_KEY_PATH`. With docker compose, put the key inline as
`GITHUB_APP_PRIVATE_KEY`; the script prints the command. These variables win
over an App stored by Admin → Setup.

The App asks for contents, pull requests and issues (write), checks, commit statuses,
actions, deployments and metadata (read). Commit statuses let runs see CI that reports
outside GitHub Checks (Jenkins, CircleCI, Buildkite). Actions lets a run see which
workflows ran for a commit, and the agent that fixes CI read the log of a failed
GitHub Actions job. An App created before either was added keeps working without
it: on checks alone, on each check's summary and annotations, and waiting out the
CI timeout for a pull request that no workflow runs for. Add **Commit statuses: read**
and **Actions: read** to the App and accept them on each installation. Each run mints its own installation token, scoped to the one
repository it works on and valid for an hour; it is re-minted before it
expires. Tokens never enter the sandbox: agents clone and push through the
worker's git gateway, which only accepts pushes to the run's `gustwork/` branch
(see [docs/security.md](docs/security.md#github-access)).

### Reviewing every pull request

Gustwork can review pull requests as they are opened, including the ones people
write, and re-review only the new commits on each push. GitHub has to be able
to reach Gustwork for this:

1. Point the App's webhook at `https://<your Gustwork>/api/webhooks/github`,
   give it a secret and subscribe it to the **Pull request** event.
   Admin → Setup and `pnpm github:app --url https://<your Gustwork>` do this when
   they create the App; for an existing App, do it in the App's settings on GitHub.
2. Put the secret in `.env` as `GITHUB_WEBHOOK_SECRET` and restart the web
   app (an App created from Admin → Setup keeps GitHub's secret in the
   database instead). Deliveries without a valid signature are refused, and so
   is everything while no secret is set.

Each workspace chooses what gets reviewed: when it is created (the new
workspace dialog and setup's first workspace step, with a rough cost per
review), and later under **Automatic reviews** on its page. The choices are
every pull request, only pull requests from agents (the default for new
workspaces; workspaces created before that keep their setting), or none. Drafts are skipped until they are marked ready and pull requests from
bots such as Dependabot are skipped, unless you switch those on. The same card
sets the model the reviews use. Reviews run on a model the workspace's team
may use and count against its budget; none is queued while that budget is
used up. A push that merges the base branch in ("Update branch"), or a
force-push, gets a review of the whole pull request instead of the new commits.

The same webhook starts work from GitHub issues when the App is subscribed to
the **Issues** and **Issue comment** events too: labelling an issue `gustwork` or
commenting `/gustwork plan` starts a plan session and posts the plan back. Linear
and Jira issues work the same way once connected in Settings → Integrations; see
[docs/issue-trackers.md](docs/issue-trackers.md).

Agents can search code across every repository the App can read (Admin →
Code search, [docs/code-search.md](docs/code-search.md)). Subscribe the
webhook to the **Push** and **Repository** events too, so the index follows
pushes within a minute or two; without them it catches up every 10 minutes.

Subscribe it to **Deployment status** too, and runs show whether their merged
PRs deployed, failed or were rolled back. Other deploy systems report through
`POST /api/v1/deployments`; see [docs/deploys.md](docs/deploys.md).

For development, `GITHUB_TOKEN` (a personal access token) works instead of
the App. It also stays out of sandboxes, but it is long-lived and reaches
every repository you can, so the UI shows a warning while it is in use.

## Repository layout

| Path | What it is |
| --- | --- |
| `apps/web` | Next.js app: workspaces, sessions, plan documents, hand-off, runs, admin |
| `apps/worker` | Picks runs off the queue (pg-boss on Postgres) and executes blueprints |
| `apps/cli` | The `gustwork` command: start sessions, hand off plans, follow runs, answer questions |
| `packages/core` | The blueprint format and engine, plus the ports every adapter implements |
| `packages/db` | Drizzle schema, Postgres client, secret encryption, `pnpm gustwork backup` / `restore` |
| `packages/sandbox` | Docker sandbox provider, and the conformance suite every provider passes |
| `packages/sandbox-k8s` | Kubernetes sandbox provider: Pods, NetworkPolicy, snapshots pushed to a registry |
| `packages/sandbox-firecracker` | Firecracker sandbox provider: microVMs on a KVM host |
| `packages/attach` | Terminal and SSH gateways people reach a sandbox through, and their short-lived credentials |
| `packages/egress` | Egress proxy (the allowlist sandboxes reach the internet through) and the git gateway |
| `packages/harness` | Adapters for Claude Code, Codex CLI and custom agent CLIs |
| `packages/gateway` | Model gateway: per-run virtual keys, budgets, retries and fallbacks, usage metering (Anthropic + OpenAI-compatible) |
| `packages/telemetry` | Structured logs, Prometheus metrics, OpenTelemetry tracing and health checks |
| `packages/forge-github` | GitHub App tokens, PRs, CI status, reviews, webhooks and file reads on GitHub |
| `packages/forge-gitlab` | The same on GitLab: merge requests, pipelines, reviews, webhooks and file reads with an access token |
| `packages/forge-bitbucket` | The same on Bitbucket Cloud and Data Center: pull requests, build statuses, reviews, webhooks and file reads with an access token |
| `packages/forge-azure-devops` | The same on Azure DevOps: pull requests, Azure Pipelines, review threads, service hooks and work items, signed in with Entra or a PAT |
| `packages/forge-conformance` | The checks every forge adapter passes, with an in-memory host to run them against |
| `packages/secrets` | Cloud key management (AWS KMS, Google Cloud KMS, Azure Key Vault) and external secret stores (Vault, AWS Secrets Manager, Google Secret Manager) over their HTTP APIs |
| `packages/notify` | Inbox recording and email (SMTP) and Slack delivery for notifications |
| `packages/cli` | `gustwork blueprint check`, for validating blueprints in CI (the `gustwork` command runs it too) |
| `packages/slack` | Slack request signing, thread parsing and redaction, status messages |
| `apps/cli` | The `gustwork` command: sign in, start sessions, hand off plans, follow runs, answer questions |
| `e2e/` | End-to-end acceptance suite: Playwright scenarios against a fresh install and a fixture repository, run nightly |
| `blueprints/` | Preset workflows: `research`, `plan`, `implement-plan`, `review-pr` |
| `docs/blueprint-examples/` | Example team blueprints to copy into a repo's `.gustwork/blueprints/` |
| `prompts/` | Preset agent prompts and reviewer prompts. Edit them; they are yours. |
| `docker/sandbox` | The image agents work in |
| `docker/helm/gustwork` | Helm chart: web app, workers and the sandbox namespace on Kubernetes |

Read [docs/architecture.md](docs/architecture.md) for how the pieces fit,
[docs/sandbox-providers.md](docs/sandbox-providers.md) to run sandboxes on Kubernetes or in Firecracker microVMs,
[docs/blueprints.md](docs/blueprints.md) to write your own workflows,
[docs/test-selection.md](docs/test-selection.md) to run only the affected tests before each push,
[docs/pull-request-conventions.md](docs/pull-request-conventions.md) to have agent pull requests follow your PR template, title pattern, labels and reviewers,
[docs/commit-identity.md](docs/commit-identity.md) to sign agent commits and add co-author and sign-off lines,
[docs/issue-trackers.md](docs/issue-trackers.md) to start work from GitHub, Linear and Jira issues,
[docs/integrations.md](docs/integrations.md) to start work from Slack and the terminal,
[docs/cloud-providers.md](docs/cloud-providers.md) to use models through Amazon Bedrock, Google Vertex AI or Azure OpenAI,
[docs/config-as-code.md](docs/config-as-code.md) to keep Gustwork's setup in git and apply it with `gustwork config`,
[docs/security.md](docs/security.md) **before running this against real code**,
[docs/threat-model.md](docs/threat-model.md), [docs/security-questionnaire.md](docs/security-questionnaire.md) and [docs/compliance-controls.md](docs/compliance-controls.md) for a vendor security review,
[docs/monitoring/](docs/monitoring/README.md) for health probes, metrics, traces and logs,
[docs/notifications.md](docs/notifications.md) to set up email and Slack,
[docs/readiness.md](docs/readiness.md) for the gates a repo needs before you trust agents in it,
[docs/e2e.md](docs/e2e.md) for the end-to-end acceptance suite and [docs/qa.md](docs/qa.md) for the manual checklist before a release,
[docs/backup-and-restore.md](docs/backup-and-restore.md) for backups and disaster recovery,
[docs/roadmap.md](docs/roadmap.md) for what is not built yet,
[docs/design/](docs/design/README.md) for the design guide, brand and how we research UI changes,
[docs/decisions.md](docs/decisions.md) for product decisions,
and [docs/hosted.md](docs/hosted.md) for the design of the planned hosted version.

## Status

Team-ready (v0.2): organizations, roles, sign-in, approvals, an audit log, a model
gateway with budgets and locked-down sandboxes are in. So is what a company
needs to run it on its own, from one server to several clusters: migrations
on deploy, a Helm chart, SSO with SAML and SCIM, backups, monitoring, the
cloud model providers, four code hosts and an air-gapped install
([Choose your setup](docs/install/README.md)). No release has been tagged yet
and no outside penetration test has been done. Expect rough edges;
[docs/roadmap.md](docs/roadmap.md) lists what is not built or not proven yet.
Every page requires sign-in; see [docs/security.md](docs/security.md) for the gaps that remain.
To report a vulnerability, see [SECURITY.md](SECURITY.md).

## License

[AGPL-3.0](LICENSE). Running a modified version as a service requires sharing
your changes. Commercial licenses for enterprise features (SSO, audit, RBAC)
are planned, so outside contributors sign a contributor license agreement
first: see [CONTRIBUTING.md](CONTRIBUTING.md). Legal documents for hosted
Gustwork are tracked in [docs/legal/](docs/legal/README.md).
