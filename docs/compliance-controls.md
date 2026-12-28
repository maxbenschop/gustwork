# Controls mapping: SOC 2 and ISO 27001

For teams that are preparing a SOC 2 report or an ISO 27001 certificate and
have Gustwork in scope. Each row says what Gustwork does towards a control,
what evidence you can pull from it, and what remains yours.

Gustwork itself holds no certification, and using it does not make you
compliant: your auditor assesses how **you** run it. This page saves you the
work of finding which feature answers which control. References are to the
2017 Trust Services Criteria (with the 2022 points of focus) and to
ISO/IEC 27001:2022 Annex A. Check the wording against your own copy of each
standard; the mapping is ours, not an auditor's.

## Access control

| What Gustwork does | Evidence | SOC 2 | ISO 27001 | Yours |
| --- | --- | --- | --- | --- |
| Sign-in only through SSO (OIDC, SAML) or one-time email links; no passwords stored; SSO can be required per domain ([sign-in.md](sign-in.md)) | Settings, Security; sign-in events in the audit log | CC6.1 | A.5.15, A.5.17, A.8.5 | Multi-factor authentication and password policy at your identity provider |
| SCIM provisioning; teams and roles from IdP groups ([sign-in.md](sign-in.md#scim-provisioning)) | SCIM events in the audit log | CC6.2 | A.5.16, A.5.18 | Joiner, mover and leaver process in the IdP |
| Deprovisioning revokes sessions, tokens and sandbox access at once ([sign-in.md](sign-in.md#deprovisioning)) | One audit event per removal, listing what was revoked | CC6.2, CC6.3 | A.5.18 | Removing people on time |
| Roles and custom roles, one per person, enforced on the server in every action ([permissions.md](permissions.md)) | "Compare roles"; each person's access page; `actions.test.ts` in CI | CC6.1, CC6.3 | A.5.15, A.8.3 | Deciding who gets which role |
| Workspaces owned by teams; business units with their own admins ([business-units.md](business-units.md)) | Team and unit membership; audit events | CC6.3 | A.5.3, A.8.3 | |
| People list export for access reviews ([permissions.md](permissions.md#members-invitations-and-removal)) | The CSV, and the audit event for each export | CC6.2, CC6.3 | A.5.18 | Doing the review, and keeping the record |
| Sandbox shells need their own permission, short-lived credentials and are recorded ([security.md](security.md#attaching-to-a-sandbox)) | `sandbox_sessions`; "Sandbox opened" audit events | CC6.1, CC6.3 | A.8.2, A.8.18 | |
| Session timeouts set by the Owner; sign out everywhere ([sign-in.md](sign-in.md#sessions)) | Settings, Security; the audit event for each change | CC6.1 | A.8.5 | Choosing the timeouts |
| Break-glass sign-in from the server, audited ([sign-in.md](sign-in.md#break-glass)) | Audit events with source CLI | CC6.1 | A.5.15, A.8.2 | Who has shell access to the server |

## Agents and change management

| What Gustwork does | Evidence | SOC 2 | ISO 27001 | Yours |
| --- | --- | --- | --- | --- |
| Agents can't merge; every change is a pull request a person approves | The pull requests on your code host | CC8.1 | A.8.32, A.8.4 | Branch protection that requires review and passing checks |
| Plans approved before hand-off, per workspace rule; bypasses audited with a reason ([permissions.md](permissions.md#plan-approvals)) | Hand-off and approval events, per plan version | CC8.1 | A.8.25, A.8.32 | Setting the approval rule |
| Each run is attributed to the person who started it; agent commits are on the run's own `gustwork/` branch | Run records; audit events | CC8.1 | A.8.32, A.5.3 | |
| Pushes limited to the run's branch by a gateway; no code host credential in the sandbox ([security.md](security.md#github-access)) | `check:egress` output; the conformance suite in CI | CC6.1, CC6.6 | A.8.4, A.8.31 | Installing the App only on the repositories you use |
| Secret scan before every push; output redacted ([security.md](security.md#prompt-injection-model)) | Runs stopped as "needs human" with the rule that matched | CC6.7 | A.8.12, A.8.28 | Keeping secrets out of repositories |
| AI reviews, local checks and CI loops before a person looks ([blueprints.md](blueprints.md)) | Run timelines | CC8.1 | A.8.29 | Your own tests and CI |

## Network and isolation

| What Gustwork does | Evidence | SOC 2 | ISO 27001 | Yours |
| --- | --- | --- | --- | --- |
| A fresh sandbox per run, destroyed afterwards; container, sandboxed container or microVM ([sandbox-providers.md](sandbox-providers.md)) | Admin, Environments shows the provider and isolation level | CC6.6, CC6.8 | A.8.22, A.8.31 | Choosing a VM-backed provider where needed; dedicated nodes |
| No outbound network from a sandbox except an allowlist per environment; refused requests recorded ([security.md](security.md#sandbox-network)) | Allowed hosts per environment and the audit event for each change; "Blocked a network request" on runs | CC6.6, CC6.7 | A.8.20, A.8.22, A.8.23 | Keeping the allowlist short; segmenting the worker's network |
| Network policies and non-root, read-only containers in the Helm chart ([deploy-kubernetes.md](deploy-kubernetes.md#network-policies)) | The rendered chart | CC6.6 | A.8.9, A.8.20 | A network plugin that enforces policies; TLS at the Ingress |
| Tools reached only through a gateway with allow, approve and block per step ([blueprints.md](blueprints.md#tools)) | Tool calls on run timelines | CC6.1, CC6.8 | A.8.3 | Which tool servers you register |

## Cryptography and secrets

| What Gustwork does | Evidence | SOC 2 | ISO 27001 | Yours |
| --- | --- | --- | --- | --- |
| Stored secrets encrypted with AES-256-GCM under per-organization data keys; master key optionally in your KMS ([security.md](security.md#secrets-at-rest)) | Admin, Security; `gustwork secrets status` | CC6.1, CC6.7 | A.8.24 | Disk and database encryption; TLS; where the master key lives |
| Key rotation without downtime, audited ([security.md](security.md#rotating-keys)) | "Encryption keys rotated" audit events | CC6.1 | A.8.24 | A rotation schedule |
| Model keys and code host tokens never enter a sandbox; per-run virtual keys ([security.md](security.md#model-access)) | `model_calls`; `check:egress` | CC6.1 | A.5.17, A.8.24 | |
| Secrets can stay in Vault, AWS Secrets Manager or Google Secret Manager ([security.md](security.md#secrets-in-an-external-store)) | The reference on each provider or tool | CC6.1 | A.5.17 | The store's own access policy |

## Logging and monitoring

| What Gustwork does | Evidence | SOC 2 | ISO 27001 | Yours |
| --- | --- | --- | --- | --- |
| Append-only audit log of security-relevant actions and refusals, written with the change ([audit-log.md](audit-log.md)) | Export as CSV or JSON Lines, filtered by date, actor and event | CC7.2, CC4.1 | A.8.15, A.5.28 | Reviewing it |
| Streaming to a SIEM or object storage ([audit-log.md](audit-log.md#streaming)) | The stream's settings; failed deliveries listed | CC7.2 | A.8.15, A.8.16, A.5.33 | Retention and tamper evidence in the destination |
| Every model call and sandbox session recorded | Usage pages; run pages | CC7.2 | A.8.15 | |
| Metrics, traces, structured logs, health probes; secrets and content kept out of logs ([monitoring/README.md](monitoring/README.md)) | Your dashboards; `observe.test.ts` in CI | CC7.1, CC7.2 | A.8.15, A.8.16, A.8.11 | Running the alerts |

## Data

| What Gustwork does | Evidence | SOC 2 | ISO 27001 | Yours |
| --- | --- | --- | --- | --- |
| Data inventory, and what leaves the install ([data.md](data.md)) | The page itself | C1.1, P1.1 | A.5.9, A.5.12 | Your own classification |
| Retention per kind of data with a nightly purge ([data.md](data.md#the-nightly-purge)) | Admin, Data; `data.purged` audit events | C1.2, P4.2 | A.8.10, A.5.33 | Choosing the periods |
| Redaction of secrets, card numbers and your own patterns in what is stored ([data.md](data.md#redaction)) | Admin, Data; the audit event for each change | C1.1 | A.8.11, A.8.12 | Your patterns |
| Export and erasure of a person's data ([data.md](data.md#personal-data-requests)) | `person.data_exported` and `person.data_erased` events | P5.1, P4.3 | A.5.34, A.8.10 | Handling the request; copies outside Gustwork |
| No telemetry; outbound connections only to what you configure ([air-gapped.md](air-gapped.md#what-gustwork-connects-to)) | The offline check in CI | C1.1, CC6.7 | A.5.14, A.5.23 | Contracts with your model provider and integrations |

## Availability

| What Gustwork does | Evidence | SOC 2 | ISO 27001 | Yours |
| --- | --- | --- | --- | --- |
| Backup and restore commands, with a restore tested in CI ([backup-and-restore.md](backup-and-restore.md)) | Your backup job's output; a restore drill | A1.2, A1.3 | A.8.13, A.5.30 | Scheduling backups, storing them elsewhere, practising a restore |
| Stateless web app, workers that scale out, runs that resume ([deploy-kubernetes.md](deploy-kubernetes.md#scaling-and-upgrades)) | | A1.1, A1.2 | A.8.14, A.8.6 | Database availability; capacity |
| Budgets and limits on model spend ([access-and-budgets.md](access-and-budgets.md#budgets)) | Budget events; usage pages | A1.1 | A.8.6 | Setting them |

## Supply chain and vulnerabilities

| What Gustwork does | Evidence | SOC 2 | ISO 27001 | Yours |
| --- | --- | --- | --- | --- |
| Signed images, chart and offline bundle; SBOM and provenance per image ([releases.md](releases.md#verifying-a-release)) | `cosign verify` output for the version you run | CC8.1, CC9.2 | A.5.21, A.8.19 | Verifying before you install; an admission policy if you want it enforced |
| Trivy scan gates every release; weekly scans and monthly dependency updates ([security.md](security.md#supply-chain-and-scanning)) | The release's workflow run; the SBOM | CC7.1 | A.8.8 | Scanning the images in your own registry; upgrading |
| Vulnerability disclosure policy with response targets ([SECURITY.md](../SECURITY.md)) | Published advisories | CC7.3, CC7.4, CC2.3 | A.5.24, A.8.8 | Subscribing to advisories; your own incident process |
| Security fixes for the two latest minor versions; upgrades that roll back safely ([releases.md](releases.md#support-window), [upgrading.md](upgrading.md)) | Release notes | CC7.1, CC8.1 | A.8.8, A.8.32 | Staying inside the support window |
| Published threat model and known gaps ([threat-model.md](threat-model.md)) | The page | CC3.2 | A.5.7, A.8.27 | Your own risk assessment, with Gustwork's residual risks in it |
| Outside penetration test ([penetration-tests.md](penetration-tests.md)) | **None yet** | CC4.1 | A.8.29, A.5.35 | Your own test of your install, if your programme requires one |

## What Gustwork does not cover

These are entirely yours, and an auditor will ask for them separately:

- policies, risk assessment, training and background checks;
- physical security and the security of the infrastructure Gustwork runs on;
- endpoint security for the people who use it;
- your code host's configuration: branch protection, required reviews,
  who can merge;
- your contracts with model providers and other vendors;
- incident response for your own install.
