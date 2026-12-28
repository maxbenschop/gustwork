# Threat model

What Gustwork protects, from whom, where the trust boundaries are, and which
control answers each threat. [security.md](security.md) describes the
controls in detail; this page is the map, written for a security team
reviewing Gustwork before installing it.

It covers a self-hosted install. Hosted Gustwork adds a tenant boundary,
covered [at the end](#hosted-gustwork).

Reviewed for version 0.1. Update it in the same pull request as any change
that adds a way in, a way out, a stored secret or a new kind of untrusted
input ([how](#keeping-this-current)).

## The system

```
                      people                       identity provider
                        │ HTTPS (your reverse proxy)      ▲
   ─ ─ ─ ─ ─ ─ ─ ─ ─ ─ ─│─ ─ ─ ─ ─ ─ ─ ─ ─ ─ ─ ─ ─ ─ ─ ─ ─│─ ─ ─ ─ ─  B1
                        ▼                                 │
                 ┌─────────────┐   rows, { runId }   ┌──────────┐
                 │   web app   │────────────────────►│ Postgres │
                 └─────────────┘                     └────▲─────┘
                        ▲ webhooks (verified)             │
   ─ ─ ─ ─ ─ ─ ─ ─ ─ ─ ─│─ ─ ─ ─ ─ ─ ─ ─ ─ ─ ─ ─ ─ ─ ─ ─ ─│─ ─ ─ ─ ─  B2
                        │                           ┌─────┴──────┐
    code host ◄─────────┴───────────────────────────│   worker   │──► model providers
    (GitHub, GitLab…)    git + API, tokens added    │            │──► tool servers, docs sources
                         by the worker              │ egress proxy, git, model
   people ── terminal / SSH gateway ───────────────►│ and tool gateways        │
                                                    └─────▲──────┘
   ─ ─ ─ ─ ─ ─ ─ ─ ─ ─ ─ ─ ─ ─ ─ ─ ─ ─ ─ ─ ─ ─ ─ ─ ─ ─ ─ ─│─ ─ ─ ─ ─  B3
                                              the only way out
                                                    ┌─────┴──────┐
                                                    │  sandbox   │  agent, repository clone,
                                                    │ (per run)  │  untrusted content
                                                    └────────────┘
```

| Component | What it does | What it holds |
| --- | --- | --- |
| Browser | Shows sessions, plans and runs | A session cookie |
| Web app (`apps/web`) | Pages and server actions. Writes rows and queues runs; never runs an agent and never talks to a sandbox | Database credentials, `GUSTWORK_SECRET_KEY` |
| Postgres | All state, and the run queue | Plans, messages, run events, the audit log, secrets as ciphertext |
| Worker (`apps/worker`) | Runs blueprints. The egress proxy and the git, model, tool and attach gateways live in it | Database credentials, the master key, decrypted provider keys and code host tokens in memory |
| Sandbox | One per run: a container, a Pod or a microVM. The agent works here with full permissions | A clone of one repository, a per-run virtual model key and proxy credential |
| Code host | GitHub, GitLab, Bitbucket or Azure DevOps | Your source code |
| Model provider | Anthropic, OpenAI, Bedrock, Vertex AI, Azure OpenAI or a self-hosted server | Whatever the agent sends while it works |
| Tool servers, docs sources, trackers | MCP servers, Notion, Confluence, Google Drive, Linear, Jira, Slack | Their own data; Gustwork holds their credentials |

## Assets

| | Asset | Why it matters |
| --- | --- | --- |
| A1 | Source code in connected repositories | Confidentiality, and integrity of what gets merged |
| A2 | Code host credentials: the GitHub App's private key and installation tokens; access tokens for other code hosts | Write access to repositories |
| A3 | Model provider keys and cloud identities | Spend, and access to the provider account |
| A4 | The master key (`GUSTWORK_SECRET_KEY` or the key in your key management service) and the data keys under it | Decrypts every stored secret |
| A5 | Other stored secrets: tool server headers, docs source tokens, SSO client secrets, webhooks, audit stream credentials, package mirror config | Access to those systems |
| A6 | Plans, conversations, run output, indexed docs and the code search index | May quote confidential code and documents |
| A7 | People's data: names, emails, sessions, IP addresses | Personal data |
| A8 | The audit log | Evidence; must stay complete and unaltered |
| A9 | The worker's host or cluster | A foothold in your network |
| A10 | The model budget | Money |

## Who we defend against

| Actor | Starts with |
| --- | --- |
| **Content author** | The ability to put text where an agent reads it: an issue, a pull request, a code comment, a dependency's README, a docs page, a tool's output. No Gustwork account. This is the prompt-injection attacker, and the one that matters most |
| **Injected or misbehaving agent** | Everything in a sandbox: a shell, the clone, the run's network access. We assume a content author sometimes succeeds, so this actor is always in play |
| **Outsider on the network** | The ability to reach the web app, the webhook endpoints and, if published, the worker's gateways |
| **Member with too little permission** | A valid account (Viewer or Member) who wants another team's workspace, an admin setting or someone else's run |
| **Malicious dependency** | Code that runs when an agent installs packages or runs tests |
| **Someone with a database copy** | A backup or a read replica, without the master key |

Not defended against: a person with root on the worker's host or cluster
admin, a database superuser acting with the master key, and the model
provider itself (it sees what agents send; your contract with it governs
that). An Owner is trusted to configure the install.

## Trust boundaries

- **B1: the network edge.** Browsers, CLI and API clients, the identity
  provider and webhook senders on one side; the web app on the other.
  Nothing is trusted before sign-in or a verified signature (a shared
  secret where the sender can't sign, T20).
- **B2: web app and database to the worker.** The web app hands over work
  only as rows and a `{ runId }` on the queue. The credentials that reach
  code hosts and model providers are used on the worker's side only.
- **B3: the sandbox wall.** The most important boundary. Everything inside is
  treated as hostile: the agent, the repository's contents and whatever the
  agent installed. The only way across is the worker's proxy and gateways,
  which authenticate each run and decide what it may reach.
- **B4: outbound to other companies.** Model providers, code hosts, tool
  servers, docs sources. Data that crosses is governed by your agreement with
  each one ([data.md](data.md#what-leaves-your-install)).
- **B5: person to sandbox.** Take-over shells go through the worker's attach
  gateways, never to the sandbox directly.

## Threats and controls

Each row names the control and where it is documented. "Tested by" names the
automated check that fails when the control breaks.

### Prompt injection (content author, across B3 and B4)

| | Threat | Controls | Tested by |
| --- | --- | --- | --- |
| T1 | Text in an issue, pull request, code comment, plan, CI log, docs page or tool result tells the agent to do something else | Assumed to succeed sometimes. Every untrusted value is fenced in `<untrusted-data>` with forged fences broken, and every prompt tells the model fenced text is data ([prompt-injection model](security.md#prompt-injection-model)). The outer controls below (T2 to T7) don't depend on the model obeying | `packages/core/test/injection.test.ts`: every payload against every untrusted input of every shipped blueprint, in CI |
| T2 | The injected agent sends source code or secrets to an attacker's server | Sandboxes have no route out except the worker's proxy, which allows only the model gateway and the hosts on the run's environment ([sandbox network](security.md#sandbox-network)). Refused requests show on the run. The model provider is no way around it: the gateway refuses a call that makes the provider open an address (an image or file by URL, a remote MCP server, a web fetch tool), limits OpenAI's web search to pages OpenAI has already, and leaves out provider tools it doesn't know ([model access](security.md#model-access)). Nor is the Go module gateway: it follows a redirect only to the bucket of Google's module mirror, sends on nothing of a request but the module's path, and is closed where `proxy.golang.org` is ([Java and Go](security.md#java-and-go)) | The sandbox conformance suite: on Docker and on the Firecracker guest agent on every change, on Kubernetes and real Firecracker microVMs nightly ([sandbox-providers.md](sandbox-providers.md#conformance-suite)); `check:egress` on your own machine; `packages/gateway/test/reach.test.ts`; `packages/egress/test/go.test.ts` |
| T3 | The injected agent steals a code host token or a model provider key | Neither is ever in the sandbox. Git goes through a gateway that adds the token on the way out; model calls use a per-run virtual key that works only for that run, its model and its budget. What would let another model answer is left out of a call. The gateway sends the provider's key only to the address it was saved for, and cuts it out of what comes back ([GitHub access](security.md#github-access), [model access](security.md#model-access)) | Conformance suite; `check:egress`; `packages/gateway/test/gateway.test.ts`, `reach.test.ts` |
| T4 | The injected agent pushes to `main`, to another repository, or moves a tag | The git gateway serves only the run's repository and refuses any ref outside the run's own branch, which starts with the prefix stored on the run (`gustwork/` unless a branch pattern says otherwise). Agents can't merge: every pull request needs a person's approval on the code host | Conformance suite; `check:egress` |
| T5 | The injected agent commits a secret, or hides one in a pull request description or review | Every outgoing commit is scanned before the push, the unfinished work of a run that fails included, and a hit stops the run. Stored output, PR titles and bodies and posted reviews are redacted ([prompt-injection model](security.md#prompt-injection-model), points 4 and 5) | `packages/core/test/secrets.test.ts`, `injection.test.ts` |
| T6 | The injected agent calls a destructive tool (drops a table, posts to a channel) | Tools are reached only through the worker's tool gateway. Each step sees only the tools its blueprint lists; destructive tools are blocked by default; a policy can require a person's approval ([blueprints.md](blueprints.md#tools)) | `packages/core/test/tools.test.ts` |
| T7 | Injected text reaches a person's browser as markup or script | Model output and Markdown are rendered without raw HTML | |
| T8 | A hostile branch name, file name or rule file path runs a command or stalls the worker | Blueprint variables are shell-quoted; rule file paths are restricted to a safe character set and their globs are matched in bounded time | `injection.test.ts`, `packages/core/test/rules.test.ts` |
| T9 | A pull request from a stranger gets its code run by an automatic review | A review reads the diff only; nothing from the pull request runs, and a review run can fetch but never push ([webhooks](security.md#webhooks)) | |
| T10 | Text the agent encodes or splits to get past the secret scan, or a secret in a format the scan doesn't know | **Not fully prevented**: see [residual risks](#residual-risks). T2 limits where it can go | |

### The sandbox (injected agent, malicious dependency, across B3)

| | Threat | Controls | Tested by |
| --- | --- | --- | --- |
| T11 | Escape to the worker's host through the kernel | Depends on the provider: a shared kernel on Docker and plain Kubernetes, a user-space kernel with gVisor, a guest kernel with Kata or Firecracker ([sandbox-providers.md](sandbox-providers.md)). Containers run with privilege escalation off; on Kubernetes all capabilities are dropped and no ServiceAccount token is mounted. **Use a VM-backed provider where a kernel exploit is in your threat model** | Conformance suite |
| T12 | One run reads another run's files, or connects to another sandbox | A fresh sandbox per run, destroyed afterwards. Sandboxes can't reach each other on Kubernetes and Firecracker; on Docker they share a network ([known gaps](security.md#known-gaps-fix-before-production)) | Conformance suite (skipped on Docker, as documented) |
| T13 | A run uses another run's proxy credential or virtual key | Both are per run and stop working when the run ends. Idle sandboxes in a warm pool carry no credentials: they are set on each command once a run claims the sandbox. The proxy that Java uses inside a sandbox adds the run's credential to what it is sent, so it listens on the loopback address only, where no other sandbox can reach it | Conformance suite; `packages/egress/test/sandbox.test.ts` |
| T14 | A run burns the model budget, or calls provider endpoints outside the run (files, batches, fine-tuning) | Per-run token and cost budgets with reservations for parallel calls; team, organization and provider budgets; a model without a price is refused where a limit in dollars has to stop it; only model endpoints are served, and only for the run's model ([model access](security.md#model-access)) | `packages/gateway` tests |
| T15 | A dependency installed in the sandbox is malicious | It gets what the agent has: this run's clone and network allowlist, and nothing of the worker's. Its output is reviewed as a pull request like any contribution. Point package managers at your own mirror to narrow it further ([air-gapped.md](air-gapped.md)) | |
| T16 | A blueprint in a repository's `.gustwork/blueprints/` grants itself more | Repository blueprints get no more than a run already has: commands run in the sandbox, they can't choose the image, and prompts and reviewers still load from the server ([blueprints.md](blueprints.md)) | `packages/core/test/blueprint.test.ts` |
| T17 | A model base URL, tool server URL or allowed host points at an internal address (server-side request forgery) | On a self-hosted install the people who set these are your admins, and reaching internal systems is often the point. A business unit's admin is held to the organization's policies: its model providers only reach approved model endpoints, its tool servers and environments stay inside the egress ceiling, and it can't use the worker's cloud identity unless allowed ([business-units.md](business-units.md#policies)). On hosted every such request goes through a guard that refuses private and metadata addresses at request time ([private addresses](security.md#private-addresses-on-hosted-gustwork)) | `packages/egress/test/fetch-sites.test.ts` |

### The edge (outsider, across B1)

| | Threat | Controls | Tested by |
| --- | --- | --- | --- |
| T18 | Using Gustwork without an account | Every page and server action requires a signed-in person. A fresh install is claimed with a one-time setup code printed only in the server log ([sign-in.md](sign-in.md#first-run)) | `apps/web/app/actions.test.ts` |
| T19 | Stolen or guessed credentials | No passwords. SSO (OIDC or SAML), or a one-time email link with a guess limit. Wrong codes are counted per client address and never cancel a link, so guessing can't keep someone out, and neither the answers nor how long they take show who is a member ([sign-in.md](sign-in.md#email-links)). An invitation signs someone in only from the email it came in, so whoever sent it can't work under their name; without email it can't tell, and someone's first SSO sign-in ends everything whoever opened their invitation could have set up ([sign-in.md](sign-in.md#invitations)). Sessions are random tokens stored as SHA-256 hashes, in `HttpOnly`, `SameSite=Lax` cookies, with idle and absolute limits the Owner sets ([sign-in.md](sign-in.md#sessions)) | `packages/auth` tests; `apps/web/app/(auth)/actions.test.ts` and `join/actions.test.ts` |
| T20 | A forged webhook delivery makes Gustwork act | Every endpoint that takes deliveries checks the sender's credential before it reads the body, in constant time, and refuses everything while no secret is set. What the credential is depends on the sender: a signature over the body (HMAC-SHA256) for GitHub, Bitbucket, Linear, Jira and Slack, the last three with a five-minute limit against replays; a shared secret that does not cover the body for GitLab (the `X-Gitlab-Token` header) and Azure DevOps (a basic-auth password), because those hosts don't sign. For the last two TLS on the way in is what keeps the secret and the body safe ([webhooks](security.md#webhooks)). A verified delivery can queue an automatic review (T9), start work from an issue (T36), queue code search indexing, and record a merge or a deployment; only for a repository or project a workspace already uses | `apps/web/app/api/webhooks/*/route.test.ts`; `webhook.test.ts` in each `packages/forge-*`; `packages/trackers` and `packages/slack` tests |
| T21 | Reaching a sandbox shell from the network | Shells exist only through the worker's gateways, with a credential the web app issues after a permission check: once and for 60 seconds in the browser, 15 minutes for SSH ([attaching](security.md#attaching-to-a-sandbox)). Don't publish the gateway ports to the internet | `check:attach` |
| T22 | A forged client address in the audit log | The address is recorded only behind a declared number of trusted proxies ([recommended deployment](security.md#recommended-deployment)) | |
| T36 | Someone labels or comments on an issue, and an agent starts on its text with no signed-in person. Two harms: a stranger spends your model budget, and the issue's text is the prompt-injection input of T1 | Who may start work is checked per tracker, and a bot (Gustwork included) never can. GitHub: adding a label needs triage access, and a `/gustwork` comment counts only from someone GitHub says may push to the repository (write, maintain or admin); no answer is a no. GitLab and Azure Boards: Gustwork asks the host for the person's role before starting (Planner or Developer and above; Contributors or Project Administrators). **Linear and Jira: anyone who can add labels or comment in the mapped team or project**, apps, integrations and service desk customers excepted; see [residual risks](#residual-risks). GitHub's answer covers everyone with that access, whether or not they have a Gustwork account, people removed from Gustwork included, and `/gustwork fix-flaky` (or the `gustwork:flaky` label) pushes a branch and opens a pull request with no plan and no approval. A workspace, or the organization as its default, can therefore require a linked Gustwork account for GitHub issues: the GitHub account must be linked (GitHub's numeric id, proved through the App's user authorization, never a typed username) to an active person who may start work in the workspace and whose role allows the command ("Hand off to agents" for `implement` and `fix-flaky`), and the run is theirs; anyone else starts nothing, is recorded in the audit log, and gets at most one reply a day. It is off by default, so an organization that has not turned it on accepts the wider audience. Slack starts work only for a person matched to a Gustwork account, with that account's permissions. A linked person who works in the workspace through a guest team starts the work for that guest team: its models, its environments and its budget. Otherwise the run has no person as its creator, so the workspace's team decides: only models and environments that team may use, nothing while a blocking budget is used up, and neither `/gustwork implement` nor `/gustwork fix` on an issue can skip plan approval (`/gustwork fix` hands a short plan off unreviewed only where plans need no approval). A `/gustwork fix` comment on an agent's pull request counts only from someone the host says may push to the repository, so from nobody on Bitbucket Cloud, which never tells an access token that; anyone else starts nothing, is recorded in the audit log and gets at most one reply a day per pull request, and a pull request gets two rounds before a person has to step in. The issue's text reaches the agent fenced as untrusted data, and T2 to T6 hold whatever it says ([issue-trackers.md](issue-trackers.md#who-can-start-work), [code-hosts.md](code-hosts.md)) | `webhook.test.ts` in each `packages/forge-*`; `apps/web/app/api/webhooks/*/route.test.ts`; `packages/trackers` tests; `apps/web/lib/slack.test.ts`; `apps/web/lib/issue-starters.test.ts`; `injection.test.ts` |

### Inside the organization (member with too little permission)

| | Threat | Controls | Tested by |
| --- | --- | --- | --- |
| T23 | A Viewer or Member calls an action the UI hides | Permissions are checked in every server action before it reads input ([permissions.md](permissions.md)) | `apps/web/app/actions.test.ts` calls every action as a Viewer and a Member, and fails on an action with no row |
| T24 | Reading another team's workspace or business unit | Workspace visibility is checked on the server for every action inside a workspace, live update streams included ([permissions.md](permissions.md), [business-units.md](business-units.md)). A unit's repositories reach only its own teams: workspaces and docs sources on them are refused for other teams, code search and docs search leave them out of other teams' runs (checked when each run starts), the docs sync stops pulling a GitHub source its workspace's team may no longer use, and the worker refuses a run whose workspace's repository its team may no longer use. A session whose change spans repositories shows each run's activity, messages and questions only to people who can open that run's workspace, and only they can answer it. Eval sets, their results and the setup checklist name only the workspaces the reader can open, and code search lists only repositories their teams may use. A model provider, environment or tool of another unit isn't named to people outside it, and can't be put in a team's access list | `apps/web/test/cross-team/` calls every action, API route and page as six people with another team's ids, and fails when anything of that team comes back or changes; `actions.test.ts` runs settings actions as another unit's admin; `apps/web/lib/other-repository.test.ts`; `apps/web/app/(app)/admin/visible-work.test.ts` reads each page as someone from another team; `packages/core/test/repos.test.ts`; `apps/worker/test/code-search.test.ts` ("business units") and `apps/worker/test/repo-access.test.ts` on a real database |
| T25 | Someone who left keeps access | Removal or IdP deactivation ends sessions, revokes tokens and sandbox access, and takes back queued messages at once; open shells close within a second ([sign-in.md](sign-in.md#deprovisioning)) | `packages/core/test/membership.test.ts`, `scim.test.ts` |
| T26 | Handing work to agents without review, or taking over someone's sandbox unnoticed | Plans need approval before hand-off unless the role allows otherwise, and the bypass is audited with its reason. Take-overs, hand-backs and every first sandbox connection are audited | `packages/core/test/approvals.test.ts` |
| T27 | Changing or deleting audit events to hide something | Events are written in the same transaction as the change. Database triggers refuse `UPDATE`, `TRUNCATE` and early `DELETE`. Stream events to storage you control for tamper evidence ([audit-log.md](audit-log.md#guarantees)) | `packages/core/test/audit.test.ts`, `actions.test.ts` |
| T28 | An admin points a secret reference at a secret that isn't Gustwork's | References are off until the operator lists allowed prefixes, and are checked when saved ([external store](security.md#secrets-in-an-external-store)) | `packages/secrets` tests |

### Data at rest and in logs (database copy, operators)

| | Threat | Controls | Tested by |
| --- | --- | --- | --- |
| T29 | A database backup leaks stored secrets | Every stored secret is AES-256-GCM encrypted under a per-organization data key, wrapped by the master key, which is never in the database or a backup. With a key management service the master key never leaves it ([secrets at rest](security.md#secrets-at-rest)) | `packages/db` key tests |
| T30 | A key is compromised and must be replaced | Data keys and the master key rotate without downtime ([rotating keys](security.md#rotating-keys)) | |
| T31 | Secrets or code end up in logs, metrics or traces | Credential fields, known token formats and decrypted keys never reach a log line or span; prompts, diffs and command output are left out unless `GUSTWORK_LOG_CONTENT=1` ([monitoring](monitoring/README.md#logs)) | `apps/worker/test/observe.test.ts` |
| T32 | Conversations and run output are kept longer than they should be | Retention per kind of data, a nightly purge, redaction when written, and export and erasure per person ([data.md](data.md)) | `packages/core/test/data-governance.test.ts` |

### Supply chain (what you install)

| | Threat | Controls |
| --- | --- | --- |
| T33 | A tampered image or chart | Images, the chart and the offline bundle are signed with cosign, keyless, by the release workflow. Each image carries an SBOM and SLSA provenance ([releases.md](releases.md#verifying-a-release)) |
| T34 | A release ships a known-vulnerable package | Every image is scanned with Trivy before any is pushed; a critical vulnerability with a fix stops the release. Dependencies and images on `preview` are scanned weekly, and Dependabot proposes updates ([supply chain](security.md#supply-chain-and-scanning)) |
| T35 | Gustwork phones home | It doesn't: no telemetry, update check or licence check. CI runs a full run on a network with no route out ([air-gapped.md](air-gapped.md#what-gustwork-connects-to)) |

## Residual risks

What the controls above don't cover. Decide for each whether your install
accepts it, and how you narrow it.

| Risk | What narrows it |
| --- | --- |
| **Anything an allowed host serves is reachable.** A broad allowlist entry, or a package registry that accepts uploads, is a way out for data | Keep environments' allowed hosts short; use a read-only internal mirror |
| **The model provider sees what the agent sends**, including code | Choose the provider and contract accordingly, or a self-hosted model |
| **A provider's web search gets the agent's words**, and may pass them on to a search engine. It opens no address for the agent, but the words leave with it | For Claude, turn search off or limit its domains in the Claude Console ([model access](security.md#model-access)); or a self-hosted model |
| **A model server of your own may open addresses in ways the gateway doesn't know.** It refuses the fields that the providers and the common servers document | Limit the server itself: its network, or its own setting (vLLM: `--allowed-media-domains`) |
| **The secret scan knows formats and the run's own credentials.** An unknown format or an encoded secret passes | Don't put secrets in repositories or in sandbox config files; the network allowlist still limits where one can go |
| **An agent can write code that is subtly wrong or hostile** and passes CI | Human review of every pull request, branch protection on the code host, and the repository's own gates ([readiness.md](readiness.md)) |
| **Docker provider: the worker mounts the Docker socket, and sandboxes share a kernel and a network** | Kubernetes with gVisor or Kata, or Firecracker ([known gaps](security.md#known-gaps-fix-before-production)) |
| **The virtual model key is readable inside the sandbox while the agent runs** | It is worth one run's remaining budget on one model, and dies with the run |
| **Code hosts other than GitHub use one long-lived token for every run.** The gateway scopes each run, but the worker holds a broad token | A dedicated bot account with the narrowest scope the host allows ([code-hosts.md](code-hosts.md)) |
| **Everyone who can use a workspace reads what its docs sources and the code search index hold**, whatever their rights in the source. Business units narrow this: a run searches only the repositories its team's unit owns or is shared, but inside that, every run of every team reads all of it | Connect only what the whole workspace may read; give a unit's repositories to the unit, or exclude them from code search ([internal docs](security.md#internal-docs), [code-search.md](code-search.md#security), [business-units.md](business-units.md#repositories)) |
| **The audit log has no hash chain.** A database superuser can drop the triggers | Stream it to storage you control ([audit-log.md](audit-log.md#streaming)) |
| **A permission removed mid-session doesn't close an open shell** unless the person is removed | Remove the person, or end the run |
| **SSH sessions are not filtered or recorded keystroke by keystroke** | The audit log records who connected, when and from where |
| **GitLab and Azure DevOps deliveries are checked by a shared secret, not a signature over the body.** Whoever learns the secret can forge any delivery, and a proxy that sees the request could change its body | Serve the webhook path over TLS only, use a long random secret, and rotate it by connecting the host again ([code-hosts.md](code-hosts.md)) |
| **On GitHub, by default, everyone who may push to the repository starts work with a comment on an issue, and everyone with triage access with a label**, with or without a Gustwork account, people removed from Gustwork included; `fix-flaky` then pushes a branch with no plan and no approval | Require a linked Gustwork account, for the organization under Admin → Policies or per workspace ([issue-trackers.md](issue-trackers.md#requiring-a-linked-gustwork-account)) |
| **On Linear and Jira, anyone who can label or comment in a mapped team or project starts work** and so chooses text an agent reads and spends the team's budget | Keep guests out of mapped teams and projects; set a blocking budget for the workspace's team ([issue-trackers.md](issue-trackers.md#who-can-start-work-1)) |
| **The web app's Content-Security-Policy allows inline styles, WebSockets to any host and form posts anywhere** (the terminal's address is a worker setting; "Create GitHub App" and sign-in post elsewhere). Scripts need the request's nonce | Model output is never rendered as raw HTML ([browser security headers](security.md#browser-security-headers)) |
| **HSTS is sent only by the one-server install, with a public certificate or your own** | Elsewhere, add it at whatever terminates TLS ([browser security headers](security.md#browser-security-headers)) |
| **No outside penetration test has been done yet** | [penetration-tests.md](penetration-tests.md) has the scope and status |

## What the operator must do

The controls assume an install set up as documented. Yours to do:

- TLS in front of the web app and the terminal gateway, and
  `GUSTWORK_TRUSTED_PROXIES` set to match.
- Worker and sandboxes on dedicated machines or nodes, in a network segment
  that can't reach production.
- A VM-backed sandbox provider if agents read content written by people
  outside your company.
- The master key in a secret manager or key management service, backed up
  apart from the database.
- The code host App or token installed only on the repositories you use, and
  branch protection that requires a human review.
- Postgres reachable only by the web app and the workers, encrypted at rest
  and in transit by your database platform.
- Never `GUSTWORK_ALLOW_ACT_AS=1` or `GUSTWORK_SANDBOX_EGRESS=open` on a
  real install. `gustwork doctor` warns about both.

[install/before-you-start.md](install/before-you-start.md) has the full
checklist per size of install.

## Hosted Gustwork

Hosted adds one boundary: **between organizations**, on shared web, worker
and database processes. The extra actor is a tenant, who is an Owner of their
own organization and wants another's data or our network. The design and its
launch gates are in [hosted.md](hosted.md); in short:

| Threat | Control |
| --- | --- |
| A query returns another organization's rows | `organization_id` on every tenant table, a database handle scoped to one organization, and row-level security under a role that can't bypass it. Tests fail on a table without a policy, and call every action, API route and page with another organization's ids |
| One organization's sandbox reaches another's | MicroVMs only; warm pools and snapshots keyed by organization |
| A tenant's URL leads into our network | The guarded fetch and the proxy's address check ([private addresses](security.md#private-addresses-on-hosted-gustwork)) |
| One organization's key decrypts another's secrets | A data key per organization under a key management service; deleting an organization destroys its key |
| Our own staff read tenant data | No standing access: per-case, time-limited, read-only by default, and written to the organization's own audit log ([operator-console.md](operator-console.md)) |

An outside penetration test aimed at crossing tenants is a launch gate for
hosted, and has not been done.

## Keeping this current

- A change that adds an endpoint that acts without a signed-in person, a new
  kind of untrusted input, a new stored secret, a new outbound connection or
  a new way into a sandbox adds or changes a row here, in the same pull
  request.
- A new injection technique becomes a payload in
  `packages/core/test/injection-payloads.ts`.
- A confirmed vulnerability report ([SECURITY.md](../SECURITY.md)) ends with
  a look at this page: was the threat listed, and why did its control fail?
