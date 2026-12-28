# Security questionnaire answers

Answers to the questions a vendor security review asks, in the order of a
CAIQ or SIG Lite questionnaire. Copy them into your own form; each answer
links to the page that backs it.

Read this first:

- **These answers are for self-hosted Gustwork**, the software you run in
  your own infrastructure. The Gustwork project never receives your code,
  prompts, keys or usage data: there is no telemetry and no licence check
  ([air-gapped.md](air-gapped.md#what-gustwork-connects-to)). Most "where is
  our data" questions therefore have the answer "where you put it".
- **"You"** marks what your own team is responsible for. Gustwork gives you
  the control; running it is yours.
- **"No"** and **"Not yet"** are written as such. The project has no SOC 2
  report, no ISO 27001 certificate and no outside penetration test yet.
- Hosted Gustwork is planned, not available. Its design is in
  [hosted.md](hosted.md) and its legal documents are tracked in
  [legal/README.md](legal/README.md).

Answers describe version 0.1. For controls mapped to SOC 2 and ISO 27001, see
[compliance-controls.md](compliance-controls.md).

## Vendor and assurance

CAIQ: A&A, GRC. SIG: A, B.

| Question | Answer |
| --- | --- |
| What is the product and how is it delivered? | Open-source software (AGPL-3.0) for planning work and handing it to coding agents that run in sandboxes. Delivered as signed container images, a Helm chart and a one-server installer. You run it. |
| Do you hold a SOC 2 report or an ISO 27001 certificate? | No. |
| Has an independent party tested the product? | Not yet. Scope and status: [penetration-tests.md](penetration-tests.md). |
| Do you publish a threat model? | Yes: [threat-model.md](threat-model.md). |
| How are vulnerabilities reported and handled? | Privately, through GitHub security advisories, with response targets and coordinated disclosure: [SECURITY.md](../SECURITY.md). |
| Is there a bug bounty? | No. |
| Which versions get security fixes? | The two latest minor versions ([releases.md](releases.md#support-window)). |
| Does the vendor have access to our install or data? | No. Nothing is sent to the project, and there is no remote access. |
| Which subprocessors are involved? | None for self-hosted. The other companies your install talks to are the ones you connect: your code host, model provider, identity provider and any integrations ([data.md](data.md#what-leaves-your-install)). |
| Can we review the source? | Yes, all of it, in this repository. |

## Architecture and hosting

CAIQ: DCS, IVS. SIG: G, N, U.

| Question | Answer |
| --- | --- |
| Where does it run? | In your infrastructure: one server with Docker compose, or Kubernetes with the Helm chart ([install/README.md](install/README.md)). You choose the region and the provider. |
| What are the components? | A web app, one or more workers, Postgres, and one sandbox per agent run ([architecture.md](architecture.md), [threat-model.md](threat-model.md#the-system)). |
| Does it need inbound access from the internet? | Only for the services you connect that deliver from outside, and then only to their paths: a cloud code host and Linear or Jira to `/api/webhooks/`, Slack to `/api/slack/`. A code host on your own network needs none. Each delivery is checked against a secret before it is read ([threat-model.md](threat-model.md#the-edge-outsider-across-b1), T20). People reach the web app and the worker's terminal gateway over your own network or VPN. |
| What outbound connections does it make? | Only to what you configure: Postgres, your code host, your model provider, your identity provider and integrations you add ([air-gapped.md](air-gapped.md#what-gustwork-connects-to)). |
| Can it run without internet access? | Yes, with a self-hosted model and code host and your own mirrors. CI runs a full run on a network with no route out on every change ([air-gapped.md](air-gapped.md)). |
| How is agent code execution isolated? | Each run gets a fresh sandbox, destroyed afterwards: a container (Docker), a Pod, optionally under gVisor or Kata (Kubernetes), or a microVM (Firecracker). It has no outbound network except through the worker's proxy ([sandbox-providers.md](sandbox-providers.md), [security.md](security.md#sandbox-network)). |
| Is the environment multi-tenant? | No. A self-hosted install serves one organization. Inside it, workspaces belong to teams and optionally business units ([permissions.md](permissions.md)). |
| How are containers hardened? | With the Helm chart the web app, workers and migration job run as a non-root user with a read-only root filesystem, no capabilities and the default seccomp profile; network policies limit who may connect ([deploy-kubernetes.md](deploy-kubernetes.md#network-policies)). Sandboxes run with privilege escalation off and no ServiceAccount token. |
| Known architectural weaknesses? | Yes, published: the Docker provider mounts the Docker socket into the worker and shares a kernel and a network between sandboxes. Use Kubernetes or Firecracker in production ([security.md](security.md#known-gaps-fix-before-production)). |

## Identity and access

CAIQ: IAM. SIG: H.

| Question | Answer |
| --- | --- |
| How do people authenticate? | Single sign-on with OIDC or SAML, or a one-time link sent to their work email. Gustwork stores no passwords ([sign-in.md](sign-in.md)). |
| Is multi-factor authentication supported? | Through your identity provider. Gustwork has no second factor of its own; require SSO for your domains so every sign-in goes through the IdP ([sign-in.md](sign-in.md#verified-domains-and-require-sso)). |
| Can SSO be enforced? | Yes, per verified email domain ("Require SSO"). |
| Is provisioning and deprovisioning automated? | Yes, with SCIM 2.0 (Okta, Entra ID, Google Workspace, OneLogin, JumpCloud), and teams and roles can follow IdP groups ([sign-in.md](sign-in.md#scim-provisioning)). |
| What happens when someone leaves? | At once: their sessions end, their CLI and API tokens and sandbox access are revoked, open shells are closed and their queued messages are taken back. One audit event lists what was removed ([sign-in.md](sign-in.md#deprovisioning)). |
| Is access role-based? | Yes. Four built-in roles and custom roles, one role per person, checked on the server in every action ([permissions.md](permissions.md)). |
| Is least privilege supported? | Yes: custom roles, team-owned workspaces, per-team access to models, environments and tools, and business units with their own admins ([access-and-budgets.md](access-and-budgets.md), [business-units.md](business-units.md)). |
| How are sessions managed? | A random token in an `HttpOnly`, `SameSite=Lax` cookie; only its SHA-256 is stored. Idle and absolute timeouts are set by the Owner (defaults 14 and 30 days). People can sign out their other sessions; admins can sign someone out everywhere ([sign-in.md](sign-in.md#sessions)). |
| Is there an emergency access procedure? | Yes. `gustwork auth link <email>` on the server prints a one-time sign-in link; each use is audited ([sign-in.md](sign-in.md#break-glass)). |
| Are there shared or default accounts? | No. A fresh install is claimed with a one-time setup code printed only in the server log ([sign-in.md](sign-in.md#first-run)). |
| How are API and CLI credentials handled? | The CLI signs in with a device code approved in the browser; its token is stored hashed on the server and can be revoked under Settings ([integrations.md](integrations.md)). |
| Can we review who has access? | Yes: export the People list as CSV, and each person's page lists every permission with the reason ([permissions.md](permissions.md#members-invitations-and-removal)). |
| How is privileged access to agent sandboxes controlled? | A separate permission ("Take over runs"), short-lived credentials issued per session, one person at a time, every session recorded ([security.md](security.md#attaching-to-a-sandbox)). |

## Data protection

CAIQ: DSP, CEK. SIG: D, P.

| Question | Answer |
| --- | --- |
| What data does it store? | People's names and emails, sessions, plans, conversations, run output, model call metadata, an optional code search index and docs index, the audit log, and encrypted secrets. Full inventory: [data.md](data.md#inventory). |
| Does it store our source code? | Not as a copy of the repository. Clones exist only inside sandboxes for the length of a run. The code search index, if you use it, holds files and symbols; run output and plans can quote code. |
| Where is data stored? | In your Postgres database. |
| Is data encrypted at rest? | Secrets are encrypted by Gustwork (AES-256-GCM, a data key per organization wrapped by a master key). Everything else relies on your database's and disks' encryption, which is yours to turn on ([security.md](security.md#secrets-at-rest)). |
| Is data encrypted in transit? | Outbound calls to code hosts, model providers and identity providers use TLS. Inbound TLS is terminated by your reverse proxy or Ingress; the one-server installer sets up HTTPS with automatic certificates. Use `sslmode=require` for a managed database. Traffic between a sandbox and the worker's proxy stays on an internal network. |
| Can we manage the encryption keys? | Yes. The master key can live in Vault or OpenBao transit, AWS KMS, Google Cloud KMS or Azure Key Vault, and then never leaves it ([security.md](security.md#secrets-at-rest)). |
| Can keys be rotated? | Yes, data keys and the master key, without downtime ([security.md](security.md#rotating-keys)). |
| Can secrets stay in our own secret store? | Yes: model keys, tool server headers, SSO client secrets and webhooks can be references to Vault, AWS Secrets Manager or Google Secret Manager ([security.md](security.md#secrets-in-an-external-store)). |
| What data leaves our environment? | What agents send to the model provider you chose (prompts, plans, code, tool output), what Gustwork writes to your code host, and what goes to integrations you connect. Nothing goes to the Gustwork project ([data.md](data.md#what-leaves-your-install)). |
| Is our data used to train models? | Gustwork trains nothing. What your model provider does is set by your contract with it. |
| What are the retention periods? | Set per kind of data by the Owner; a nightly purge enforces them. The audit log is kept at least 365 days ([data.md](data.md)). |
| Can data be deleted on request? | Yes. A person's data can be exported and erased; sessions can be deleted ([data.md](data.md#personal-data-requests)). |
| Is sensitive data masked? | Yes. Keys, tokens and private keys are redacted from what is stored and from logs; card numbers and your own patterns can be added ([data.md](data.md#redaction)). |
| Is there data loss prevention on what agents produce? | Every commit is scanned for secrets before it is pushed, and output posted to pull requests is redacted. The scan knows formats and the run's own credentials; it is not a general DLP ([security.md](security.md#prompt-injection-model)). |

## AI and agents

No CAIQ domain yet covers this; reviewers ask anyway.

| Question | Answer |
| --- | --- |
| Which models are used? | The ones you configure: Anthropic, OpenAI-compatible providers, Amazon Bedrock, Google Vertex AI, Azure OpenAI or a self-hosted server ([cloud-providers.md](cloud-providers.md)). |
| Who holds the model API keys? | You. They are stored encrypted, decrypted only in the worker, and never enter a sandbox; agents get a per-run virtual key ([security.md](security.md#model-access)). |
| How is prompt injection handled? | It is assumed to succeed sometimes. Untrusted content is fenced and labelled, and the controls that count sit outside the model: no outbound network beyond an allowlist, no code host credentials in the sandbox, pushes limited to the run's branch, a secret scan before every push, and human review of every pull request ([security.md](security.md#prompt-injection-model), [threat-model.md](threat-model.md#prompt-injection-content-author-across-b3-and-b4)). |
| Can an agent merge or deploy? | No. Agents open pull requests; a person merges. |
| Can an agent reach production systems? | Only what you put on its environment's allowed hosts and the tools its blueprint lists. Run sandboxes in a network segment that can't reach production. |
| Can agents use tools (MCP)? | Yes, through a gateway in the worker with a per-step policy: allow, require a person's approval, or block. Destructive tools are blocked by default ([blueprints.md](blueprints.md#tools)). |
| Is there a human in the loop? | Plans are reviewed and approved before hand-off (configurable per workspace), every pull request needs human approval, and a person can pause an agent and take over its sandbox ([permissions.md](permissions.md#plan-approvals)). |
| Is AI spend limited? | Yes: per-run token and cost budgets, and blocking budgets per team, organization and provider ([access-and-budgets.md](access-and-budgets.md#budgets)). |
| Is model usage logged? | Every model call is recorded with who, which run, model, tokens, cost and status. Request and response bodies are stored only if you turn that on ([security.md](security.md#model-access), [data.md](data.md#inventory)). |
| Is the injection defence tested? | A red-team suite runs in CI on every change, with a list of payloads that grows ([security.md](security.md#prompt-injection-model)). |

## Logging and monitoring

CAIQ: LOG. SIG: J.

| Question | Answer |
| --- | --- |
| Is there an audit log of administrative and security events? | Yes: sign-ins, role and permission changes, keys and settings, hand-offs, sandbox access, exports and refused attempts, with actor, target, before and after values, source, client IP and time ([audit-log.md](audit-log.md)). |
| Is it tamper-resistant? | Append-only, enforced by database triggers, and written in the same transaction as the change. There is no hash chain: a database superuser could alter it, so stream it to storage you control if you need tamper evidence ([audit-log.md](audit-log.md#guarantees)). |
| Can it go to our SIEM? | Yes: signed HTTPS webhook, Splunk HEC, Datadog, syslog over TLS, S3 or Google Cloud Storage; also CSV and JSON Lines export ([audit-log.md](audit-log.md#streaming)). |
| How long is it kept? | At least 365 days; longer if you set it. |
| Are application logs available? | Structured JSON logs, Prometheus metrics and OpenTelemetry traces ([monitoring/README.md](monitoring/README.md)). |
| Do logs contain secrets or customer content? | No. Credentials and known token formats are removed, and prompts, diffs and command output are left out unless you turn content logging on. A test asserts this ([monitoring/README.md](monitoring/README.md#logs)). |
| Are there health checks and alerts? | Health probes, a metrics endpoint, and example dashboards and alert rules. Alerting itself is yours to run ([monitoring/README.md](monitoring/README.md)). |

## Vulnerability and patch management

CAIQ: TVM, AIS, CCC. SIG: I.

| Question | Answer |
| --- | --- |
| How do you track vulnerable dependencies? | Dependabot proposes updates monthly for npm packages, GitHub Actions and base images. A weekly workflow audits dependencies and scans every image ([security.md](security.md#supply-chain-and-scanning)). |
| Are container images scanned? | Yes, with Trivy, weekly and on changes to what the images hold. A release stops if any image has a critical vulnerability with a fix available. The worker image holds production dependencies only ([releases.md](releases.md#verifying-a-release)). |
| Are releases signed? | Yes. Images, the Helm chart and the offline bundle are signed with cosign (keyless, by the release workflow) ([releases.md](releases.md#verifying-a-release)). |
| Is there an SBOM? | Yes. Each image carries an SPDX SBOM and SLSA provenance as attestations. |
| How are security fixes delivered? | As patch releases for the two latest minor versions, announced in a GitHub security advisory ([SECURITY.md](../SECURITY.md)). |
| How do we apply updates? | `gustwork upgrade`, `docker compose pull` or `helm upgrade`. Database migrations run before the new version starts and are written so the previous version keeps working during a rolling upgrade or a rollback ([upgrading.md](upgrading.md)). You decide when to upgrade. |
| What is the secure development process? | Changes go through pull requests. CI runs type checks, the test suite, the permission and audit invariants, the prompt-injection and secret-scan suite, the sandbox conformance suite on Docker, a backup-and-restore check and an offline install check before a change reaches `main` (type checks and the test suite run on every pull request); the conformance suite runs on Kubernetes and Firecracker microVMs every week ([`ci.yml`](../.github/workflows/ci.yml), [`nightly.yml`](../.github/workflows/nightly.yml)). |
| Is the code scanned for secrets? | Agent pushes are scanned by Gustwork itself. For this repository, GitHub secret scanning with push protection is a repository setting. |
| Is static analysis used? | TypeScript in strict mode and custom source checks (for example, a test that fails when server code calls `fetch` outside a reviewed list). No third-party SAST tool runs in CI yet. |
| Are production and test separated? | Yours to arrange. Nothing in Gustwork needs production data to test: the seed script makes a demo install. |

## Resilience

CAIQ: BCR. SIG: K.

| Question | Answer |
| --- | --- |
| What must be backed up? | The Postgres database, and the master key separately ([backup-and-restore.md](backup-and-restore.md#what-is-state)). |
| Are backup and restore supported and tested? | Yes. `gustwork backup` and `gustwork restore`; CI restores a backup into an empty install on every change. |
| What RPO and RTO can we reach? | From 24 hours and about 1 hour on one server with nightly dumps, to under 5 minutes and under 30 minutes with managed Postgres and a standby ([backup-and-restore.md](backup-and-restore.md#recovery-objectives)). |
| Is it highly available? | The web app is stateless and workers scale out; runs resume after a worker restart. Database availability is your database platform's ([deploy-kubernetes.md](deploy-kubernetes.md#scaling-and-upgrades)). |
| What happens to agents if Gustwork is down? | Runs stop and resume or fail cleanly. Nothing agents produced is merged without a person, so an outage delays work and does not put code at risk. |

## Incident response

CAIQ: SEF. SIG: J.

| Question | Answer |
| --- | --- |
| How will we hear about a vulnerability in Gustwork? | A GitHub security advisory on the repository, with the fixed release. Watch the repository's security advisories and releases. |
| Will the vendor notify us of a breach of our data? | The project holds none of your data, so a breach of your install is yours to detect and handle. The audit log, its streams and the run records are your evidence. |
| What can we do during an incident? | Cancel runs, sign a person out everywhere, remove them (which revokes everything at once), rotate keys without downtime, disconnect the code host App, and turn a model provider off ([install/day-2.md](install/day-2.md)). |
| Can a run be investigated afterwards? | Yes: its timeline, every model call, every blocked network request, every tool call and every sandbox session are recorded for the retention period you set. |

## Privacy and legal

CAIQ: DSP, HRS, STA. SIG: P.

| Question | Answer |
| --- | --- |
| What personal data is processed? | Names, work emails, IdP group names, session IP addresses (only behind a trusted proxy), and whatever people write in conversations ([data.md](data.md#inventory)). |
| Who is the controller? | You. The project processes nothing on your behalf. |
| Can data subject requests be met? | Yes: export and erasure per person ([data.md](data.md#personal-data-requests)). |
| Is a data processing agreement needed? | Not with the project for self-hosted use, since it receives no data. You need one with your model provider and any integration you connect. |
| What is the licence? | AGPL-3.0. Running a modified version as a service requires sharing your changes ([README](../README.md#license)). |
