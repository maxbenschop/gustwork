# Choose your setup

Gustwork runs the same code at every size. What changes with the size of your
company is where it runs, how agents are isolated, how people sign in and how
much you watch it. Pick the row closest to you, read
[Before you start](before-you-start.md), then follow that path.

| | Small | Medium | Large |
| --- | --- | --- | --- |
| Engineers | Under about 30 | About 30 to 300 | 300 and more |
| Runs on | One Linux VM, with the [installer](../install.md) | Kubernetes, with the [Helm chart](../deploy-kubernetes.md) | Kubernetes with the Helm chart, sandboxes on their own node pool |
| Database | Postgres in Docker on the same VM | Managed Postgres with point-in-time recovery | Managed Postgres with a standby or cross-region replica |
| Sandboxes | Docker containers | Kubernetes Pods with gVisor | Kubernetes Pods with Kata Containers, or Firecracker microVMs |
| Sign-in | Email links, or Google Workspace through OIDC | OIDC (Okta, Entra ID, Google Workspace) with teams and roles from groups | SAML or OIDC with group mapping, SCIM provisioning, Require SSO on verified domains |
| Models | A direct API key (Anthropic, OpenAI) | Direct keys with fallbacks and budgets per team | Amazon Bedrock, Google Vertex AI or Azure OpenAI, or self-hosted models |
| Integrations | GitHub | GitHub, Slack, Linear or Jira | The same, on GitHub Enterprise Server, GitLab, Bitbucket or Azure DevOps if you run one |
| Watching it | `gustwork doctor`, Admin → System | Prometheus, Grafana, traces, alerts | The same, plus the audit log streamed to your SIEM |
| Setting up takes | Under an hour | A day or two | A few weeks, mostly security review |
| Guides | [install.md](../install.md) | [deploy-kubernetes.md](../deploy-kubernetes.md) | [deploy-kubernetes.md](../deploy-kubernetes.md), [deploy-firecracker.md](../deploy-firecracker.md) |

Moving up later is a database move, not a reinstall: back up, restore into the
new database, point the new install at it with the same `GUSTWORK_SECRET_KEY`
([backup-and-restore.md](../backup-and-restore.md)).

Also read:

- [Before you start](before-you-start.md): the accounts and permissions to
  have ready.
- [Sizing and cost](sizing-and-cost.md): hardware per run at the same time,
  storage, and what a run costs in model calls.
- [Day 2](day-2.md): upgrades, backups, monitoring, rotating secrets and
  offboarding people.

## Small: one server

For a team that wants agents working this week and has one person who looks
after it on the side.

1. Get a Linux VM sized from [Sizing and cost](sizing-and-cost.md) (4 to 8 vCPU
   for most small teams) and a DNS name pointing at it.
2. Run the installer ([install.md](../install.md)). It sets up Docker, HTTPS
   with Caddy, Postgres and Gustwork, and prints a sign-in link for the owner.
3. In **Admin → Setup**: connect GitHub (Gustwork creates the GitHub App and its
   webhook), add a model with an API key, and invite people.
4. Sign-in: in **Admin → Security → Email**, enter your mail server and send a
   test email, so people get sign-in links and invitations by email (or set
   `GUSTWORK_SMTP_URL` and `GUSTWORK_EMAIL_FROM` in `/opt/gustwork/.env` and run
   `gustwork install` again). If you use Google Workspace, add it as an OIDC provider too
   (issuer `https://accounts.google.com`, [sign-in.md](../sign-in.md)).
5. Copy `/opt/gustwork/.env` into your password manager and set up a nightly
   backup ([Day 2](day-2.md#backups)).

Know the limits of this path: Docker sandboxes share the server's kernel and
can reach each other, and the worker holds the Docker socket, so a worker
compromise is a server compromise ([security.md](../security.md#known-gaps-fix-before-production)).
Run it on a VM that holds nothing else and has no access to production. One
server runs up to about 7 agent runs at once; more than that is the medium
path.

## Medium: Kubernetes

For a company with a platform team, single sign-on and more than one team
handing work to agents.

1. A cluster whose network plugin enforces NetworkPolicy (Calico, Cilium, or a
   managed offering with it turned on), and a gVisor RuntimeClass on the nodes
   that run sandboxes. GKE Sandbox gives you one; elsewhere install `runsc`.
2. Managed Postgres (RDS, Cloud SQL, Azure Database) with point-in-time
   recovery of at least 7 days.
3. Install the chart ([deploy-kubernetes.md](../deploy-kubernetes.md)) with
   `sandbox.runtimeClass=gvisor`, an Ingress with TLS in front of the web
   Service, and TLS in front of the worker's terminal port
   (`GUSTWORK_ATTACH_URL`). Turn on repo snapshots with a registry for fast starts.
4. Sign-in: add your identity provider under Admin → Security and map its
   groups to teams and roles ([sign-in.md](../sign-in.md#groups-teams-and-roles-from-your-identity-provider)).
   Email sign-in is on whenever SMTP is set, and an email sign-in keeps the
   teams and roles the last SSO sign-in gave. If groups must always be
   current, run without SMTP and send notifications to Slack instead.
5. Per team: workspaces, the models and environments it may use, and a
   monthly budget ([access-and-budgets.md](../access-and-budgets.md)). Add
   fallback models under Admin → Models → Routing.
6. Integrations: Slack ([integrations.md](../integrations.md)), Linear or Jira
   ([issue-trackers.md](../issue-trackers.md)), email and Slack notifications
   ([notifications.md](../notifications.md)).
7. Observability: scrape the metrics, import the Grafana dashboard and the
   alert rules, send traces to your OpenTelemetry collector
   ([monitoring/](../monitoring/README.md)).

8. Reporting and change control: Insights shows merge rate, review time and
   cost per team for the people who pay for it ([insights.md](../insights.md)).
   Keep models, environments, roles and budgets in git and apply them with
   `gustwork config plan` and `apply` ([config-as-code.md](../config-as-code.md)).

With more than one worker replica, each needs its own address for terminals
and SSH (a StatefulSet); until you need that, one worker with a higher
`worker.concurrency` is simpler ([deploy-kubernetes.md](../deploy-kubernetes.md#install-with-the-chart)).

## Large: several node pools, VM isolation

For an organization with a security team that reviews where agent code runs,
and admins in more than one department.

Everything in the medium path, and:

- **Node pools.** Web and workers on one pool, sandboxes on another with a
  taint, set through `sandbox.podSpec` (`nodeSelector`, `tolerations`). A
  kernel exploit in a sandbox then never lands next to the workers, which hold
  the credentials. Cap what agents can use with `sandbox.resourceQuota`.
- **VM isolation.** A Kata Containers RuntimeClass (`sandbox.runtimeClass=kata`)
  gives every sandbox its own kernel inside the cluster. Without a cluster,
  the Firecracker provider does the same on KVM hosts. It passes its
  conformance suite on real microVMs every night, on one kind of host: run
  the suite on yours first ([deploy-firecracker.md](../deploy-firecracker.md)).
- **High availability.** Managed Postgres with a standby or a cross-region
  replica and nightly dumps in another region
  ([backup-and-restore.md](../backup-and-restore.md#recovery-objectives)). Two
  or more web replicas behind the Ingress. Workers are safe to restart: runs
  resume after a worker restart. [scaling.md](../scaling.md) has the load test
  (500 runs at once, with a worker and a web replica killed halfway), sizing
  per number of runs, PgBouncer, and run limits per team so one team can't
  fill the queue.
- **Models.** Amazon Bedrock, Google Vertex AI and Azure OpenAI are built in,
  with credentials from the workload identity of the Pods
  ([cloud-providers.md](../cloud-providers.md)). For self-hosted models, use the
  OpenAI-compatible preset with your own vLLM. The model gateway still gives
  each run its own budget-capped key.
- **Delegated administration.** Custom roles (for example a "Platform admin"
  with Manage models and Manage environments but not Manage members), team
  leads who approve join requests and cancel their team's runs, and teams that
  follow identity provider groups ([permissions.md](../permissions.md)).
  Sign-in settings and the GitHub App stay with the owner. Departments that
  run themselves become business units: each with its own admins, models,
  environments and budgets, a cost centre for chargeback, and organization
  policies they can't loosen ([business-units.md](../business-units.md)).
- **Audit.** The audit log is append-only and kept for 365 days or longer
  (`GUSTWORK_AUDIT_RETENTION_DAYS`). Admin → Audit log → Streaming sends
  every new event to your SIEM (an HTTPS webhook, Splunk and others), and
  **Export** gives JSON Lines for one-off reviews
  ([audit-log.md](../audit-log.md#streaming)).
- **Keys.** Rotate `GUSTWORK_SECRET_KEY` without downtime, wrap it with AWS
  KMS, Google Cloud KMS or Azure Key Vault, and read secrets from Vault or
  your cloud's secret manager instead of `.env`
  ([security.md](../security.md#rotating-keys)).
- **Security review.** The [threat model](../threat-model.md), answers to the
  usual [questionnaire](../security-questionnaire.md) and a
  [SOC 2 and ISO 27001 mapping](../compliance-controls.md) are written for your
  security team. No outside penetration test has been done yet
  ([penetration-tests.md](../penetration-tests.md)).
- **SAML and SCIM.** Sign in with SAML or OIDC, require SSO for your verified
  domains, and let SCIM create, update and deactivate people and push groups
  ([sign-in.md](../sign-in.md#scim-provisioning)). Deactivating someone in the
  identity provider then ends their access in Gustwork at once
  ([Day 2](day-2.md#offboarding-people)).
- **Air-gapped.** The installer and the Helm chart run from an offline
  bundle with your own certificate authority, next to GitHub Enterprise
  Server, a self-hosted model and package mirrors for sandboxes. What hasn't
  been tried without internet access is listed in
  [air-gapped.md](../air-gapped.md#not-covered-yet).
