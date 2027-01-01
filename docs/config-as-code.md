# Configuration as code

Keep Gustwork's setup in git, review changes to it like the rest of your
infrastructure, and reproduce it in a staging install.

```sh
gustwork config export -o gustwork.yaml     # what the install has now
gustwork config plan gustwork.yaml          # what applying the file would change
gustwork config apply gustwork.yaml         # show the plan, ask, then apply
```

The commands use the `gustwork` CLI's sign-in (docs/integrations.md), so they
act as you, with your role. An Admin can manage every section. In CI, pass a
token as `GUSTWORK_TOKEN` with `GUSTWORK_URL`; `gustwork config apply --yes`
does not ask. To export only (a drift check, a backup), use a
[service account](integrations.md#service-accounts) token with the `config:read`
scope. Service accounts can't plan or apply: that takes a person's token with
admin access.

## The file

```yaml
version: 1
providers:
  - name: Anthropic
    protocol: anthropic              # or openai, for a server with OpenAI's Responses API
    baseUrl: https://api.anthropic.com
    models: [claude-sonnet-5-5, claude-opus-5-5]
    enabled: true
    fallbacks:                       # tried in order when this provider fails
      - { provider: Bedrock, model: claude-sonnet-5-5 }
    prices:                          # USD per million tokens; cacheRead and cacheWrite are optional
      claude-opus-5-5: { input: 5, output: 25 }
    apiKey: { secretRef: anthropic-key }
  - name: Bedrock                    # a cloud platform: kind bedrock, vertex or azure_openai
    kind: bedrock                    # (docs/cloud-providers.md has every key)
    region: us-east-1                # no apiKey: the worker's IAM role signs the calls
    models: [claude-sonnet-5-5]
environments:
  - name: default
    image: ghcr.io/acme/sandbox:latest
    description: Node 24 and Python 3
    allowedHosts: [registry.npmjs.org, pypi.org]   # leave out for the built-in list
    poolSize: 2
    snapshotIntervalMinutes: 30
    hourlyRateUsd: 0.4
    default: true
mcpServers:
  - name: sentry
    url: https://mcp.sentry.dev/mcp
    description: Errors and traces
    enabled: true
    authorization: { secretRef: sentry-token }
roles:
  - name: Release manager
    description: Hands off approved plans and cancels any run
    basedOn: viewer                  # admin, member or viewer
    permissions: [hand_off, cancel_any_run]
teams:
  - name: Payments
    access:                          # a kind that is left out means everything
      models: [Anthropic]
      environments: [default]
      tools: [sentry]
budgets:
  - { scope: org, amountUsd: 2000 }
  - scope: team                      # or provider
    name: Payments
    amountUsd: 500
    alertAt: [80, 100]               # any of 50, 80, 100
    blocks: true                     # stop new work at 100%; otherwise only alert
    notifyLeads: true
    notifyAdmins: false
    slackWebhook: { secretRef: payments-budget-hook }
reviewers:
  - name: security                   # a file in prompts/reviewers/
    prompt: |
      Review this pull request for security problems only.
ownershipRules:                      # new repositories the GitHub App can read get a workspace
  - name: risk
    match: acme/risk-*               # a repository, or a pattern: * matches anything, / included
    team: Risk
workspaces:
  - name: payments-api
    repo: acme/payments-api
    baseBranch: main
    team: Payments                   # left out: no team (admins only)
    codeHost: gitlab                 # only with several code hosts; left out: the default one
    requiredApprovals: 2             # 0 to 3, or auto (the organization's setting)
    authorCanApprove: false
    allowApprovalOverride: true      # people with "Hand off without approval" may skip the rule
    autoReview: agent                # all, agent or none
    autoReviewDrafts: false
    autoReviewBots: false
    reviewers: [security]            # left out: the blueprint's
    requestChanges: false
    minSeverity: should_fix          # blocking, should_fix or nit
    maxComments: 10
    fixFindings: false               # the agent fixes blocking findings once before anyone is asked to look
    readyWhenGreen: false            # mark ready when CI passes and the review has nothing blocking
```

- **Names identify things.** Objects are matched by name (a budget by what it
  covers), never by database id, so a file from one install applies to another.
  Renaming something in the file deletes the old one and creates the new one.
- **A section in the file is the whole truth for that kind of object.** What
  the install has and the section doesn't list is deleted. `teams: []` deletes
  every team.
- **A section that is not in the file is left alone.** Start with one section
  and add more when you are ready. `gustwork config export --sections providers,environments`
  writes only those.
- **A plain export leaves out what it can't write yet.** Without `--sections`,
  `ownershipRules` and `workspaces` are left out when your role can't manage
  workspaces, and `workspaces` when two workspaces share a name. The export says
  so on stderr and writes the rest. Asking for the section with `--sections`
  refuses instead, with the names to fix.
- **Defaults can be left out**: `enabled: true`, an empty description, the
  usual warm pool, alerts at 80% and 100%.
- A role's permissions are the ids in `packages/core/src/permissions.ts`;
  permissions another one needs are added for you, as in the role editor.
- A reviewer in the file uses its `prompt` instead of the built-in file. Apply
  saves the prompt as a new version of the reviewer and promotes it (docs/evals.md);
  removing the reviewer from the section goes back to the built-in prompt.
  Reviewers created under Admin > Reviewers can be versioned here, but not
  created or removed: they have no built-in prompt, so an apply that leaves one
  out is refused. If one has nothing promoted, its newest version runs.

## Secrets

The file never holds a secret. A key is written as a reference,
`apiKey: { secretRef: anthropic-key }`, and its value comes from the
environment of whoever runs the command:

```sh
export GUSTWORK_CONFIG_SECRET_ANTHROPIC_KEY=sk-ant-…
gustwork config apply gustwork.yaml
```

The variable is `GUSTWORK_CONFIG_SECRET_` plus the reference in upper case,
with anything but letters and digits as `_`. In CI, map your secret store's
values to these variables.

- With a value, apply compares it with the stored key and replaces the key only
  when it differs. The plan says "Replaced", never the value.
- Without a value, an object that already has a key keeps it, and the plan
  notes that. A new object whose key has no value is an error, and nothing is
  applied.
- Leaving `apiKey` out removes the stored key.
- A stored key is only ever sent to the server it was saved for: when a
  provider's or tool server's URL moves to another host, supply the key's
  value with that apply. The same value as before is fine.
- An export names each reference after what it belongs to
  (`provider-anthropic-api-key`). The name is only a label: rename it in your
  file as you like.

## Plan and apply

`gustwork config plan` prints one line per object, and each changed field:

```
~ provider Anthropic
    models: claude-sonnet-5-5 → claude-sonnet-5-5, claude-opus-5-5
    apiKey: Set → Replaced
+ tool server linear
- team Platform

Plan: 1 to create, 1 to update, 1 to delete.
```

It exits 1 when the file can't be applied as written (a missing secret, a team
that names a provider that doesn't exist, a role people still hold), and lists
why. `--json` prints the plan as JSON.

`gustwork config apply` shows the same plan and asks before changing anything;
`--yes` skips the question, and without a terminal `--yes` is required.

- **One change.** Everything is applied in one transaction: all of it or none.
  It is one event in the audit log, "Applied configuration: 1 created, 1
  updated, 1 deleted", with every object and field in its before and after
  values (docs/audit-log.md).
- **Idempotent.** Applying a file the install already matches changes nothing
  and records nothing.
- **One apply at a time.** Applies of one organization run one after the
  other, and each carries out a plan made from what is there at that moment.
  Two runs of the same file at once: the first applies it, the second finds
  no changes. When the configuration keeps changing under an apply it gives
  up with a 409 and changes nothing; run it again.
- **The same rules as the settings pages.** Each section needs the permission
  its page needs, a team's access needs the permission to manage models,
  environments and tools, and nobody can build a role with permissions they
  don't hold. On hosted Gustwork the same checks on URLs, images and allowed
  hosts apply.
- A role people hold can't be deleted (give them another role first), and
  neither can a role or team that sign-in group mappings use. People removed
  from the organization count: restoring them brings their role back.
- Deleting a team leaves its workspaces without a team (admins only), and
  deleting a provider deletes its budget, as in the web app. A team an
  ownership rule gives repositories can't be deleted, in the file or the web app.

## Workspaces

A workspace is identified by its name. Applying the section creates the
workspaces it lists, moves them to the team it names, changes their approval
rule and review settings, and removes the workspaces it doesn't list (with
their sessions, plans and runs, as "Delete workspace" does). Creating and
moving follow the same checks as the web app: a repository the GitHub App can
read and the team may use (docs/business-units.md), a base branch the
repository has, the organization's minimum plan approvals and budget floors.

- A workspace's repository and code host can't change. Give the new one another
  name: the old workspace is removed and a new one created.
- A workspace with a run queued or running can't be removed.
- What hangs off a workspace (docs sources, Slack channels, issue tracker
  projects, its checkout, CI and commit settings) stays in the web app. Applying
  never changes it.
- On GitLab, Bitbucket and Azure DevOps a new workspace gets Gustwork's webhook,
  as in the web app. When that fails the apply says so in a note; the workspace
  is there, without automatic reviews.

## Ownership rules

With 2,000 repositories nobody creates workspaces one form at a time. An
ownership rule says which team owns which repositories:

```yaml
ownershipRules:
  - { name: risk, match: acme/risk-*, team: Risk }
  - { name: ledger, match: acme/ledger, team: Payments }
  - { name: everything-else, match: acme/*, team: Platform }
```

- Every App sync (the worker re-reads the repositories the GitHub App can read
  every few minutes, and at once when the App is installed or given more
  repositories) gives each new repository a rule matches a workspace on the
  rule's team, named after the repository, on its default branch. Archived
  repositories get none.
- The most specific rule wins: a full name over any pattern, then the pattern
  with more fixed text.
- A repository that already has a workspace, however it was made, is left alone.
  So is one the rule's team may not use, because another business unit owns it;
  the worker logs that once.
- A workspace a rule made shows "Managed by rule risk" in its settings and can't
  be moved to another team or deleted by hand. It is not in the `workspaces`
  section: an export leaves it out, and applying never removes it.
- Change a rule's team and its workspaces move with it. Each move passes the
  checks moving that workspace by hand would: the new team may use its
  repository and submodule repositories, and budget floors hold. If one fails,
  the plan refuses the change; keep the team, or narrow the pattern first.
  Change its pattern and
  the workspaces it no longer matches are released: they stay, and are managed
  by hand from then on. Remove the rule and all of its workspaces are released.
- Each workspace a rule creates is an audit event by the System,
  "Created the workspace acme/risk-models", with the rule's name. Moves and
  releases are rows in the apply's own event.
- Rules follow the GitHub App only, for now. GitHub teams and CODEOWNERS as
  sources of ownership are not there yet.

### Moving to another install

```sh
GUSTWORK_URL=https://gustwork.example.com gustwork config export -o gustwork.yaml
export GUSTWORK_CONFIG_SECRET_PROVIDER_ANTHROPIC_API_KEY=sk-ant-…   # one per secretRef in the file
GUSTWORK_URL=https://staging.gustwork.example.com GUSTWORK_TOKEN=… gustwork config apply gustwork.yaml
```

## Admin API

The same objects, one at a time, for scripts and a future Terraform provider.
Authenticate like the rest of `/api/v1` (`Authorization: Bearer gustwork_…`);
the token acts with its owner's role.

| Request | Does |
| --- | --- |
| `GET /api/v1/admin/config[?sections=a,b]` | The configuration: `{ config, yaml, notes }`. `notes` says which sections a plain export left out |
| `POST /api/v1/admin/config/plan` | Body `{ config, secrets }`. The plan: `{ plan, summary, text }`. Changes nothing |
| `PUT /api/v1/admin/config` | Body `{ config, secrets }`. Applies it. 422 with `problems` when it can't be |
| `GET /api/v1/admin/<resource>` | Lists `providers`, `environments`, `mcp-servers`, `roles`, `teams`, `budgets`, `reviewers`, `ownership-rules` or `workspaces` |
| `GET /api/v1/admin/<resource>/<name>` | One object |
| `PUT /api/v1/admin/<resource>/<name>` | Creates or replaces it. 201 when created; `changed: false` when it already matched |
| `DELETE /api/v1/admin/<resource>/<name>` | Deletes it |

`config` is the YAML text or the same document as JSON. `secrets` maps secret
references to values, for example `{ "anthropic-key": "sk-ant-…" }`; the server
never reads secrets from its own environment. Objects have the fields of the
file, without the name, which comes from the URL (percent-encoded: the
workspace `acme/api` is `/api/v1/admin/workspaces/acme%2Fapi`). A budget's
name is what it covers: `org`, `team:Payments` or `provider:Anthropic`.

```sh
curl -X PUT "$GUSTWORK_URL/api/v1/admin/providers/Anthropic" \
  -H "Authorization: Bearer $GUSTWORK_TOKEN" -H "content-type: application/json" \
  -d '{"protocol":"anthropic","baseUrl":"https://api.anthropic.com","models":["claude-sonnet-5-5"],
       "apiKey":{"secretRef":"k"},"secrets":{"k":"sk-ant-…"}}'
```

A write to one object goes through the same plan, checks and audit event as a
whole file. Putting an environment with `default: true` makes it the only
default: the previous one stops being it, in the same change.

## Not in the file yet

- People and team membership: they come from invitations and single sign-on.
- Business units, their admins and cost centres, and the providers,
  environments and tool servers a unit owns ([business-units.md](business-units.md)).
  The file covers what the organization owns: applying it never changes or
  removes a unit's. A name a unit already uses for an environment or tool
  server can't be used again in the file.
- Organization policies (allowed models, the egress ceiling, required reviewers).
- What hangs off a workspace: docs sources, the Slack channels and Linear or
  Jira projects mapped to it, its checkout, CI and commit settings.
- Sign-in: SSO providers and group mappings.
- The GitHub App, code search and organization settings.
- A "managed by configuration" mark that makes these objects read-only in the
  web app, and a Terraform provider on top of the admin API.
