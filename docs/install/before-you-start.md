# Before you start

Most installs that stall are waiting on someone else: a GitHub org owner, a
DNS change, an identity provider admin. Line these up first. Which path needs
what is in [Choose your setup](README.md).

## Everyone

- [ ] **A GitHub organization owner**, for the few minutes it takes to create
      and install Gustwork's GitHub App (Admin → Setup → Connect GitHub). Only an
      org owner can install an App on an organization. Decide which
      repositories it gets: install it on the ones you enable, not on all.
      GitHub Enterprise Server works too. On GitLab, Bitbucket or Azure
      DevOps, you need an administrator there instead
      ([code-hosts.md](../code-hosts.md)).
- [ ] **A DNS name** for Gustwork (`gustwork.example.com`) and someone who can add
      the record. GitHub has to reach `https://<that name>/api/webhooks/github`
      for automatic reviews and work from issues; without that, the rest works.
- [ ] **A model provider account and API key**: Anthropic, OpenAI, or an
      OpenAI-compatible server (vLLM, Ollama, LiteLLM). The key is stored
      encrypted and never enters a sandbox. A spending limit on the provider's
      side is a good second line next to Gustwork's own budgets.
- [ ] **A secret manager** for `GUSTWORK_SECRET_KEY` and the GitHub App's
      private key. Without the secret key, the saved model keys can't be read
      and no backup restores them.
- [ ] **One person who will be the owner.** The owner is the only one who can
      change sign-in, connect GitHub and hand over ownership.
- [ ] **A first repository** with tests that run in CI. The readiness report
      in setup shows what an agent will struggle with ([readiness.md](../readiness.md)).

## Small

- [ ] A Linux VM (Ubuntu 24.04 or another Linux Docker supports), sized from
      [Sizing and cost](sizing-and-cost.md), with ports 80 and 443 open to the
      internet and 2222 if people will open sandboxes over SSH or in an editor.
      Root on it, to run the installer.
- [ ] **SMTP**: a mail server's address, user name and password, and the From
      address, so people get sign-in links and notifications by email. You enter
      them on Admin → Security after install (or as `GUSTWORK_SMTP_URL` and
      `GUSTWORK_EMAIL_FROM`). Any provider that takes SMTP works.
      Without it, the owner hands out links with `gustwork auth link`.
- [ ] Optional: a Google Workspace admin to create an OAuth client for
      "Continue with Google".

## Medium

- [ ] A Kubernetes cluster that enforces NetworkPolicy, with a namespace for
      Gustwork and one for sandboxes only, and someone allowed to install a
      Helm chart, a Role and a NetworkPolicy there.
- [ ] A gVisor RuntimeClass on the nodes that will run sandboxes.
- [ ] Managed Postgres with point-in-time recovery, reachable from the cluster.
- [ ] A container registry the nodes can pull from, with push access for the
      workers if you turn on repo snapshots.
- [ ] An Ingress and TLS certificates for the web app and for the terminal
      gateway.
- [ ] **An identity provider admin** (Okta, Entra ID, Google Workspace,
      Keycloak) to register Gustwork as an OIDC web application and send groups
      in the token ([sign-in.md](../sign-in.md)). Decide which groups become
      which teams and roles before you meet.
- [ ] A Slack workspace admin to install the Slack app, if you want work from
      Slack threads ([integrations.md](../integrations.md)).
- [ ] An admin of Linear or Jira, if you start work from issues there
      ([issue-trackers.md](../issue-trackers.md)).
- [ ] Prometheus (or anything that scrapes it), Grafana and an OpenTelemetry
      collector if you want traces ([monitoring/](../monitoring/README.md)).

## Large

Everything under medium, and:

- [ ] A separate node pool for sandboxes, with Kata Containers, or KVM hosts
      for Firecracker.
- [ ] A security review: the [threat model](../threat-model.md), and in
      [security.md](../security.md) the sandbox network and how GitHub tokens
      and model keys are kept out of sandboxes. Your security team's
      questionnaire is mostly answered in
      [security-questionnaire.md](../security-questionnaire.md), and
      [compliance-controls.md](../compliance-controls.md) maps Gustwork to
      SOC 2 and ISO 27001.
- [ ] Access to Amazon Bedrock, Google Vertex AI or Azure OpenAI for the
      workload identity Gustwork runs as
      ([cloud-providers.md](../cloud-providers.md)), or a self-hosted model
      server.
- [ ] A plan for audit log retention and where exports go
      ([audit-log.md](../audit-log.md)).
- [ ] Who gets which role: which custom roles you need and who leads each
      team ([permissions.md](../permissions.md)).
- [ ] For an air-gapped network: the offline bundle, your certificate
      authority, and mirrors for the package registries your repositories
      install from ([air-gapped.md](../air-gapped.md)).
