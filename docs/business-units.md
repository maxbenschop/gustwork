# Business units, cost centres and organization policy

For large organizations (#104): a few teams grouped into a **business unit**
("Payments") with admins of its own, spend charged to **cost centres**, and
**policies** the organization sets and no unit can override.

The rules are pure functions in `packages/core/src/units.ts`,
`packages/core/src/org-policy.ts` and `packages/core/src/access.ts`, tested in
`packages/core/test/`. They are called "business units", not "groups", because
"group" already means an identity provider group in Gustwork
([sign-in.md](sign-in.md)).

An organization with no business units works exactly as before: every page
hides its unit columns and choices until the first unit exists.

## The model

```
organization
└── business unit   Payments        cost centre CC-PAY, admins: Pat
    ├── team        Checkout        cost centre CC-CHK (its own)
    │   └── workspace   checkout-api
    └── team        Ledger          (charged to CC-PAY)
```

- A team is in one business unit or in none (then it is the organization's).
  A workspace belongs to its team, as before, so to that team's unit.
- A unit has **admins**: a flag per person per unit, like a team lead. An
  admin keeps their own role; the flag adds to it, inside the unit only.
  Admins are set by hand on the unit's Admins tab, or follow identity provider
  groups: an owner maps a group to "admin of" the unit under People > Sign-in
  (docs/sign-in.md, "Groups"). A mapped unit shows "Managed by Okta", takes no
  hand edits except removing a flag the provider didn't set, and its admins
  change with the group at each sign-in, or at once with SCIM. SCIM
  deactivation removes every admin flag the person had. Naming an admin, moving
  a team into a unit and restoring a removed admin take Manage members and
  every permission in the next section: nobody can hand out more than they
  hold. Moving a team out takes Manage members only.
- Model providers, environments, tool servers, repositories and reviewers
  saved in Gustwork have an **owner**: the organization, or one business unit.

Settings > People > **Business units** lists them. A unit's page has four
tabs: Teams, Admins, Repositories and Sharing.

## What a unit's admin can do

Inside their unit, whatever their role, an admin holds these permissions
(`UNIT_ADMIN_PERMISSIONS`): view and manage workspaces, manage models,
environments, tools, reviewers, members and budgets, and view usage. So they can:

- create, rename and delete the unit's teams, add and remove their members and
  leads, and set a team's cost centre;
- add workspaces for the unit's teams, on the unit's own repositories and
  those the organization shares with it, change their settings and docs
  sources, move them between the unit's teams, and delete them;
- add model providers, environments and tool servers **owned by the unit**,
  and change or delete those;
- narrow which models, environments and tools each of the unit's teams may use
  (a team's Access tab), and set each team's default model, environment and
  reviewers (a team's Defaults tab, docs/access-and-budgets.md);
- create reviewers **owned by the unit** under Admin > Reviewers > New
  reviewer, save and promote their versions (gustwork#220). They are offered
  only in the unit's workspaces and team defaults; the organization's required
  reviewers still run everywhere;
- invite people into the unit's teams, change the role of people whose teams
  are all in the unit, and take people out of the unit (next section);
- set budgets for the unit's teams and for the unit's own providers, and see
  the unit's own budget (the organization sets it);
- see the unit's spend on Usage, and download its chargeback.

Outside their unit only their role counts. They do not see other units'
workspaces, teams, providers, environments, tools or spend, and every server
action refuses to change them ("That belongs to the organization or to another
business unit").

**The organization keeps:** creating, renaming and deleting units, their admins
and their cost centre; moving a team into or out of a unit; which
repositories a unit owns; what the organization shares with a unit; the default environment; the organization's
own providers, environments and tools; roles outside the unit's list, invitations
outside the unit's teams and removing people from the organization;
sign-in; the reviewer presets and the organization's reviewers, their evals, and blueprints (including a
team's default hand-off blueprint, which needs Manage blueprints); integrations; data retention; the audit
log (a unit's admin reads their unit's part of it, read-only: docs/audit-log.md,
"Business unit admins"); and the policies below. Those need the role's permission, as before.

How it is checked: an action first calls `authorizeAnywhere(permission)` (a
quick refusal for people with neither the role nor a unit), loads the thing,
then `enforceIn(actor, permission, { unitId })` or `{ teamId }` with its real
owner. Pages use `ownership(permission)` from `apps/web/lib/units.ts` to filter
rows and hide actions. `apps/web/app/actions.test.ts` ("a business unit admin")
runs every settings action as an admin of another unit and expects a refusal
with nothing written, and lists the actions that stay organization-only.
`apps/web/lib/units.test.ts` checks what they see, on a real database, and
`apps/web/test/cross-team/unit-admin.test.ts` calls every action, API route
and page as one with the ids of another unit.

## People in a unit

Since gustwork#222 a unit's admin brings people in and out of the unit without
an organization admin:

- **Invite.** People > Members > Invite people lists the unit's teams; pick at
  least one. The role is one the organization lets units give: Settings >
  Policies > "Roles business units may give", Member and Viewer by default,
  never Admin or Owner, and never a role with a permission the admin's own role
  lacks. They can resend and revoke those invitations.
- **Change a role.** On a person's page, the same list, for someone whose
  teams are all in units the admin administers, and who holds a role on that
  list now. Someone also in a team outside the unit keeps their role until an
  organization admin changes it, because a role reaches every team. A role set
  by an identity provider group stays read-only, and nobody changes their own.
- **Take someone out.** "Remove from Payments" on a person's page removes them
  from every team of the unit. They stay in the organization with their role;
  removing them from it stays with the organization. Memberships an identity
  provider group manages can't be removed by hand.
- **Leads.** A lead of a unit's team invites with Member or Viewer as before,
  but only if the unit may give that role too, so making yourself a team's lead
  is no way around the list.

Changing the list needs Manage members, on top of what Policies needs. The
audit log names the unit: `member.invited` and `member.role_changed` carry
`businessUnits` and `unitIds`, so they appear in the unit's part of the log, and
taking someone out is `unit.member_removed`. Join requests from the shared invite
link are still decided by organization admins and the team's leads.

## Sharing: who may use what

- What a **unit owns** is for that unit's teams only. No other team can use
  it, and deleting the unit never opens it to everyone: a unit that still owns
  something can't be deleted.
- What the **organization owns** reaches a unit's teams only if it is shared
  with the unit. A unit's **Sharing** tab is "Everything the organization has"
  (the default) or a chosen list per kind. It is a ceiling: the team's own
  Access list ([access-and-budgets.md](access-and-budgets.md)) can narrow it,
  never widen it.
- The ceiling binds the unit's teams only. People in no team, and workspaces
  without one, still get what every team's own Access list allows: limiting a
  unit's Sharing takes nothing away from them.
- A provider's fallbacks must have the same owner as the provider, so a unit's
  run never spends another owner's key. They also follow the run's team
  Access and its unit's Sharing, like the provider itself: a fallback the team
  may not use is left out of its runs, never called.
- The organization's default environment is always the organization's. A
  team can set a default of its own within its Access (a team's Defaults
  tab, docs/access-and-budgets.md), which pickers preselect for its
  workspaces.
- Repositories follow the same rules (next section).

Pickers, `runTarget` in the web app, the worker's check before a run starts
and its choice of fallback routes all use the same function (`canUse` in `packages/core/src/access.ts`).

## Repositories

A unit's **Repositories** tab lists the repositories it owns: full names
(`acme/payments-api`) or patterns (`acme/payments-*`, where `*` matches any
characters, `/` included, so `acme/payments/*` covers GitLab subgroups). A
repository no rule matches is the organization's. A full name wins over any
pattern, and of two patterns the one with more fixed text wins, so
`acme/payments-*` given to Payments and `acme/*` given to Platform puts
`acme/payments-api` in Payments. A name or pattern has one owner. Names are
compared in lower case. Adding and removing them needs Manage members and
Manage workspaces by role, and is audited (`unit.repository_added`,
`unit.repository_removed`). A unit's admins see the tab, read-only.

The **Sharing** tab's Repositories section is "Every repository the
organization owns" (the default) or a list of names and patterns, one per
line (`unit.repo_sharing_changed`).

What that changes, with the same `canUse` rule as a model provider:

- **Workspaces and docs sources.** Creating a workspace, moving one to another
  team, and connecting a GitHub docs folder are refused when the team can't
  use the repository: "Checkout can't use acme/risk-engine: it belongs to the
  Risk business unit." A workspace without a team may only be on the
  organization's repositories. This holds for everyone, the organization's
  admins included, as it does for a unit's provider.
- **Code search.** A run searches, reads and finds definitions only in the
  repositories its team may use ([code-search.md](code-search.md#security)).
  While repositories are limited this way, runs use Gustwork's own index even
  when another code search server is chosen, because that server can't be
  told what to leave out.
- **Docs search.** A run searches only the GitHub docs sources on
  repositories its team may use, checked when the run starts, not only when
  the source was connected: a source connected while its repository belonged
  to the organization drops out once a unit owns it, and a workspace without
  a team follows the starter's teams. Notion, Confluence and Drive sources are
  not repositories and stay searchable. The docs sync stops pulling such a
  source and the Docs tab shows why; its pages already indexed stay until
  someone disconnects it, but runs of other units don't see them.
- **Runs.** The worker refuses to start a run whose workspace's repository
  its team may no longer use, for example after the team moved to another
  unit or the repository was given to one. Existing workspaces are not
  changed or deleted; an organization admin moves them or changes the rule.
- **Submodule repositories.** A workspace's list of submodule repositories
  ([blueprints.md](blueprints.md#submodules-and-git-lfs)) follows the same
  rule as its own repository: saving a repository the team may not use is
  refused, so is moving the workspace to a team that may not use one of them,
  and a run leaves out (and logs) any that its team lost since.
- **Deleting a unit** that still owns repositories is refused, like one that
  owns providers. So is one that still owns reviewers: delete them under
  Admin > Reviewers first (gustwork#220).

With no repository rules and no unit's Sharing listing repositories, nothing
changes: every repository is the organization's, every team may use it, and
code search searches the whole index.

The check is `checkRepo` and `usableRepos` in `packages/core/src/access.ts`,
with ownership in `packages/core/src/repos.ts` and the rules in the
`repository_owners` table.

## Cost centres and chargeback

A business unit and a team each have an optional **cost centre** (free text,
up to 80 characters, such as `CC-4410`). A team's own wins over its unit's
(`costCentreFor`). Setting a unit's needs Manage budgets for the organization;
a team's can be set by its unit's admins.

- **Usage** has two more groupings, "By cost centre" and "By business unit".
- **Insights** has a second table, "By cost centre", next to "By team", and
  the same in its CSV export (`what=cost-centres`) and API (`costCentres`).
- **Chargeback** is the monthly export for finance: one line per team with its
  cost centre and business unit, a "No team" line, an "Outside a run" line
  (reviewer evals) and a `TOTAL` line.

```
Usage > Chargeback CSV                       (the month shown on the page)
GET /api/v1/chargeback?month=2026-11         (JSON; add &format=csv for the file)
```

Columns: Month, Cost centre, Business unit, Team, Runs, Model spend (USD),
Sandbox hours, Sandbox cost (USD), Total (USD). Authenticate the API like the
rest of `/api/v1`.

The total is the Usage page's total for that month: both are built from the
same runs and gateway calls by the same sums (`chargeback` and `groupUsage` in
`apps/web/lib/usage-report.ts`), and the tests compare them for every grouping.
People with View usage and Manage budgets get the whole organization. A unit's
admin gets only their units' lines, with the total of those lines.

### Closed months

An open month is charged the way things are set up **now**: moving a team to
another unit, or changing a cost centre, changes how it is reported. A
**closed** month is not (gustwork#224):

- Early on the 1st (UTC) the worker closes the month that ended for each
  organization (`closeEndedMonth` in `packages/db/src/chargeback.ts`, a daily
  job so a missed 1st catches up). Closing copies each of the month's runs
  (started in it, or calling a model in it) with its team, business unit and
  cost centre, names included, into `chargeback_runs`, and marks the month in
  `chargeback_months`.
- Usage (every grouping) and the chargeback, CSV and API, read a closed month's
  teams, units and cost centres from that copy, so a reorganisation, a renamed
  or deleted team or a new cost centre leaves it as it was. A unit's admins see
  the runs that were their unit's in that month. Amounts are not copied: they
  come from the gateway's log as before, so totals are the same open or closed.
- Picking an ended month on Usage says whether it is **Closed** or **Open**.
  Someone who manages budgets for the whole organization can **Reopen month**
  (it then follows things as they are set up now) or **Close month** (freezing
  it as things are then, which also refreshes a closed month's copy). Both are
  audited (`chargeback.month_closed`, `chargeback.month_reopened`). A month
  someone reopened stays open until they close it again; the worker doesn't.
- After upgrading, the first daily run closes last month, as things are set up
  then; older months stay open until someone closes them.
- Not covered yet: a run that is deleted afterwards. Deleting a session or a
  workspace, and the "Sessions and plans" retention period ([data.md](data.md)),
  delete runs. Their model spend stays in the month's total, but it is no
  longer charged to a team, unit or cost centre, and their sandbox cost leaves
  the report, in a closed month too. Export the chargeback when you close a
  month if finance needs it unchanged, and put a legal hold on what must stay.

## Policies

Settings > **Policies** holds the rules for the whole organization. Changing
them needs Manage models, Manage environments and Manage reviewers by role (a
unit's admin can read them, never change them), and is audited
(`policy.changed`).

| Policy | What it does | Where it is enforced |
| --- | --- | --- |
| Allowed models | Runs may only use models whose name matches a line (`claude-*`). Empty allows every model. Applies to every provider, whoever owns it, and to fallbacks. | Pickers and `runTarget` (web); again when the run starts and for each fallback route (worker) |
| Egress ceiling for business units | The most a unit-owned environment may let its sandboxes reach, and where a unit-owned tool server may be. Empty means the built-in package registries, so a unit can add a tool server only after its host is listed here. | Refused when a wider list or a tool server outside it is saved (web); environments are capped again when the sandbox starts and a unit's tool server outside it is refused when a run opens it (worker), so tightening it applies at once |
| Model providers of business units | Where a unit-owned model provider may send requests (hosts, as in an allowlist; a Bedrock or Vertex AI endpoint names its region), and which units may use the worker's own cloud identity, which spends from the install's cloud account. An empty list means `api.anthropic.com` and `api.openai.com` for an Anthropic or OpenAI-compatible provider, the endpoint its region implies for a Bedrock or Vertex AI provider (such as `bedrock-runtime.us-east-1.amazonaws.com`), and the Azure OpenAI domains for an Azure OpenAI provider. Any customer can create a host under the AWS domains, such as an API Gateway stage or an EC2 name, so a typed Bedrock endpoint elsewhere, or an API provider under a cloud's domain, needs an organization admin to list it; no unit may use the worker's identity until it is ticked. Allowed models matches names only, so this is what keeps `claude-*` on a unit's proxy from passing. | Refused when a provider is saved, edited or tested (web); again when a run starts and for each route and fallback (worker), so tightening it stops providers saved before it |
| Approved sandbox images | The images a unit-owned environment may use, on hosted and self-hosted alike: a registry (`ghcr.io`) allows every image on it, a pattern (`ghcr.io/acme/*`, `docker.io/library/node`) allows matching repositories whatever their tag. Empty allows any image (hosted still keeps its registry list). | Refused when a unit's environment is added or its image changed (web); again before its sandbox starts, for an image a blueprint pins in such a run, and for its warm pool (worker), so tightening it applies to queued runs |
| Run capacity per unit | **Runs at once**: the most runs a unit's teams may have executing together; a team in the unit then needs its own Runs at once, at most the cap. Empty: no cap. **Queue share**: the unit's weight in the fair queue, which takes turns between units before teams (teams outside a unit share one turn), so a unit's share of the workers doesn't grow with its number of teams; 2 gives it twice the turns. Empty: 1. **Warm sandboxes**: the most idle sandboxes each worker keeps for the unit's environments together. Empty: each environment's own pool. See [scaling.md](scaling.md#business-units). | Refused when a team's limit is cleared or set above the cap (web); the worker's queue holds a unit's runs at the cap and orders units by share (`gustwork_claim_next_run`), and the worker cuts the unit's warm pools to the cap on its next pool sync, so tightening either applies to queued runs. Runs already going are not stopped |
| Budget floors | A budget created by someone who manages budgets for the whole organization (or by applying [configuration](config-as-code.md)) is marked Organization on Usage (`budgets.set_by_organization`). A unit's admin can add stricter budgets, but can't delete it or the team it is on, and can move a workspace off its team only to a team with an organization budget that blocks if it blocked and is no larger, because spend follows the workspace's team. For the same reason they can add a guest team at "Plan and hand off" to such a workspace only if the guest team is held as tightly: its runs there are billed to the guest team. Budgets from before the marker aren't floors. | Delete budget, Delete team, Move workspace and Add guest team (web); a budget is only changed by deleting it or by applying configuration, which is the organization's |
| Minimum plan approvals | The fewest approvals a plan needs before hand-off in a workspace of a unit's team (for example 1). Automatic is raised to it, and with a minimum the workspace's admins can't hand off without approval. The organization's own workspaces keep their settings. | Refused when a unit's workspace sets fewer approvals or hand-off without approval (web); the rule is raised to the floor whenever a plan is reviewed or handed off, so raising it applies to plans already in review |
| Required reviewers | Reviewers every AI review runs, on top of what the blueprint or the workspace's review settings ask for. | The review step (engine) |
| Data retention | How long sessions, logs and model call bodies are kept. | Settings > Data ([data.md](data.md)); only the owner changes it |

The organization's own environments, tool servers and model providers are not
bound by the egress ceiling or the model provider rules: the people who set
them also set those.

## Not there yet

- A unit's admins setting their unit's own budget, or budgets for its people.
  The organization sets both (docs/access-and-budgets.md, "Budgets"); a
  unit's admins set budgets for the unit's teams and providers.
- Business units in [configuration as code](config-as-code.md). The file
  covers what the organization owns; units, their admins, cost centres and
  what a unit owns (repositories included) are managed in the app and are never changed or removed by
  applying a file. Environment and tool server names are unique in the
  organization, so a file that adds one under a name a unit already uses is
  refused in the plan, with a sentence naming it.
- Repositories in a team's own Access list. A team may use every repository
  its unit may; narrowing per team is not there yet.
- Making one repository the organization's when a unit's pattern matches it.
  Give the pattern fewer repositories, or give the name to the unit that
  should have it.
