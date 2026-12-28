# Team access and budgets

Which models, environments and tools each team may use, and how much agents
may spend (#16). The rules are pure functions in
`packages/core/src/access.ts` and `packages/core/src/budgets.ts`, tested in
`packages/core/test/`.

**One rule:** what a workspace can use, and who pays for it, is decided by the
team that owns it (see "Workspaces belong to teams" in
[permissions.md](permissions.md)), or, for someone who works there through a
guest team, by that guest team ("Guest teams" below).

## Access

Settings > People > Teams > a team > **Access** has three sections: Models
(per provider), Environments and Tools. Each is "Everything in Acme" (the
default for every team) or "Only selected".

- A run may use what the **workspace's team** allows, whoever starts it,
  unless it was started through a guest team: then what the guest team allows.
- A workspace without a team (admins only) falls back to the teams of the
  person starting the run: any of them allowing something is enough. Someone
  in no team may use only what every team allows. With no teams at all,
  everyone may use everything, as before.
- Turning a provider off for the organization always wins.
- In an organization with business units, a team can use what its own unit
  owns and what the organization shares with that unit; the team's list
  narrows that further. The organization can also limit which models any run
  may use (Settings > Policies). Both are in
  [business-units.md](business-units.md).
- Changing access needs Manage models, Manage environments **and** Manage
  tools, so a role can't grant what it can't manage. It is audited
  (`team.access_changed`, with before and after).
- The Models, Environments and Tools pages show an **Access** column:
  "Everyone", a team name, "2 teams" or "No teams".

Where it is enforced:

- **Pickers** (model selects, the hand-off dialog's environments) list only
  what the workspace may use.
- **Every action that starts a run** calls `runTarget` in
  `apps/web/lib/policy.ts` before it writes anything: starting a session,
  sending a message, asking about a passage, answering the agent, revising a
  plan, handing off, retrying a stack step, accepting a plan change, and
  starting a PR review. Restacks (after a merge, a retried step that only
  needs restacking, or an answer about a PR closed on GitHub) make no model
  calls, so they are never refused: a team over budget can still finish
  merging what it has. It refuses with a sentence: "Payments can't use the
  deploy environment." `apps/web/app/actions.test.ts` checks each of them
  asks before writing.
- **The worker** checks again before a queued run starts, in case access or
  spend changed while it waited. A model removed from the team's access stops
  the next run with a reason instead of failing inside the sandbox.
- **Fallbacks follow the same rule.** When the worker builds a run's model
  routes (`resolveRoutes` in `apps/worker/src/routes.ts`), it leaves out every
  fallback provider the run's team may not use, or that its unit doesn't share
  with it, so a team limited to a self-hosted provider never has its calls
  sent to a cloud one when that provider fails or spends its budget. The run's
  activity names the fallbacks left out. With none left, the gateway refuses
  the calls once the run's own provider fails. Saving a fallback that some
  team using the provider can't use (or that people outside a team can't use,
  when they may use the provider) still works, but the save says who will skip
  it, and the Routing dialog on Models keeps showing that warning.
- Tool servers aren't connected to runs yet (roadmap); their access lists are
  stored and shown, and will apply when they are.

## Guest teams

A workspace's guest teams (gustwork#221, [permissions.md](permissions.md),
"Guest teams") work in it with their own team's Access and budget, so spend
lands where the work came from.

- A run's **billed team** is stored on it when it is created (`runs.team_id`):
  the guest team its starter works through, or empty for the owning team. A
  database trigger sets it (migration 0062) with the same rule as
  `actingTeam` in `packages/core/src/guests.ts`, so every way a run is created
  (the web app, Slack, the CLI, follow-up turns, restacks) follows it. It
  never changes afterwards, even when memberships do.
- **Access.** `runTarget` checks the model and environment against the billed
  team, and pickers and team defaults are the billed team's. The worker checks
  again before the run starts, and its fallbacks, tool servers and
  repositories follow the billed team too.
- **Budgets.** Spend counts toward the billed team's budgets and alerts, and
  shows under that team on the Usage page and in the chargeback export
  (`billedTeam` in `packages/db/src/policy.ts`). A team budget that blocks
  pauses its guests' work in other teams' workspaces too, and nobody else's.
- A guest team at the View level never starts runs, so never pays.

## Defaults

Settings > People > Teams > a team > **Defaults** (gustwork#220) sets what the
team's workspaces start from. The rules are in
`packages/core/src/team-defaults.ts`, stored in `teams.defaults`.

- **Model** and **Environment.** Every model picker (new session, the
  composer, the hand-off dialog, reviews, readiness fixes, repository
  blueprints) lists the team's default model first, so it is preselected, and
  Slack and the CLI use it when no model is named. Environment pickers
  preselect the team's default instead of the organization's, and work nobody
  picks one for (questions, plans, reviews, hand-offs from Slack and the CLI)
  runs in it. If the team may use no environment at all, that work is refused.
- **Hand-off blueprint.** "As a pull request stack" (`implement-stack`) or "As
  one pull request" (`implement-plan`), preselected in the hand-off dialog's
  "How to execute". A plan with one step is always one pull request.
- **Reviewers.** Used by AI reviews in the team's workspaces that haven't
  chosen their own (workspace settings > Review settings, which shows them
  checked with "Checked from Payments's defaults"). None: the blueprint's.
  The organization's required reviewers still always run.
- Each default is a starting point: people can still pick anything the team's
  Access allows. A workspace without a team uses the organization's defaults.
- **Saving checks Access.** A model, environment or reviewer the team may not
  use is refused with a sentence ("Payments can't use Anthropic, so it can't be
  the default. Change the team's Access first, or pick another model."). If
  Access narrows later, the default stays stored but pickers skip it and fall
  back to the organization's; the Defaults tab shows it as "skipped".
- **Permissions, per field, only when it changes:** Manage models for the
  model, Manage environments for the environment, Manage reviewers for the
  reviewers (a business unit's admins hold these for their unit's teams), and
  Manage blueprints for the hand-off blueprint (a role only). A field someone
  can't change is disabled with the reason. Changes are audited
  (`team.defaults_changed`, with before and after).

## Spend

- Spend is the **model gateway's own estimate** (`model_calls.cost_usd`):
  token counts from every response, streamed or not, priced with the
  provider's own prices (Models > Routing) or the built-in list prices of
  Claude, GPT and Gemini models (`packages/core/src/prices.ts`). Calls to a
  model with neither have no cost, which isn't a cost of $0: see "Models
  without a price" below.
- What **Anthropic and OpenAI** charge on top of that is counted too, as far as
  their answers report it (`surcharge` in `packages/gateway/src/pricing.ts`):
  - Fast modes (Claude's `speed`, OpenAI's `priority` and `ultrafast` tiers), and
    OpenAI's cheaper `flex` tier.
  - A cache that is kept longer: an hour at Anthropic, 12 hours at OpenAI.
  - Claude in the US only (`inference_geo`), and OpenAI's regional addresses such
    as `eu.api.openai.com`: 10% more, for the models that have this premium.
  - Web searches, at $10 per 1,000.

  These come on top of a price you set yourself, except for the regional address:
  that price is taken as the one for where the calls go. Containers in which a
  provider runs code aren't counted, nor are discounts or commitments you agreed
  on with a provider. Set your own prices for those.
- Because the gateway sees every call, a run killed by a timeout or a cancel
  is billed for everything it used.
- A run counts toward the **team that owns its workspace**, or the guest team
  it was started through ("Guest teams" above), so being in several teams
  doesn't change who pays. Calls in workspaces without a team count toward
  org and provider budgets only.
- Spend counts toward the month the call was made (UTC).
- Each call is tagged with the part of the run that made it (`model_calls.phase`):
  the step ("implement"), a stack PR ("implement · PR 2"), a CI fix round
  ("ci · CI round 1"), a local-checks fix or a reviewer ("review · reviewer
  security"). The engine reports phases through `EngineDeps.onPhase` and the
  worker passes them to the gateway grant (`setPhase`). The run page's
  **Usage** list shows tokens and cost per phase and model.
- **Sandbox time** is metered by the worker from sandbox start to destroy
  (`runs.sandbox_ms`, added across resumes) and priced at an hourly rate:
  the environment's (Settings > Environments > Cost), else
  `GUSTWORK_SANDBOX_HOURLY_RATE_USD`, else no price. The rate is copied onto the
  run when it first starts (`runs.sandbox_rate_usd`), so changing it never
  rewrites past costs. Sandbox cost is shown next to model spend, and counts
  toward the budgets that are set to count it ("Counts" below).
- Cost (on the run page and the Usage page) needs **View usage**.

## Budgets

Settings > **Usage** shows, for a month (this one or the five before): model
spend, a forecast (this month, from day 4), the budgeted total, runs, sandbox
time, total cost, cost per PR (PRs agents opened; merges aren't tracked) and
spend on failed runs; a daily chart with a table version; and tabs for
Budgets and a breakdown by team, workspace, person, model or blueprint, each
with **Export CSV** (`/admin/usage/export`, cells a spreadsheet would run as
formulas are escaped). Model spend counts in the month of each call; runs,
PRs and sandbox time in the month the run started. Every number comes from
`model_calls`, the same rows budgets count, so the Usage page, the run page
and budgets agree. Without Manage budgets, the breakdown covers your teams'
workspaces and your own runs, and By person shows only you.

- A budget is monthly and covers the organization, one team, one model
  provider, one **person** or one **business unit** (gustwork#224). A
  person's budget counts every run they start, in any workspace; a unit's
  counts every run billed to a team in the unit (as teams are set up now).
  Person and unit budgets are set by someone who manages budgets for the whole
  organization, and aren't in [configuration as code](config-as-code.md) yet:
  an apply leaves them alone. A person's budget is shown only to them and to
  people who manage budgets; a unit's also to the unit's admins.
- **Counts**: model spend (the default), or model spend and sandbox time
  (`budgets.includes_sandbox`). Sandbox time counts like on the Usage page: the
  sandbox hours of the runs that started this month, at each run's hourly
  rate, added as each run attempt ends; time without a rate counts as $0. The
  web app's checks, the worker's check before a run starts, its preflight and
  the 105% backstop all read the same total (`budgetsWithSpend` in
  `packages/db/src/policy.ts`). A provider budget always counts model calls
  only. The Budgets table says "Model spend and sandbox time" under such a
  budget, and its Spent figure's tooltip splits the two.
- **Models without a price** (gustwork#398). Gustwork can't know what a
  self-hosted model costs, or one that came out after this release, until
  someone sets its price under Models > Routing (`0/0` if it costs nothing).
  Until then no budget can count its calls:
  - A budget that only alerts lets it run and says what it leaves out: under
    the budget's name on the Usage page, which then shows "Not all counted"
    instead of "On track", and in its alerts.
  - A budget that blocks refuses it, and so does a cap in dollars on each run.
    Neither could ever stop it, so letting it run would break the promise they
    make. A run on it doesn't start, and if one is already going, the gateway
    answers `402` with the reason. A provider's blocking budget sends the calls
    to the provider's fallbacks, as it does when it is used up.
  - The Models page, Routing, New budget, Cap per run and the budget step of
    setup name the models it concerns.

  Calls made before a price was set stay without a cost.
- Provider budgets used to be a field on Models > Routing
  (`providers.monthly_budget_usd`); migrating a database from before
  versioned migrations moves each one into `budgets` as a blocking provider
  budget before dropping the column (`packages/db/migrations/0000_legacy_upgrades.sql`).
- **Alert at** 50, 80 and 100% (80 and 100 by default). An alert shows as a
  `role="status"` banner on every page for the people the budget covers, goes
  to the inbox of the team's leads (a person's budget: the person and the leads
  of their teams; a unit's: the unit's admins), and admins, if chosen (org and
  provider budgets always tell admins), who also get it by email and Slack per their
  notification settings, and posts to a Slack webhook if one is set. The
  worker sends every level spend has reached that hasn't been sent this month
  (`budget_alerts` makes each fire once), so two runs crossing a level
  together, or a budget created when spend is already past a level, still
  alert.
- **When reached**, an org, team, person or unit budget either keeps working and alerts
  (the default) or **blocks new sessions and hand-offs**: Start session, Send,
  Hand off, Retry step and Start review are disabled with the reason
  ("Payments has used 100% of its $2,000 December budget. New sessions and
  hand-offs are paused until Jan 1."), and the server refuses them.
- **Runs in progress finish their current step** (docs/decisions.md #4). A PR
  stack finishes the PR it is on, then pauses that step as "needs you"
  ("Paused: budget reached before PR 3 of 4"); Retry step continues it once
  there is budget.
- **Backstop:** the gateway refuses further model calls for a run once a
  blocking org, team, person or unit budget reaches 105%, so a long step can't run a budget
  far over. Spend is re-read every 15 seconds, so the total can still go a
  little past 100%.
- A blocking **provider** budget works as before #16: once it is spent, the
  gateway sends that provider's calls to its fallback models the run's team
  may use, or refuses them (`402`) when none is left. It doesn't block new work on its own.
- When several budgets apply, the strictest wins and the message names it.
- **Setup** asks for the organization's budget (Admin → Setup, "Set a monthly
  budget", gustwork#197). It suggests an amount from the number of people and
  the model (`suggestMonthlyBudget` in `packages/core/src/setup.ts`) and
  creates an ordinary organization budget: alerts at 80% and 100%, not
  blocking. The step is done when the organization has a budget row, however
  it was created.
- **Cap per run.** Separately from monthly budgets, the model gateway stops a
  single run at the install's token cap (`GUSTWORK_RUN_TOKEN_BUDGET`, default
  6,000,000) or at a dollar cap, whichever comes first. The dollar cap is the
  organization's own (Usage → Cap per run, `organizations.run_budget_usd`,
  whole dollars, audited as `organization.run_budget_changed`), with
  `GUSTWORK_RUN_BUDGET_USD` as the install-wide ceiling and as the cap for
  organizations that chose none (`packages/core/src/run-cap.ts`). The hand-off
  dialog shows the cap under its cost estimate. A new cap applies to runs that
  start after it is saved.
- Creating and removing budgets is audited (`budget.created`, with the scope
  and whether it counts sandbox time, and `budget.deleted`). The Slack webhook URL never reaches the audit log.
- Manage budgets: owners and admins. View usage: members too; without Manage
  budgets you see the organization, providers and your own teams, read-only.
- The hand-off dialog shows "Estimated cost: $4 to $9, from the last 20 runs"
  once at least three priced hand-offs have finished.

## Review capacity

Agents can open pull requests faster than people review them (gustwork#214). A
cap on open agent pull requests stops new work at a clean boundary, the same
way a blocking budget does (decision 4): work already running is never
stopped. Rules in `packages/core/src/review-cap.ts`, counting and holding in
`packages/db/src/review-cap.ts`.

- **Where it is set.** Workspace settings → Review capacity, "Open agent pull
  requests awaiting review" (Manage workspaces, audited as
  `workspace.review_cap_changed`), and optionally per team on the team's page,
  "Review cap", across all of the team's workspaces (Manage budgets, audited as
  `team.review_cap_changed`). Both are off by default; 1 to 100.
- **What counts.** Agent pull requests that are open and not approved (in
  review or changes requested), a stack once, plus hand-offs already started
  that may not have opened theirs yet, so a burst of hand-offs can't all slip
  under the cap. Approved, merged and closed pull requests don't count.
- **Over the cap.** A new hand-off (from the web, the CLI, Slack, the short
  path or `/gustwork implement` on an issue) is saved as a queued run that
  waits: the session and the run say
  "Waiting for review capacity: 3 agent pull requests are open in this
  workspace (the cap is 3)", with links to them, and "My work" shows it as
  waiting on review. Workers don't claim it (`runs.held_for_review_at`,
  migration 0055). A hand-off from Linear or Jira also says why on the issue;
  from GitHub, GitLab or Azure Boards, the webhook's response says
  it (`waiting`). A hand-off also waits while earlier ones wait under the same
  cap: first come, first served. Behind the team's cap, that is a hand-off
  waiting in any of the team's workspaces whose own cap has room; one held by
  its own workspace's cap holds back only that workspace.
- **Starting.** The worker checks every 15 seconds and starts the oldest
  waiting hand-off that fits, once, when a pull request merges, closes or is
  approved, a hand-off finishes or is cancelled, or a cap is raised. Clearing a
  cap starts everything waiting on it at once.
- **Start anyway.** People with "Start hand-offs over the review cap" (owners
  and admins) can start a waiting hand-off with a reason, which goes to the
  audit log (`run.review_cap_override`), the run's timeline and the session.
- Insights shows the open agent pull requests per workspace at the end of each
  week.

## Not yet

- "Request more budget", approved by a lead for this month or every month.
- Leads editing their team's alerts (admins set them today).
- Editing a budget in place; remove it and create a new one.
- A business unit's admins setting budgets for people in their unit, and
  person and unit budgets in configuration as code.
