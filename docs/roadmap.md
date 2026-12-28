# Roadmap

## v0.1 (this scaffold)

- [x] Workspaces, sessions, research and plan blueprints
- [x] Versioned plan documents with inline comments and "revise with comments"
- [x] Hand off a plan version to an agent: sandbox → PR → CI loop (≤2 rounds) → reviewers
- [x] Model registry (Anthropic + OpenAI-compatible, self-hosted), encrypted keys
- [x] Preset reviewers: correctness, tests, security, API design
- [x] Reviews as line comments with severity and suggestions, deduplicated across reviewers and re-runs; per-repo reviewer choice and request-changes setting
- [x] Docker sandbox, Claude Code + Codex + custom harnesses, GitHub forge
- [x] Run inbox with live event timeline

## v0.1.1 (Orbit parity)

- [x] Live agent narration and tool calls in the chat
- [x] Plan cards with line diffs, Artifacts menu, version dropdown, copy, download, share
- [x] Annotate, Select, Comment and Strike modes, Annotations panel, persistent highlights
- [x] Collapsible plan sections, focus and close for the plan pane
- [x] Compare plan versions: word-level rendered diff, moved sections, side by side when expanded
- [x] Environments (sandbox images) chosen per hand-off
- [x] Workspace context shared across sessions

## v0.2: safe enough for a real team

- [x] Organizations, teams and members: invites, removal, team-owned workspaces
- [x] Roles and permissions: built-in and custom roles, teams with leads, enforced in every action
- [x] Sign-in: OIDC single sign-on, email links, first-run setup with a one-time code, sessions with sign-out everywhere
- [x] SAML, verified domains with enforced SSO, SCIM provisioning and deprovisioning ([sign-in.md](sign-in.md))
- [x] API tokens for the `gustwork` CLI and `/api/v1` (`gustwork login`, [integrations.md](integrations.md))
- [x] Comment threads with authors, replies, mentions and resolve; plan approvals required before hand-off
- [x] Append-only audit log with filters and CSV export ([audit-log.md](audit-log.md))
- [x] Defences against prompt injection in agent prompts and pushes
- [x] Security assurance for vendor reviews: `SECURITY.md`, a threat model, questionnaire answers, a SOC 2 and ISO 27001 controls mapping, dependency and image scanning ([threat-model.md](threat-model.md), [security-questionnaire.md](security-questionnaire.md))
- [ ] An outside penetration test, with its summary published ([penetration-tests.md](penetration-tests.md))
- [x] Fast local checks and autofix before every push
- [x] Reliable long runs: cancel, heartbeats, resume after a worker restart
- [x] Multiplayer sessions: presence, live updates over server-sent events, authors on messages, one agent turn at a time with a visible queue
- [x] GitHub App: short-lived, repo-scoped tokens minted per run; a git gateway keeps them out of the sandbox
- [x] GitHub App webhooks: review every new pull request automatically, and only the new commits on each push
- [x] Quieter reviews: a severity threshold and a cap on line comments per workspace, and a re-review that marks its earlier findings fixed and resolves their threads ([blueprints.md](blueprints.md#reviews))
- [x] Model gateway: per-run virtual keys, run budgets, fallbacks and an audit log of every call
- [x] Usage and cost view, per-team access and budgets (built on `model_calls`)
- [x] Insights: adoption and outcomes for engineering leaders (merge rate, review times, rework, active people), CSV and API export, monthly digest ([insights.md](insights.md))
- [x] Start work from GitHub issues: `gustwork` label and `/gustwork` comments, results posted back
- [x] Flaky-test fixer blueprint that cannot delete, skip or weaken tests
- [x] Follow agent PRs past merge: deploy status from GitHub deployments or `/api/v1/deployments`, "Investigate with an agent" on failure (docs/deploys.md)
- [x] Linear and Jira as issue trackers: the same labels and `/gustwork` comments, PRs linked on the issue, statuses moved per team or project
- [x] Egress-restricted sandbox network out of the box
- [x] Configuration as code: `gustwork config export`, `plan` and `apply`, and an admin API for the same objects ([config-as-code.md](config-as-code.md))
- [x] Team blueprints kept in the repo (`.gustwork/blueprints/`), checked with `gustwork blueprint check`
- [x] MCP tool registry wired into agent runs, with per-blueprint tool subsets
- [x] Notifications: inbox, email and Slack delivery with per-event settings, work hours and batching
- [x] Repo rules files (`AGENTS.md`, `CLAUDE.md`, `.cursor/rules`), scoped per directory and listed on the run page
- [x] Research and plan agents read and cite internal docs: GitHub docs folders per workspace, full-text indexed
- [x] More docs sources: Notion, Confluence Cloud and Google Drive through OAuth, synced incrementally (docs/integrations.md)

## v0.3: scale

- [x] Stacked PRs: one PR per plan step, executed in order, with stack progress on the run and session pages
- [x] "My work" home page and a review inbox for agent pull requests
- [x] Start and follow work from Slack and the terminal (`gustwork` CLI)
- [x] Warm sandbox pools and repo snapshots for ~10 s starts
- [x] Kubernetes and Firecracker sandbox providers, with a shared conformance suite ([sandbox-providers.md](sandbox-providers.md))
- [x] Firecracker jailer: each microVM's VMM in a chroot, as its own user ([deploy-firecracker.md](deploy-firecracker.md))
- [ ] Firecracker memory snapshots; per-environment sandbox resources; E2B / Modal / Daytona adapters
- [x] Agent can pause and ask a question; answering continues the same branch
- [x] Attach to an agent's sandbox: browser terminal, SSH and editor access, take over and hand back (#26)
- [x] Reviewer evals: replay past incident PRs, score reviewers before you trust them ([evals.md](evals.md))
- [x] GitLab as a code host (gitlab.com and self-managed), with a conformance suite every forge passes ([code-hosts.md](code-hosts.md), #101)
- [x] Bitbucket Cloud and Data Center as a code host ([code-hosts.md](code-hosts.md), HALL-71)
- [x] Azure DevOps as a code host (Services and Server), signed in with Entra or a PAT ([code-hosts.md](code-hosts.md), HALL-72)
- [ ] Gitea forge
- [x] Installs without internet access: an offline bundle per release, `gustwork images push` to your own registry, package mirror config per environment, and a CI run on a network with no route out ([air-gapped.md](air-gapped.md))
- [x] Repo readiness report: local checks, types and lint, CI speed and flakiness, coverage, rules, agent outcomes ([readiness.md](readiness.md))
- [x] One-command install on a single server with HTTPS, `gustwork doctor` and `gustwork upgrade` ([install.md](install.md), #89)

## Company-ready: adopting Gustwork without us

What a company needs to install, upgrade, sign in to, review and trust
Gustwork on its own (#107). [Choose your setup](install/README.md) turns this
into a path per company size.

Everyone:

- [x] Versioned database migrations that run on deploy, written so the previous release keeps working ([upgrading.md](upgrading.md))
- [x] Signed, versioned container images, a Helm chart and release notes, built by the release workflow ([releases.md](releases.md))
- [x] Guided setup in the app, from the owner's first sign-in to a first draft PR
- [x] End-to-end acceptance suite on a fixture repository, as a gate on releases ([e2e.md](e2e.md))
- [x] "Choose your setup" guide: what to prepare, sizing and cost, day 2 ([install/](install/README.md))

Small companies:

- [x] One-command install on a single server with HTTPS, `gustwork doctor` and `gustwork upgrade` ([install.md](install.md))
- [x] Hosted Gustwork decided and designed; building it is the section below

Medium companies:

- [x] Helm chart with ingress, a migration hook, health checks, autoscaling and worker drain ([deploy-kubernetes.md](deploy-kubernetes.md))
- [x] Health endpoints, Prometheus metrics, OpenTelemetry traces, structured logs, a Grafana dashboard and alert rules ([monitoring/](monitoring/README.md))
- [x] Backups, restore and disaster recovery ([backup-and-restore.md](backup-and-restore.md))
- [x] Teams and roles from identity provider groups ([sign-in.md](sign-in.md))
- [x] Amazon Bedrock, Google Vertex AI and Azure OpenAI, called natively with workload identity ([cloud-providers.md](cloud-providers.md))

Large companies:

- [x] Secret key rotation, cloud KMS and external secret stores ([security.md](security.md#rotating-keys))
- [x] Audit streaming to a SIEM, and retention for transcripts and model calls ([audit-log.md](audit-log.md), [data.md](data.md))
- [x] Load test at 500 runs at once, run limits per team, PgBouncer and sizing ([scaling.md](scaling.md))
- [x] Business units with their own admins, cost centres and organization policies ([business-units.md](business-units.md))

SAML and SCIM, configuration as code, Insights, the other code hosts,
air-gapped installs and the security assurance package are listed under v0.2
and v0.3 above.

Built, but not yet proven where a company would look for proof:

- [ ] A first release. Nothing has been tagged, so the images, the chart and the installer in the README are not published yet ([releases.md](releases.md#cutting-a-release-maintainers))
- [ ] The acceptance suite running nightly. It is skipped until its fixture repository and model key are configured, and a release is only gated on it once it is ([e2e.md](e2e.md))
- [ ] An outside penetration test (listed under v0.2)
- [ ] The acceptance suite on a real GitHub Enterprise Server and a real self-hosted model without internet access ([air-gapped.md](air-gapped.md#not-covered-yet))
- [ ] Code search measured at 10 million files, and more than one region ([scaling.md](scaling.md#not-measured-yet))
- [x] A budget per business unit (gustwork#224)
- [ ] Business units in configuration as code ([business-units.md](business-units.md#not-there-yet))

## Hosted Gustwork

Decided in [decisions.md](decisions.md) (decision 6), designed in [hosted.md](hosted.md). Invite-only beta once the launch gates there are met.

- [ ] Tenant scoping: `organization_id` on every tenant table, a scoped database handle, row-level security and the tests that keep them true
- [ ] Sign-up that creates an organization; one public GitHub App with installations mapped to organizations
- [ ] Sandboxes on hosted: microVMs only, warm pools and snapshots per organization; no server-side request to a private address, environment images only from allowed registries
- [ ] Per-organization limits, fair queueing and usage metering for billing
- [ ] An encryption key per organization (envelope encryption)
- [ ] Operator console, audited support access, organization export and deletion
- [ ] Contributor license agreement, terms, privacy policy and data processing agreement (the CLA check and terms acceptance at sign-up are built; the documents are drafts or not written: [legal/README.md](legal/README.md))
- [ ] After the beta: Slack, Linear and Jira connected per organization

## Enterprise (commercial)

SSO/SAML, SCIM, RBAC, audit log export.

Serving several organizations is not on this list: it is part of hosted
Gustwork above, under the AGPL. Where hosted data lives is settled there too
(decision 6): one EU region at first, and self-hosting for anything else.
