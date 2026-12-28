# Starting work from issue trackers

Teams keep their work in an issue tracker, so Gustwork can start from one:
GitHub Issues, Linear or Jira Cloud (and Azure Boards, on an install that uses
Azure DevOps as its code host). They all work the same way: the same
labels and `/gustwork` comments start the same work, each issue gets one
session, and results go back to the issue. Each tracker is an adapter behind
the `IssueTracker` port (`packages/core/src/ports.ts`); what to start is
decided in one place (`apps/web/lib/issues.ts`).

## GitHub Issues

| On the issue | What Gustwork does |
| --- | --- |
| Label it `gustwork` | Starts a plan session for the issue and posts the plan link back when the plan is written |
| Label it `gustwork:flaky` | Runs the `fix-flaky-test` blueprint and posts the draft PR back |
| Comment `/gustwork plan [notes]` | Same as the `gustwork` label; on an issue that already has a session, revises its plan |
| Comment `/gustwork implement [notes]` | Hands off the latest version of the issue's plan as a stack of PRs and posts them back |
| Comment `/gustwork fix [notes]` | For a small change: writes a short plan and, when the workspace's plans need no approval, hands it off at once as one PR and posts it back |
| Comment `/gustwork fix-flaky [notes]` | Same as the `gustwork:flaky` label |

Each issue gets one session (named `#12 <issue title>`), so the plan, its
comments and the hand-offs live in one place in Gustwork; the session menu links
back to the issue. Gustwork comments on the issue when a plan or implementation
run in that session finishes, needs a human, or fails, including runs started
from the Gustwork UI. Questions asked in the session stay in Gustwork.

Text after a comment command, on the same line and below it, is passed to the
agent as extra instructions.

### Who can start work

- Labels: anyone GitHub lets add labels (triage access or higher).
- Comments: only people who may push to the repository (write, maintain or
  admin access). Gustwork asks GitHub for the person's permission first, and
  starts nothing until GitHub answers. When GitHub is down for a while, the
  comment is read again once it is back (where Gustwork can poll GitHub;
  otherwise send the failed delivery again from the App's settings). Others, and every bot (Gustwork
  included), are ignored, so a stranger can't spend your model budget from a
  public issue.

That is GitHub's answer, and it says nothing about Gustwork. In a large GitHub
organization it can cover thousands of people, most without a Gustwork
account and some removed from Gustwork on purpose, and `/gustwork fix-flaky`
(or the `gustwork:flaky` label) goes straight to a branch and a pull request
with no plan and no approval. So a workspace can ask for more.

#### Requiring a linked Gustwork account

**Who can start work from issues** is set for the organization under
**Admin → Policies → Starting work from GitHub**, as the default, and per
workspace under **Settings → Starting work from GitHub**, which can follow the
organization or choose either way:

- **Anyone GitHub trusts** (the default): the two rules above, and nothing else.
- **Only people with a linked Gustwork account**: on top of GitHub's rules, the
  GitHub account that added the label or wrote the comment must be linked to an
  active Gustwork person. They link it themselves under **Your account →
  GitHub → Link GitHub**, proved through the GitHub App
  ([sign-in.md](sign-in.md#sign-in-with-github)); Gustwork matches GitHub's
  numeric user id. The GitHub username people type for review routing is never
  used for this. The person must also be able to start work in the workspace
  (its team, or a guest team with Plan and hand off), and their role must allow
  what the command starts: **Write and revise plans** for `plan` and `fix`,
  **Hand off to agents** for `implement` and `fix-flaky`.

With the stricter setting the work is started by that person: they are the
author of the request in the session and the creator of the run, so their name
is on it in Gustwork, in the audit log and in `Co-authored-by`
([commit-identity.md](commit-identity.md)). A `/gustwork fix` from someone who
may not hand off is an ordinary plan for someone who can.

Everyone else starts nothing: someone with no linked account, someone removed
from Gustwork, a Viewer, a person outside the workspace's teams, and a label
added by an app or a bot. Each refusal is in the audit log as "Request from an
issue refused", with the GitHub account and the reason. The person gets one
reply on the issue saying how to link their account, at most once a day per
GitHub account and repository; a removed person gets the same reply as someone
who never linked, so the issue doesn't say who was removed. The reply links to
**Your account** when Gustwork knows its own address (set during setup, or
`GUSTWORK_URL`), and names the page without a link otherwise. A reply GitHub
refuses, because the App may not write to issues or GitHub is down, still
counts as the day's reply: the audit log is where to look, and it has the
refusal either way.

The setting covers labels and comments on GitHub issues. It does not cover
`/gustwork fix` on a pull request an agent opened, where GitHub is already
asked whether the commenter may push to the repository, and it does not exist
for GitLab, Azure Boards, Linear or Jira yet. Linking needs a
self-hosted install whose GitHub App can authorize users; where nobody can
link, the settings page says so and doesn't offer the stricter choice, and
Gustwork refuses to save it.

Without the stricter setting, runs started this way have no Gustwork user as
their creator. Either way they follow the
same rules as automatic reviews: only models and environments the workspace's
team may use, and nothing while its budget is used up. The model is
`GUSTWORK_TRACKER_MODEL` (a model name an enabled provider offers) when the team
may use it, or else the team's first allowed model; the environment is the
default one, or else the first the team may use.

One case differs. With the stricter setting, a linked person who is not in the
workspace's team but works there through a guest team with Plan and hand off
([access-and-budgets.md](access-and-budgets.md#guest-teams)) starts the work for that guest
team, as they would in Gustwork: the model and the environment are ones the
guest team may use, the guest team's budget is the one asked, and the run is
billed to it. If they are in several such guest teams, it is the first by
name. A linked person in a workspace without a team uses what their own teams
may use. A budget set on the person applies to work they start this way, as it
does in Gustwork.

`/gustwork implement` needs the plan version to meet the workspace's approval
rule, as "Hand off" does in Gustwork. Nobody can override that from an issue:
approve the plan in Gustwork first. A version already handed off is not handed
off again, unless its run failed: the new run then goes on where that one
stopped.

`/gustwork fix` is the short path for small changes, the same as "Make this
change" on a new session. It follows the approval rule and never gets around
it:

- When the workspace's plans need no approval, the agent writes a short plan
  (files, approach, check) and Gustwork hands it off at once as one pull
  request that names the issue. The rule is read again when the plan is
  written. The comment on the issue says the plan was handed off, and the pull
  request follows.
- When plans need one or more approvals, it writes an ordinary plan instead.
  The comment on the issue says so and links the session: approve the plan
  there, then hand it off or comment `/gustwork implement`.
- An issue that already has a plan isn't planned again: use
  `/gustwork implement`. Nothing starts while an agent is already working on
  the issue, while an earlier request waits for it, or while a question the
  agent asked about the plan is unanswered: answer it in Gustwork instead of
  sending `/gustwork fix` again.
- One issue gets one pull request this way. If a second short plan is written
  in the issue's session while the first hand-off stands, it stays a plan and
  the session says why.

Nobody is signed in, so no one's "Hand off plans" permission is asked: whoever
may start work from the issue may use `/gustwork fix`, as with
`/gustwork implement`. On a pull request, `/gustwork fix` means something
else: it addresses review feedback (see [code-hosts.md](code-hosts.md)).

The audit log records a hand-off from `/gustwork implement` or `/gustwork fix`
(marked as the short path) as "Handed off to
agent" and a flaky-test fixer run as "Flaky-test fixer started". The actor is
the System, named after the GitHub account that asked (`GitHub @login`), and
the event's data holds that login and the issue URL.

### What goes back to the issue

Only text Gustwork writes and links: the plan's title (with mentions, links and
markup neutralised), PR links, and links to the session and run when Gustwork's
address is known (the base URL from first-run setup, or `GUSTWORK_URL`). Agent output (the plan itself, questions, errors)
can carry injected content and stays in Gustwork, behind its permissions.

The issue's title and body reach the agent fenced as untrusted data, like any
other input (see [security.md](security.md#prompt-injection-model)).

Each pull request names the issue (`Fixes #12`, or the tracker's own form), so
merging the last one closes it: see
[pull-request-conventions.md](pull-request-conventions.md#the-issue).

### Setup

Issue events arrive on the App's one webhook, `/api/webhooks/github`, the same
one that starts automatic reviews (see the README).

1. `pnpm github:app --url https://<your Gustwork>` creates an App subscribed to
   **Pull request**, **Issues**, **Issue comment**, **Push** and **Repository**
   (the last two keep code search current) at that webhook, with the
   **Issues: read and write** permission, and prints `GITHUB_WEBHOOK_SECRET`.
   For an existing App: add the **Issues: read and write** permission,
   subscribe the webhook to **Issues** and **Issue comment**, and accept the new
   permission on each installation.
2. Set `GITHUB_WEBHOOK_SECRET` for the web app. The webhook answers 503 until
   the secret is set, and rejects any delivery whose signature doesn't match.

Runs ask GitHub only for the permissions they need, and the Issues permission
is not one of them: only the worker's comment on an issue asks for it, with a
token of its own. An installation that hasn't accepted Issues keeps working;
its issue comments fail, and the run's log says why.
3. Create a workspace for the repository. Issues in repositories without one
   are ignored.
4. Create the `gustwork` and `gustwork:flaky` labels in the repository.

GitHub's delivery log (App settings → Advanced) shows why a delivery was
ignored, for example `no workspace for acme/api`.

A delivery that did something is handled once. When a code host or tracker
sends it again (a retry after a timeout, or **Redeliver** in GitHub's delivery
log), Gustwork answers `200` with `skipped: already handled` and starts
nothing. To start the work again, add the label or the comment again: that is
a new event.

A delivery that was ignored or failed is not remembered. After fixing the
reason the log shows (adding the workspace, say), **Redeliver** it and it is
handled. A copy that arrives while the first is still being handled, or within
two minutes of one that was cut off, gets `503`: send it again a little later.

## Linear and Jira

| On the issue | What Gustwork does |
| --- | --- |
| Add the `gustwork` label | Starts a plan session for the issue and comments the plan link back when the plan is written |
| Add the `gustwork:flaky` label | Runs the `fix-flaky-test` blueprint and links the draft PR on the issue |
| Comment `/gustwork plan [notes]` | Same as the `gustwork` label; on an issue that already has a session, revises its plan |
| Comment `/gustwork implement [notes]` | Hands off the latest version of the issue's plan as a stack of PRs and links them on the issue |
| Comment `/gustwork fix [notes]` | For a small change: writes a short plan and, when the workspace's plans need no approval, hands it off at once as one PR and links it on the issue |
| Comment `/gustwork fix-flaky [notes]` | Same as the `gustwork:flaky` label |

Labels count when they are added, including on a new issue; an issue that
already had the label doesn't start work again when something else changes.

Each issue gets one session, named after its key (`ENG-123 <title>`), and keyed
by the issue's id, so a renamed or moved issue keeps its session and the
workspace it started in. The same rules as GitHub apply: runs have no Gustwork
user as their creator, use only models and environments the workspace's team
may use within its budget, `/gustwork implement` needs the plan version to meet
the workspace's approval rule, `/gustwork fix` hands off at once only when
plans need no approval, and the audit log names the person
(`Linear Sam Lee`, `Jira Sam Lee`).

### Which workspace

Each Linear team or Jira project is mapped to one workspace, and so one
repository, in **Settings → Integrations**. Issues in a team or project that
isn't mapped get a comment saying so, and nothing starts. Whenever Gustwork
doesn't start what was asked (no plan yet for `/gustwork implement`, the plan
isn't approved, the team's budget is used up), it comments the reason on the
issue, because these trackers have no delivery log people look at.

### Status and pull requests

Each mapping says which workflow state Gustwork moves its issues to, by name:

- **When a run starts** (default "In Progress"): any plan, implementation or
  flaky-fixer run in the issue's session, including runs started in Gustwork.
- **When pull requests open** (default "In Review"): the run finished with
  pull requests. Each one is attached to the issue too: a Linear attachment,
  or a Jira remote link.
- **When they all merge** (default "Done"): the last open pull request of
  that run merged on GitHub (this needs the App's **Pull request** events,
  which automatic reviews use already).

Leave a state empty to leave issues alone at that point. In Jira, Gustwork takes
the transition into the status with that name (or the transition with that
name), so it must be reachable from where the issue is; when it isn't, the
issue stays put and the run's log says why. Neither failures here nor in
comments ever fail the run.

### Who can start work

Anyone who can add labels or comment in the mapped team or project. Gustwork
ignores changes made by apps and integrations, by Jira service desk customers,
and by the account Gustwork itself acts as. Keep guests out of mapped Linear
teams if they shouldn't spend your model budget.

Deliveries are trusted only when their signature matches the webhook's secret
(checked against the raw body before anything is parsed), and refused when
their timestamp is more than five minutes off, so a captured delivery can't be
replayed later. The webhook only says which issue and who; Gustwork reads the
title and description from the tracker's API itself.

### What goes back to the issue

The same as on GitHub: only text Gustwork writes and links. Agent output (the
plan itself, questions, errors) stays in Gustwork. The issue's title and
description reach the agent fenced as untrusted data.

### Setup: Linear

1. Create (or pick) the Linear member Gustwork acts as; a dedicated account named
   Gustwork reads best in comments. Create a personal API key for it under
   Settings → Account → Security & access.
2. In Settings → API → Webhooks, add a webhook to
   `https://<your Gustwork>/api/webhooks/linear` for **Issues** and
   **Comments**, and copy its signing secret.
3. Set `GUSTWORK_LINEAR_API_KEY` and `GUSTWORK_LINEAR_WEBHOOK_SECRET` on the web app
   and the worker, and restart both. The webhook answers 503 until both are set.
4. Map teams to workspaces in Settings → Integrations, and create the `gustwork`
   and `gustwork:flaky` labels in Linear.

### Setup: Jira Cloud

1. Create an Atlassian account for Gustwork with permission to browse, comment
   on, link and transition issues in the projects, and an API token for it at
   id.atlassian.com → Security → API tokens.
2. As a Jira admin, in Settings → System → WebHooks, create a webhook to
   `https://<your Gustwork>/api/webhooks/jira` with a secret, for **Issue
   created**, **Issue updated** and **Comment created**. Narrow it with JQL
   (`project in (PAY, OPS)`) if you like.
3. Set `GUSTWORK_JIRA_URL` (`https://<site>.atlassian.net`), `GUSTWORK_JIRA_EMAIL`,
   `GUSTWORK_JIRA_API_TOKEN` and `GUSTWORK_JIRA_WEBHOOK_SECRET` on the web app and
   the worker, and restart both.
4. Map projects to workspaces in Settings → Integrations.

## Azure Boards

With Azure DevOps as the code host, its work items are the issues: the
`gustwork` and `gustwork:flaky` tags and `/gustwork` comments start work, and
results go back as work item comments. Only active members of the project's
Contributors or Project Administrators can start work. Work starts in the
workspace of the project's repository. See
[code-hosts.md](code-hosts.md#service-hooks).

## The flaky-test fixer

`blueprints/fix-flaky-test.yaml` reproduces a flaky test, finds the cause,
fixes it and opens a draft PR. Its prompt tells the agent never to delete,
skip, retry or loosen a test, or raise its timeout; two things enforce it:

- `protectTests: true` makes Gustwork scan the whole change against the base
  branch before every push, including the agent's CI fixes. A change that
  deletes a test file, removes test cases or assertions, adds a skip,
  `.only` or retry, or raises a timeout (in a test or the runner's config) is
  not pushed, and the run goes to a human
  (`packages/core/src/test-guard.ts`). A new runner setting (`testTimeout`,
  `jest.setTimeout`, `@pytest.mark.timeout`) counts as a raise. Any other
  timeout counts only when it replaces a smaller one in the same file, so a
  fix that waits for a condition with `{ timeout: 2000 }` is pushed.
- The `tests` reviewer reviews the PR and flags any weakened test as blocking.
  The scan counts tests and assertions, so the reviewer is what catches an
  assertion swapped for a weaker one (`toBe(3)` → `toBeTruthy()`).

If the agent cannot reproduce the flakiness or find a fix that keeps the test,
it asks a question instead, and the issue gets a "needs a human" comment.
