# Deploys: following agent PRs past merge

Gustwork's work doesn't end when someone merges the pull request. Gustwork watches
the team's own deploys and shows, on each run and plan, whether the change
shipped, failed to deploy or was rolled back. When a deploy fails, someone can
ask an agent to investigate and propose a fix plan.

**Gustwork never triggers, promotes, retries or rolls back a deploy.** Canaries
and rollbacks belong to each team's deploy system (decision kept from #32).
Gustwork only reads what that system reports.

## How deploys are matched to runs

1. The worker records every pull request a run opens in `pull_requests`, the
   same rows the review inbox uses (a stacked run opens several).
2. When the PR merges, Gustwork stores its merge commit SHA. The code host's
   webhook brings it at once. Without webhooks, or when a delivery is missed,
   the worker's review sync reads it from the code host, usually within about a
   minute. Deploys of that commit reported in the meantime are matched then.
3. A deploy report for that repository and SHA is matched to the PR, and so to
   its run. A report may also name the PR directly (`pr` in the API).
4. Every deploy of a repository with a workspace is stored, matched or not:
   unmatched ones count as human PRs in the rates on the Usage page.

**Matching is by exact merge commit.** On a busy repository another commit often
lands before the deploy, and the deploy system then deploys `main`'s head, a
later commit that *contains* the merge. Gustwork doesn't match that deploy, so
the PR stays "No deploy reported yet" and a failure or rollback of it is not
flagged. Until Gustwork can match "a deploy that contains the merge" (see
[Not yet](#not-yet)), send one report per merged PR, or name it with `pr` in
the API, if your deploys batch merges.

## Sources

### GitHub deployments

Most CD tools post GitHub deployment statuses: Actions environments, Vercel,
Netlify, Render, Argo CD notifications, Spinnaker. Gustwork's GitHub App receives
them on its one webhook, the same one automatic reviews, issue triggers and the
code index use:

- URL: `https://<your Gustwork>/api/webhooks/github`
- Secret: `GITHUB_WEBHOOK_SECRET` in `.env` (deliveries with a bad signature are refused)
- Events: **Pull request** (already needed for automatic reviews) and **Deployment status**
- Permission: **Deployments: read**

`pnpm github:app --url https://<your Gustwork>` subscribes the App to both. For
an App created earlier, add the **Deployment status** event and the
**Deployments: read** permission in the App's settings on GitHub, and accept
the new permission on each installation.

GitHub states map to Gustwork's: `pending`/`queued` → queued, `in_progress` →
in progress, `success` → success, `failure`/`error` → failure. GitHub has no
rollback state, so a **failure** whose description says it rolled back or
reverted is recorded as **rolled back**. A `success` stays a success whatever
its description says: a rollback is a successful deploy of the *older*, good
commit, and marking that commit's run "Rolled back" would blame the wrong
change. `inactive` (a newer deploy replaced this one) is ignored.

So with GitHub alone, Gustwork sees a rollback only when the deploy system marks
the broken deploy as failed and says so in its description. A deploy system
that rolls back by just deploying the previous commit looks like a plain
success to Gustwork. **The API is the reliable path for rollbacks:** report
`status: "rolled_back"` for the commit that was rolled back.

### Any other deploy system: `POST /api/v1/deployments`

Authenticate with a token of a **service account** for the deploy system with
the `deployments:write` scope (Settings > People > Service accounts, see
[integrations.md](integrations.md#service-accounts)). It can report deployments
and nothing else, expires (90 days by default), and keeps working when the
person who set it up leaves. Limit the token to some workspaces and it reports
only for their repositories. Rotate it on the account's page; the old token
keeps working for 24 hours while you update the deploy system's secret.

A person's API token from `gustwork login` works too, but its person needs
**Manage workspaces**, because a report can mark a run "Rolled back" and notify
whoever started it.

Gustwork takes `status` from the API as sent. It reads a failure's description for
"rolled back" only on GitHub deployment statuses, so `status: "failure"` with
"rolled back" in its `description` stays **Deploy failed**: send
`status: "rolled_back"` instead.

```sh
curl -X POST https://gustwork.example.com/api/v1/deployments \
  -H "Authorization: Bearer $GUSTWORK_SERVICE_TOKEN" \
  -H "Content-Type: application/json" \
  -d '{
    "repo": "acme/shop",
    "sha": "<full 40-character commit SHA>",
    "environment": "production",
    "status": "rolled_back",
    "url": "https://deploys.example.com/1234",
    "logUrl": "https://ci.example.com/runs/5678",
    "description": "canary errors above threshold",
    "id": "1234"
  }'
```

| Field | Required | Meaning |
| --- | --- | --- |
| `repo` | yes | `owner/name`, as in the workspace |
| `sha` | yes | The deployed commit (full SHA) |
| `environment` | yes | `production`, `staging`, ... `production*`, `prod` and `live` count as production |
| `status` | yes | `queued`, `in_progress`, `success`, `failure` or `rolled_back` |
| `url`, `logUrl` | no | http(s) links to the deploy and its logs, shown on the run and given to the investigating agent |
| `description` | no | Short text, for example `canary → 100%` |
| `id` | no | Your deploy's id. Reports with the same id, repo, sha and environment update one deploy; without it, they update the deploy of that sha and environment |
| `pr` | no | The pull request number, when the merge SHA may not be known to Gustwork |

Responses: `200 { id, status, matchedRun }`, `400` for an invalid body, `401`
without a valid token (`token_expired` once it expired), `403` without the
`deployments:write` scope or Manage workspaces, or for a repository outside a
limited token's workspaces, `422` when no workspace uses the repository. A finished
deploy never goes back to queued or in progress if reports arrive out of order.
Sending the same status again without a new description adds no step and keeps
the deploy's time.

## What people see

- **Run page:** a **Shipped** section after the activity: each PR, when it
  merged, and the latest deploy per environment with its steps ("Deploying
  14:00 → Deployed 14:02 (canary → 100%)") and links. The title shows
  "Deployed", "Deploy failed" or "Rolled back" next to the run status.
- **Plan:** **Live in production** once every PR of its latest hand-off is
  deployed to production; "Deploy failed" or "Rolled back" when that happens.
- **My work (Home), Needs you:** merged changes of yours that failed to deploy
  or were rolled back, until someone starts an investigation (looked back on for 30 days).
- **Runs:** "Deployed" and "Deploy failed or rolled back" filters.
- **Notifications:** whoever started the run gets a **Needs you**
  notification ("A change from your run failed to deploy or was rolled back"),
  in the inbox, on Slack and by email as their settings say (docs/notifications.md).
  The session also gets a message.
- **Usage → Deploys:** per repository, the success and rollback rates of agent
  PRs next to human PRs, for the month shown (production or all environments).

## Investigate with an agent

On a failed or rolled-back deploy, the run page offers **Investigate with an
agent** (needs "Start sessions" and "Write and revise plans"). It queues a
`plan` turn in the hand-off's session (or a new session), with the same model
and budget checks as any message, seeded with the PR, its merge commit
(`git show`), the deploy and log links, the deploy system's description and
the plan it implemented. All of it reaches the agent as untrusted data. The
deploy is marked investigated, so it leaves My work. The run ends in a proposed fix plan,
which people review and hand off as usual. It is recorded in the audit log as
"Deploy investigation started".

## Data

| Table | Purpose |
| --- | --- |
| `pull_requests` | PRs Gustwork opened (the review inbox's rows), with `merge_sha` once merged |
| `deployments` | Deploy reports, one row per deploy, with status history and when it was investigated |
| `runs.deploy_status` | What a run's deploys add up to: a failure or rollback anywhere wins |

## Not yet

- Matching deploys of a later commit that contains the merge, with GitHub's
  compare API (`GET /repos/{repo}/compare/{merge}...{deployed}`: status
  `ahead` or `identical` means the deploy contains it). Today only the exact
  merge commit, or `pr` in the API, matches.
- Pull requests that were already marked merged without a merge SHA, by a
  version before the review sync stored it, are not filled in. Name them with
  `pr` in the API.
