# Architecture

```
            ┌──────────────────────── apps/web (Next.js) ────────────────────────┐
 browser ──►│ workspaces · sessions · plan docs + comments · hand-off · runs · admin│
            └───────────────┬───────────────────────────────────┬─────────────────┘
                    writes rows                          enqueues { runId }
                            ▼                                    ▼
                    ┌──────────────┐                  ┌──────────────────┐
                    │  Postgres    │◄─────────────────│ pg-boss queue    │
                    │ (Drizzle)    │   status, events │ (same Postgres)  │
                    └──────▲───────┘                  └────────┬─────────┘
                           │                                   ▼
                           │            ┌────────────── apps/worker ──────────────┐
                           └────────────│ load run → blueprint → runBlueprint()   │
                                        └──┬─────────┬──────────┬──────────┬──────┘
                                           ▼         ▼          ▼          ▼
                                       Sandbox    Harness     Forge     ChatModel
                                       (Docker,  (Claude Code (GitHub)  (reviewers)
                                       k8s, VMs)  / Codex)
```

## Core ideas

**Everything is a blueprint run.** Answering a question, writing a plan,
implementing a plan and reviewing a PR all execute a blueprint from
`blueprints/`, or one a team keeps in its repository's `.gustwork/blueprints/`.
The web app only creates `runs` rows and enqueues them; workers do the work,
including reading those repository blueprints, so GitHub credentials stay in
the worker. That keeps the web app stateless and lets you scale workers
horizontally.

**Ports and adapters.** `packages/core/src/ports.ts` defines `Sandbox`,
`SandboxProvider`, `Harness`, `Forge`, `ChatModel`, `DocsConnector` and
`DocsSearch`. The engine depends only on these, which is why it is unit-tested
without Docker, GitHub or a model. Adding Kubernetes sandboxes, GitLab, a new
agent CLI or a new docs source (`DocsConnector`; Notion, Confluence and Google Drive
live in `packages/docs-connectors`) means writing one adapter.

**Plans are documents.** `plans` → `plan_versions` → `comments`. A plan run
writes `.gustwork/plan.md` in the sandbox; the worker stores it as a new
version. "Revise plan" sends the current version and every open comment back
to the planning agent. "Hand off" starts `implement-plan` with one specific
version, so what was reviewed is exactly what gets built.

**Short path for small changes.** "Make this change" on a new session
(gustwork#195) asks the planning agent for a short plan (files, approach, how it
will check) with no stack. When the workspace's approval rule, as it applies,
is 0 and the person may hand off, the web app names the branch and saves it on
the queued message (`short`); the plan run carries it as `inputs.shortPath`, and
when that run ends with a plan the worker hands it off as one `implement-plan`
pull request (`handOffShortPlan` in `packages/db/src/short-path.ts`), checking
the rule again first. The hand-off is audited as `plan.handed_off` with
`shortPath: true` and shows on the run's timeline as `handoff.short_path`; the
pull request body links the session. When the rule is 1 or more, the session
behaves like "Write a plan" and says why in an event note. `/gustwork fix` on
an issue takes the same path with nobody signed in (`fix` in
`apps/web/lib/issues.ts`): the hand-off carries `issueSender`, the run has no
creator, and the comment on the issue says whether the plan was handed off or
why it stays a plan (`notShort` on the queued message, `inputs.notShortPath`).

**Bounded autonomy.** `ci_loop` waits for CI, gives the agent one fix attempt
with the failing checks, and after `maxRounds` (default 2) stops and marks the
run `needs_human`. Agents never merge.

**One turn at a time.** In a session the agent answers one turn at a time. A
message is always saved as `queued` first. `dispatchQueued()` in `@gustwork/db`
then starts the next turn if no `research`, `plan` or `address-feedback` run of
that session is queued or running: it takes everything that is waiting, in order, makes those
messages part of the conversation and creates one run whose question names each
author. A per-session advisory lock makes sure a turn starts once.
Implementation and review runs work in the background and don't hold the turn.
A plan revision is a turn of its own and is never merged with other messages.
So is an answer to a question a research or plan run asked: the first answer
claims the question (`claimQuestion`), and it waits in the queue like any
message when someone else's turn started since the question.

Callers use `startNextTurn()`, which dispatches and puts the run on the run
queue. It runs wherever a turn may have become possible: in the web app after
a message is queued or a run is cancelled, and in the worker when a run ends
and when the reaper fails a run whose worker died (that run never reaches the
end of `execute`). A process can also stop right after it wrote how a run ended,
before this call. So the reaper makes it for every session where messages wait
although no turn is queued or running, unless they are over a week old, and
where a stack step still says its review feedback is being addressed by a run
that has ended (`strandedSessions`). A run that can't be put on the run queue is failed at
once, so a run with no job behind it never holds the turn.

A queued message goes out as a run created by its author, so access is checked
again when it goes out, not only when it was sent. `dispatchQueued` drops a
waiting message whose author can no longer start it: removed from the
organization, no longer able to open the workspace (taken out of its team), or
without the permission its kind needs (**Start sessions**, **Write and revise
plans** for a plan, **Hand off to agents** for addressing review feedback). The
session gets a note saying whose message was not sent and why, a question whose
answer was dropped is open again, and the rest of the queue goes out as usual
(`turnRefusal` in `packages/db/src/access.ts`). Messages without an author
(from an issue tracker or review feedback) are not checked here. Removing someone
also takes back their waiting messages at once (`dropQueuedMessages`).

**Live sessions.** Session pages don't poll. Whoever changes a session (a server
action, or the worker saving activity, output or a status) calls
`notifySession()`, a Postgres `NOTIFY` on the `gustwork_session` channel. Each web
process holds one `LISTEN` connection (`apps/web/lib/live.ts`) and forwards the
signal over server-sent events (`/api/sessions/[id]/events`) to every browser
that has the session open, which then reloads the page's data. The stream never
carries content, only "reload" and presence, so every read still goes through
the page's permission checks. Both routes only answer for sessions in a
workspace the person can open. The event stream checks that again, from the
database, on every ping (every 25 seconds) and closes when the listener has
lost access, so names in presence stop reaching someone taken out of the team. The one thing a session page still polls for
is GitHub's side of a finished PR stack, every 30 seconds while it syncs.

**Presence is not stored.** Each open tab posts a heartbeat every 15 seconds
(`/api/sessions/[id]/presence`) saying what the person is looking at and doing;
the server adds who they are. Heartbeats travel on the same `NOTIFY` channel,
so every web process holds the same picture in memory, and a tab that stops
sending drops out after 40 seconds. The rules (one entry per person, idle after
5 minutes, gone after 15) are pure functions in `packages/core/src/presence.ts`.

## Data model

| Table | Purpose |
| --- | --- |
| `workspaces` | One repository + base branch. A hand-off may pick another base; it is stored on the run as `inputs.base` and every run that continues it (a retry, a restack, a continued stack) copies it |
| `workspace_blueprints` | The repo's own `.gustwork/blueprints/`, as last read by a worker (a `gustwork-blueprint-sync` job), with any problems |
| `sessions`, `messages` | Conversations with the research/plan agent. Messages carry their author and wait as `queued` while the agent is busy. A session can belong to an issue (`issue`, `issueKey`) |
| `plans`, `plan_versions`, `comments` | Versioned plan documents with inline comments |
| `runs`, `run_events` | Every blueprint execution and its live event log |
| `stack_items` | One row per PR of a stacked run and its state, from the run's `stack.item` events and then from GitHub |
| `pull_requests` | Every agent PR for the review inbox: size, files, code owners, reviewer and why, GitHub review state, AI review findings |
| `takeovers` | A person taking a run's sandbox over from the agent, and their hand-back note |
| `sandbox_sessions` | Every terminal or SSH credential issued for a sandbox, and how it was used |
| `sandbox_workers` | What runs sandboxes on each live worker (provider, isolation, snapshots, concurrency), reported by the workers |
| `providers` | Registered model endpoints (encrypted keys, model list, fallbacks, prices) |
| `model_calls` | Every request the model gateway sent to a provider: tokens, estimated cost, latency, status |
| `mcp_servers` | Registered tool servers |
| `doc_sources`, `doc_pages` | Docs sources connected to a workspace and their full-text index (indexed by the worker from the `gustwork-docs-sync` queue; see [security.md](security.md#internal-docs)) |
| `organizations`, `users`, `roles` | The organization, its people and their one role each, and custom roles (docs/permissions.md) |
| `teams`, `team_members` | Teams, with a per-team Lead flag and the models, environments and tools their workspaces may use |
| `business_units`, `business_unit_admins` | Groups of teams with their own admins and cost centre; `teams.unit_id`, and `unit_id` on providers, environments, MCP servers and `custom_reviewers` for what a unit owns (docs/business-units.md); `teams.defaults` for a team's default model, environment, hand-off blueprint and reviewers (docs/access-and-budgets.md) |
| `repository_owners` | Which business unit owns a repository, by name or pattern (`acme/payments-*`); a repository no row matches is the organization's (docs/business-units.md) |
| `credential_expiry_alerts` | Code host credential expiry alerts already sent, per credential and level (30, 14, 3 days; docs/code-hosts.md) |
| `budgets`, `budget_alerts` | Monthly spend budgets for the org, a team or a provider, and the alert levels already sent (docs/access-and-budgets.md) |
| `audit_events` | Append-only audit log of sensitive actions (docs/audit-log.md) |
| `notifications`, `notification_settings`, `notification_mutes`, `delivery_status` | Inbox items (comment threads, runs, reviews) and their pending email/Slack sends, per-person settings, muted sessions, channel health (docs/notifications.md) |
| `slack_channels`, `slack_threads` | Channel → workspace mappings, and the Slack threads that follow a session |
| `deployments` | The team's deploys, matched to runs by the merge commit of the PRs Gustwork opened (`pull_requests.merge_sha`, docs/deploys.md) |
| `api_tokens`, `device_codes` | Hashed CLI tokens (also used by deploy systems on `/api/v1/deployments`), and pending `gustwork login` codes |

## Review inbox

When a run opens a PR, the engine emits `pr.facts`: lines changed, changed
files, and the CODEOWNERS owners of those files, read from the **base**
branch so an agent can't pick its own reviewer. The worker stores the PR
(`recordPullRequest` in `packages/db/src/pr-reviews.ts`) and routes it with
`routeReview` from `packages/core/src/review-inbox.ts`: the owning team or
person first, the least-loaded of them under a cap of five open reviews,
never the person who handed the work off, nobody marked away, and only people
who can open the workspace and comment; otherwise the hand-off engineer's
team rotation; otherwise unassigned. CODEOWNERS teams (`@org/slug`) match
Gustwork teams by the slug of their name; `@login` matches a person's GitHub
username (set under Review settings on the Reviews page); emails match
emails. `review.posted` attaches the AI review's findings (nits left out). An
incomplete review leaves their number unknown, which the inbox shows and counts
as a risk. In a workspace that lets the agent fix blocking findings once
(docs/blueprints.md, "Fixing blocking findings once"), `fix_round.started` and
`fix_round.finished` say what the agent got and what is left (`recordFixRound`):
the number left becomes the PR's number of blocking findings, because a review of
the fix that finds nothing new posts nothing. A later review clears the round.
A worker job (`gustwork-review-sync`) asks GitHub every minute for the state of
up to 100 open PRs, oldest-synced first, so approvals, pushes after approval,
merges and closes show up within about a minute. A host that allows few
requests an hour also says since when nothing has happened on the PR
(`quietSince` on `PullRequestStatus`: Bitbucket Cloud, gustwork#393). There the
worker asks about a quiet PR as often as the stack sync does, every 5 minutes
after an hour and every 30 after a day, and one answer serves both syncs of the
same minute (`apps/worker/src/pr-sync.ts`). A PR closed without merging
is asked about every 10 minutes for 14 days more (up to 25 a pass), so one that
is opened again comes back to the inbox. The same answer says whether
the PR still merges into its base (`mergeable` on `PullRequestStatus`): a PR
that conflicts shows "Conflicts" in the inbox and, for a stack, in the stack
view (`syncConflicting` in `packages/core/src/stack.ts`). While the host is
still working it out, the last answer stands. Risk, size and priority are
computed when the page renders, by the same pure functions, so they always
come with their reasons.

## Review feedback

A person can send the agent back to a pull request it opened, to work through
the review comments on it: "Address feedback" on a step of a stack, or a
`/gustwork fix [notes]` comment on the pull request from someone who may push
to the repository (each code host is asked; a comment from anyone else starts
nothing, is told so, and is recorded in the audit log as `run.feedback_refused`.
Bitbucket Cloud never says who may push, so there a comment starts nothing and
the reply names "Address feedback"). Either way
the request is a queued message in the pull request's session
(`queueAddress` in `packages/db/src/feedback.ts`), so it shows there with who
asked and takes its turn: `address-feedback` is a turn blueprint, and a second
request waits for the first.

The run checks out the pull request's branch and reads its open threads through
`Forge.reviewThreads`: threads a person started that are not resolved and that
Gustwork has not answered last (`pendingThreads` in
`packages/core/src/feedback.ts`). They reach the agent fenced as untrusted, like
every outside input. The `address` step then runs the local checks, commits and
pushes on top of the branch, replies in each thread with what changed
(`Forge.replyToReviewThread`; the agent writes its answers to
`.gustwork/replies.json`) and waits for CI like any run. It never force-pushes:
`commitAndPush` rebases onto commits a person pushed meanwhile. It never
resolves a thread; that stays with the person who opened it.

A `/gustwork fix` comment is answered on the pull request. The web app reacts
or replies when it takes the comment (`fixFromComment` in
`apps/web/lib/feedback.ts`). The result comes from the worker: the comment is
kept on the run (`inputs.fixComment`), and a timer looks for ended runs that
still owe an answer (`apps/worker/src/fix-report.ts`), so a cancelled or reaped
run is answered too. These notes carry `FIX_STATUS_MARKER`, because the comment
can sit in a reviewer's thread and a note there is no answer to that thread.

A pull request gets two rounds (`ADDRESS_ROUNDS`, or `GUSTWORK_ADDRESS_ROUNDS`).
Runs that finished or are at work count, and so do requests still waiting and
runs that ended needing a person (they usually pushed before CI stayed red); a
run that failed, was cancelled or stopped to ask a question does not. The request
after that starts nothing: the pull request's stack step becomes "Needs you"
with the reason, and the session says so. The stack sync keeps that "Needs you",
and the one an address run left when it ended needing a person, while the review
on the code host is the one it was set under (`addressHold`, `syncStackState`'s
`hold`): the step follows the code host again when a reviewer approves or
requests changes anew, or the pull request is merged or closed. While a run works, its step shows
"Implementing" with "Addressing review feedback" (`trackAddressRun`); when the
run ends, however it ends, `startNextTurn` puts the step back
(`settleAddressSteps`): "In review" after a finished or cancelled run, "Needs
you" or "Failed" with the run's reason otherwise. The pull requests above it in
the stack are not restacked onto the new commits.

## Starting work outside the web app

Slack (`/api/slack/*`) and the CLI (`/api/v1/*`) call the same functions as the
server actions (`apps/web/lib/work.ts`), with the person they act for, so every
permission check is the same wherever work starts. The worker edits each Slack
thread's status message as a run moves. See [integrations.md](integrations.md).

## Request lifecycle: hand-off

1. `handOff()` server action inserts a `runs` row (`implement-plan`, plan version, model, branch) and enqueues it. The branch is a new one, unless the version's last run failed or ended with work it couldn't push: then the new run goes on where that one stopped (`lastAttempt` in `apps/web/lib/last-attempt.ts`).
2. A worker claims the job, resolves the provider (decrypting the key), leases the run its egress and git access, and calls `runBlueprint()`.
3. Steps: provision sandbox → clone + branch → agent implements → local checks (autofix, checks, the affected tests, one fix attempt) → push → open draft PR → CI loop → reviewers post a review.
4. Every step emits events into `run_events`; the run page polls and renders them live. A `stack` step also sends a `stack.item` event whenever one of its PRs changes state, which the worker keeps in `stack_items`. After the run, a worker job (`gustwork-stack-sync`) refreshes those PRs' reviews and merges from GitHub, so GitHub credentials stay in the worker. It looks at a PR every minute for its first hour without changes, then every 5 minutes for a day, then every 30, for 30 days after the run; it sends ETags, so an unchanged PR costs no GitHub rate limit. A run continued after an answered question, a "Retry step" or an accepted plan change hands its stack to the newer run, which keeps the steps that are done (in review, approved, merged, skipped) and reuses the open PRs of the rest. When a PR merges while PRs above it are open, the sync job starts a `restack-stack` run that rebases them onto where the merged PR went; a PR merged while one below it is still open shows "Merged outside Gustwork". When a PR is closed without merging under open PRs, the sync job asks in the session whether the later steps still apply. It decides after the whole pass, so closing a whole stack at once asks nothing, and it withdraws a waiting question once the PRs above it have closed or merged too. The answer (drop its changes, keep them in the PR above, or close the later PRs) starts a `restack-stack` run that carries it out. Until then nothing above the closed PR moves, and neither does anything above an answered closed PR below it, so all the PRs between them move once, in one restack. A closed PR keeps being looked at like an open one, so when somebody opens it again it goes back to in review (or straight to merged, with the restack a merge starts): what was asked or decided about the PRs above it is dropped, a waiting question is withdrawn, and PRs above it that were closed stay closed until someone reopens them too, which its line and a comment on the PR say. When GitHub answers 404 or 403 (not a rate limit) for a repository, the App has lost access to it: the stack shows its last states without links and the sync tries again every 30 minutes. "Retry step" restacks first when open PRs still sit on a merged one (a restack that hit a conflict) or a choice about a closed PR hasn't been carried out. Every way of continuing a stack (an answer, a retry, a plan change, a restack) locks the run that owns it and checks it is still the newest on the branch, so only one continuation starts.
5. The sandbox is removed when the run ends. Runs that work on a branch keep it
   for 15 minutes first (`GUSTWORK_SANDBOX_LINGER_MINUTES`), so a person can attach.
   A run that is cancelled, out of time or stopped for a shutdown loses its sandbox at once.

## Long runs: cancel, time limits, restarts

Runs can take hours, so the worker keeps them durable:

- **Heartbeats.** The worker that claims a run writes its id and a heartbeat
  to the `runs` row every 3 seconds.
- **One execution at a time.** When a worker stalls, the reaper may give its run
  to another worker, or to the same one again. The first execution then stops and
  its sandbox goes. In the meantime it can't act on the run: a claim is the
  worker's id plus how often the run was re-queued (`resumes`), writing the run's
  state requires that claim, and when Postgres last confirmed it over 30 seconds
  ago, an execution asks again before it pushes, posts or stores anything
  (`confirm` in `apps/worker/src/durable.ts`).
- **Postgres restarts and failovers.** A run waits up to 5 minutes for Postgres
  to come back and goes on where it was (`ridingOut` in
  `packages/db/src/outage.ts`). A write whose answer got lost is looked up by the
  id of its transaction before it is sent again, so it is never applied twice.
  Pages and timers don't wait: they fail and are asked again. After an outage
  every heartbeat is old, so a worker that noticed it takes no runs from other
  workers for 45 seconds.
- **Cancel.** Cancelling sets the row to `cancelled`. The worker sees this on
  its next heartbeat, aborts the run, and the engine destroys the sandbox at
  once, which kills the agent. A run stops within a few seconds.
- **Time limit.** Each blueprint has a `timeoutMinutes` (default 12 hours, at
  most 24), counted from the first start across restarts. A run that reaches
  it fails with a message that says so, and its agent's unpushed work is kept
  (below).
- **Checkpoints.** After every step, the engine saves which steps finished and
  their outputs in `runs.checkpoint`.
- **Reaper.** Every worker checks every 15 seconds for `running` runs whose
  heartbeat is older than 45 seconds. When it is safe, it re-queues the run.
  The new attempt builds a fresh sandbox, clones the work branch and skips the
  steps whose results already exist outside the sandbox: pushed commits,
  opened PRs, CI rounds and reviews. An agent step is skipped only when a later
  finished step pushed its code, or when its finished work was saved (below);
  its saved output alone doesn't count. It is
  not safe when the run was interrupted while opening a pull request
  (`open_pr`) or restacking, when it is past its time limit, or when it was already
  re-queued twice after a crash. Then the reaper fails the run, says why, and
  keeps its agent's unpushed work (below). Whoever started it hears of it as they
  do of any run that fails: in the session, their inbox, and the issue and Slack
  thread it came from (`apps/worker/src/run-end.ts`). The message and the inbox
  item are written in the transaction that ends the run, so nobody waits for a
  run that ended while its worker, or the reaper, died. The reaper also removes sandboxes left
  behind by a dead worker: those of its runs, and the idle ones once that worker
  has not reported itself for 10 minutes.
- **Shutdown.** On `SIGTERM` a worker stops its runs, destroys their
  sandboxes, and marks them for the next reaper to resume. It does not wait
  hours for them to finish. With `GUSTWORK_WORKER_DRAIN_SECONDS` (0 by
  default; the Helm chart sets 600) it first drains: it takes no new work,
  keeps heartbeating, and waits that long for its runs to finish before it
  stops the rest. A second `SIGTERM` ends the wait. A worker that is told to
  stop while it is still starting ends at once, or as soon as it has started
  when it takes runs already. These hand-offs don't count toward the re-queue
  limit, so deploys never fail a run on their own. The compose install sets the
  drain to 600 seconds too, with an 11-minute `stop_grace_period`, so
  `gustwork upgrade` waits for running agents before it replaces the worker.
- **Unpushed agent work** (gustwork#236). While the agent of an `agent`, `stack`
  or `address` step works, the engine saves its changes every 5 minutes
  (`WIP_EVERY_MS`), when it finishes, and when its worker shuts down: `git
  diff --binary` from the last commit the remote has (the checkout, or the
  last push) to the working tree, kept in the `run_wip` table, one row per run,
  never on the code host. Every push clears it, and the worker removes it when
  the run ends, unless it is the only copy of work that couldn't be pushed (next
  point); the reaper removes it for runs that end with no worker, such
  as a handed-off run cancelled while queued. A resumed run applies it right after its checkout (a stack's on
  its PR's branch), logs "Resumed with work from before the restart", and tells
  the agent its earlier changes are back. An agent step whose finished work was
  saved is not run again. When the patch no longer applies (the base changed
  the same lines), the step starts over. The agent's own session is not kept:
  it starts a new conversation with its earlier changes in the working tree.
- **Runs that fail** (gustwork#372). Before a run with a branch fails, `keepWork`
  in the engine commits what its agent did and pushes it there, as it does before
  a question: through every check a push goes through, and without opening a pull
  request. A `work.unfinished` event and the run's error say where it is. A push
  that those checks or the code host refuse is not tried another way: the copy
  in `run_wip` stays, and so it does when the sandbox is already gone (a time
  limit, a lost worker). The next run on the same branch that has the same step
  takes that copy over, within 7 days (`savedWork` in
  `apps/worker/src/saved-work.ts`), and only when it may push to the same paths:
  a guest team's refused work never goes out through a run without that limit.
  Its agent is told how the last run ended. Where the base moved on meanwhile,
  the copy is merged in and the agent settles the conflicts. A cancelled run
  pushes and keeps nothing.
- **Fix rounds** (gustwork#16). The one attempt at a review's blocking findings is saved in
  the checkpoint (`fixRound`: the findings and the commit they are about) before the
  agent starts. A resumed run that finds the branch past that commit doesn't run
  the agent again: it goes on with CI and the review of the fix. Otherwise nothing
  was pushed, and the agent starts the same round over. Either way the saved
  findings count until they are confirmed fixed.
- **Stacks.** A stack step saves each PR's state in the checkpoint as PRs open
  and finish. A resumed run keeps the finished PRs, reuses the opened ones, and
  starts at the first PR that isn't done. When that PR was already pushed and
  opened (the worker stopped during its CI wait, a fix round or review), the
  agent doesn't run again: the step goes on from CI with that PR. This holds
  only when the interrupted attempt of the same run pushed it (the item's
  `pushed` flag). A PR carried in from an earlier run, as with a retry or an
  answered question, is there to be reused, not to skip its work: its agent
  runs again.

## Sandbox providers

`GUSTWORK_SANDBOX_PROVIDER` picks what a sandbox is: a Docker container on the
worker's host (`packages/sandbox`, the default), a Pod (`packages/sandbox-k8s`)
or a Firecracker microVM (`packages/sandbox-firecracker`). Each package
implements `SandboxProvider` and starts a `SandboxBackend`: the provider, the
address its sandboxes reach the worker's egress proxy at, and `list` /
`remove` for the reaper. `apps/worker/src/sandbox-backend.ts` is the only
place that knows all three; the engine, the warm pool, the gateways and
attaching work on the port.

Every provider leaves the worker's proxy as a sandbox's only way out, by its
own means (an internal network, a NetworkPolicy, an isolated bridge port and
firewall rules), and passes one conformance suite
(`packages/sandbox/src/conformance.ts`). Workers report their provider's
capabilities to `sandbox_workers` every 30 seconds, which is what
Admin → Environments shows. See [sandbox-providers.md](sandbox-providers.md),
[deploy-kubernetes.md](deploy-kubernetes.md) and
[deploy-firecracker.md](deploy-firecracker.md).

## Warm pools and repo snapshots

Starting a container and cloning a large repo with its dependencies takes
minutes, so workers keep sandboxes ready (`packages/core/src/pool.ts`,
`apps/worker/src/warm.ts`):

- **Targets.** Every minute a worker lists the repositories (per environment)
  that had runs in the last 7 days. Each gets a `SandboxPool` of idle
  sandboxes (`poolSize` on the environment, default 2). Pools of repositories
  that drop off the list are destroyed.
- **Snapshots.** For each target the worker builds a repo snapshot: a sandbox
  from the environment's image, the repo cloned at the base branch, the
  repo's `.gustwork/setup.sh` run (install dependencies, warm caches), then
  the provider's `snapshot` (`docker commit`, an image layer pushed to a
  registry on Kubernetes, a disk copy on Firecracker). It rebuilds every `snapshotIntervalMinutes` (default 30),
  and a few minutes after a push to the base branch. Idle sandboxes on the old
  snapshot are replaced; the old image is removed once no sandbox uses it.
  A failed build is logged and retried an interval later; sandboxes keep
  starting from the previous snapshot or the plain image. A snapshot nothing can
  start from, because someone removed it, is dropped until the next build.
- **What a stopped worker leaves.** A snapshot is used only by the worker that
  built it, and its name says which that is (`o-<organization id>-w<worker>-…`).
  Every minute each worker removes the snapshots of workers that are gone: one
  that shut down at once, one that crashed when it has not reported itself for
  10 minutes. This goes on with pools turned off. Providers list only snapshots
  Gustwork made, and removing one never touches a sandbox that is running.
- **Claiming.** A run takes an idle sandbox, which leaves the pool for good
  and is destroyed when the run ends: sandboxes are never reused across runs.
  The pool starts a replacement in the background. The `clone` step sees the
  snapshot's clone and only fetches the commits since. When the pool is empty
  (or a blueprint pins another image) the run cold-starts, and the worker
  logs it.
- **Credentials.** Idle sandboxes and snapshots hold nothing run-specific.
  The run's proxy lease is added to every command once it claims a sandbox,
  and the snapshot build's lease is removed from the git config before the
  commit (and revoked after).
- **Time to ready.** `runs.ready_ms` records the time from the run starting to
  its first agent step, shown on the run page.

`0` turns either off per environment; `GUSTWORK_SANDBOX_POOL=off` turns both off
for a worker. `GUSTWORK_POOL_SIZE` and `GUSTWORK_SNAPSHOT_INTERVAL_MINUTES` set
them for runs without an environment, which happens only when the organization
has none (`defaultEnvironmentId` in `packages/db/src/environments.ts`). Pools are per worker: each worker keeps
its own, also when workers share a Kubernetes namespace.

## Attaching to a sandbox

People reach a sandbox through the worker that holds it, never directly:

```
 browser ── server action: permission check, sandbox_sessions row ──► token
    │
    ├─ WebSocket + token ──► worker terminal gateway ─┐
 ssh / editor ── token as user name ──► worker SSH gateway ─┴─► exec in the sandbox
```

- **The web app still only writes rows.** "Take over" inserts a `takeovers`
  row and "Hand back" completes it; the worker polls the rows of the runs it
  holds and tells the engine through the `TakeoverControl` port. Credentials are
  `sandbox_sessions` rows holding a token's hash; the gateways look them up.
- **Pausing.** The engine checks for a take-over between steps and while it
  waits for CI. A running agent is stopped at its next activity, or after 60
  seconds; a `run` step's command or a local check is stopped after 60 seconds
  and runs again after the hand-back. A clone or a push finishes first. On
  hand-back the agent starts again with the same task, the note and a diff of
  what the person changed.
- **A taken-over run is still executing.** Its status is `taken_over`, and the
  worker treats it like `running`: it heartbeats, it can be cancelled, and if
  its worker dies the reaper re-queues it (the sandbox, and so the take-over,
  is lost; the run's events say so). The time limit keeps counting.
- **Kept sandboxes and the reaper.** A finished run's sandbox stays until
  `runs.sandbox_expires_at`. The worker that holds it moves that time forward
  while someone is connected, and the reaper leaves a sandbox alone until then.
- **Where to connect.** Each worker writes its gateway addresses
  (`GUSTWORK_ATTACH_URL`, `GUSTWORK_SSH_HOST`) on the `runs` rows of the sandboxes
  it holds, so several workers can each serve their own.
- `packages/attach` holds both gateways. They know nothing about Docker or the
  database: they get a `Sandbox` (its optional `spawn`) and an `authorize`
  callback. See docs/security.md for what a credential allows.
