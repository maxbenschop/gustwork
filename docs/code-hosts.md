# Code hosts

Gustwork works on repositories on **GitHub** (github.com and GitHub Enterprise
Server), **GitLab** (gitlab.com and self-managed), **Bitbucket** (Cloud and
Data Center) or **Azure DevOps** (Azure DevOps Services and Azure DevOps
Server). An install has a default code host and may connect more (below).
Hosted Gustwork is GitHub only.

GitLab, Bitbucket and Azure DevOps are in **beta**: they pass the same tests as
GitHub ([below](#the-conformance-suite)), but only GitHub has had full runs
against the real service, so try them on a small repository first.

Everything Gustwork does on a code host goes through one port, `Forge` in
`packages/core/src/ports.ts`: opening draft changes, reading CI, fetching
failure logs, posting review comments, merging state. Code search and the
readiness report read through the same port and `CodeHost`. Each host is a
package (`packages/forge-github`, `packages/forge-gitlab`,
`packages/forge-bitbucket`, `packages/forge-azure-devops`) and every one passes
the same conformance suite (below).

Every adapter sends its requests through `retryingFetch`
(`packages/core/src/retry-fetch.ts`). A rate limit (429, or a 403 that says it
is one) is tried again up to 3 times with waits doubling from a second, and
never sooner than the host's `Retry-After` or rate limit reset asks. A 5xx or
a dropped connection is tried again for reads only: a write may have gone
through. A host that asks for more than a minute gets no retry, and the
caller sees its answer.

A session starts only when something connects its workspace's code host, in
`.env` or under Admin → Setup. Without one, the web app, Slack and the CLI
refuse before anything is created and say who can connect it.

## More than one code host

One install can connect GitHub, GitLab, Bitbucket and Azure DevOps side by
side (gustwork#212), one connection of each. Connect the first host from the
first step of **Admin → Setup**, then open **Connect another code host** under
it and pick the next one. Each workspace is on one host: the new-workspace
dialog asks which when there is more than one, and the workspace keeps it.
Runs, reviews, webhooks, readiness, evals and branch clean-up all use the
workspace's host, and its pages use that host's words ("merge request" for a
GitLab workspace).

- **The default host** is the one `GUSTWORK_CODE_HOST` names, else the one
  recorded as the default (`organizations.default_code_host`) while it is
  still configured, else the connection made first under Admin → Setup, else
  the one the environment configures. The worker records the default once a
  host is configured, so a host added later, in Admin → Setup or in `.env`
  (`GITHUB_TOKEN` beside a `GITLAB_TOKEN`, or GitLab connected in setup
  beside a `GITHUB_APP_ID`), connects beside the default and never takes its
  place. A workspace that names no host (`workspaces.code_host` is null) is
  on the default.
- **Existing workspaces stay where they are.** Once there is a second host,
  however it was added, every workspace that named none gets the current
  default stored on it (by the setup step that connects it, or by the worker
  within a minute of a change to `.env`), so a later change of the default
  moves nothing. A single-host install stores no host at all.
- **Add the second host after upgrading.** The default is recorded when the
  worker of this release first starts. Adding a host in `.env` in the same
  restart that upgrades lets the old order pick the default (GitHub's
  variables before GitLab's), and that pick is then recorded.
- **Webhooks** stay one route per host (`/api/webhooks/github`, `gitlab`,
  `bitbucket`, `azure-devops`). A delivery only reaches workspaces on its own
  host.
- **One repository path, one host.** Pull requests are still tracked per
  repository path and number, so a new workspace is refused when a workspace
  on another host already uses the same path (`acme/api` on GitHub and on
  GitLab). Tracking them per host needs a new unique index first, which
  takes two releases (docs/upgrading.md).
- **Code search** indexes every connected host. Admin → Code search shows
  each repository's host, and an agent's results name the host of each file
  and link to it there. A path found on two hosts is indexed once, on the
  host that found it first, unless a workspace on the other host uses it.
- **Lists that mix workspaces** (Insights, the review inbox, My work, the
  command palette) say "PRs and MRs" when the hosts use both words, and each
  row uses its own host's `#` or `!` and names its host. Insights adds a
  "By code host" table and export, and the API's `codeHosts`.
- **`gustwork doctor`** checks every connection and every host's webhook
  secret, and names each host. Owners hear about every credential that is
  about to expire.

Gitea is not supported yet. It is the next adapter on this port
(maxbenschop/gustwork#101).

## GitLab

### Connect

1. In GitLab, create an access token with the scopes `api` and
   `write_repository`, for an account with the **Maintainer** role. Which kind
   depends on your plan:
   - **Self-managed, or gitlab.com with Premium or Ultimate:** a
     [group access token](https://docs.gitlab.com/user/group/settings/group_access_tokens/),
     or a [project access token](https://docs.gitlab.com/user/project/settings/project_access_tokens/)
     for a single project. GitLab makes a bot user for it.
   - **gitlab.com on the Free plan**, which has neither: the token of a
     [service account](https://docs.gitlab.com/user/profile/service_accounts/).
     An owner of the top-level group creates the account under **Settings →
     Service accounts**, adds it to the group or project as a Maintainer, and
     generates its token on the same page, under **Manage access tokens**. It
     takes no seat.

   Gustwork works as that account: its merge requests and comments are the
   account's. Don't use a token of your own. It reaches everything you can, and
   Gustwork would take your review comments for its own and skip them.
2. In Gustwork, open **Admin → Setup**, choose **Connect GitLab instead** in the
   first step, and paste the token. For a self-managed GitLab, enter its
   address.

Or set it in `.env`, which wins over what setup stored:

```
GITLAB_TOKEN=glpat-...
GITLAB_URL=https://gitlab.example.com      # leave out for gitlab.com
GITLAB_WEBHOOK_SECRET=...                  # openssl rand -hex 32
```

With both GitHub and GitLab variables set, `GUSTWORK_CODE_HOST=gitlab` (or
`github`) says which one the install uses.

GitLab's access tokens always expire. `gustwork doctor` and Admin → System warn
two weeks ahead, and owners are reminded 30, 14 and 3 days ahead (see
[Credentials that expire](#credentials-that-expire)); replace the token by
connecting again.

### What the token is used for

- **Clone and push** go through the worker's git gateway, as on GitHub: the
  sandbox talks to `git.gustwork.internal`, the gateway adds the token, and a
  run can only reach its own repository and push its own branch. The token
  never enters a sandbox. Git LFS and submodules in other
  projects go the same way ("Submodules and Git LFS" in
  [blueprints.md](blueprints.md)).
- **Merge requests** are opened as drafts. CI status comes from the merge
  request's newest pipeline and from the pipelines and external statuses on its
  head commit ("Which checks count" below), and failure logs from the failed
  jobs' traces.
- **Reviews** are posted as one review: inline comments on the diff and a
  summary, published together, with "request changes" when the workspace asks
  for it. If GitLab can't place a comment on a line of the diff, the findings
  go in the summary instead, as on GitHub.

Unlike a GitHub App, GitLab has no short-lived, repository-scoped token to mint
per run: each access token GitLab creates is a new bot user. Gustwork therefore
uses the one token for every run, and relies on the gateway to scope each run
to its repository.

### Webhooks

GitLab's group webhooks need a paid tier, so Gustwork adds its own webhook to
each project when you create a workspace for it (and to the projects of
existing workspaces when you connect). That needs the Maintainer role, and an
address for Gustwork that GitLab can reach; with GitLab set up from the
environment it also needs `GITLAB_WEBHOOK_SECRET`. If it fails, the workspace still
works and its page says what is missing; connect GitLab again once that is
fixed, or add the webhook by hand under the project's **Settings → Webhooks**:

- URL: `<Gustwork's address>/api/webhooks/gitlab`
- Secret token: `GITLAB_WEBHOOK_SECRET` (when connected from setup, connect
  again to have Gustwork add it)
- Events: push, issues, comments, merge requests, deployments

GitLab does not sign deliveries. It sends the secret token in `X-Gitlab-Token`,
which Gustwork compares in constant time before reading the body. GitLab
refuses webhook addresses on the local network unless an administrator allows
them (**Admin → Settings → Network → Outbound requests**).

The webhook does what GitHub's does: merge request events start automatic
reviews, a labelled issue or a `/gustwork` comment by a Developer or above
starts work ([issue-trackers.md](issue-trackers.md)), pushes to the default
branch keep code search current, and merges and deployments follow a merge
request to its deploys ([deploys.md](deploys.md)).

Who may start work from an issue: adding the label to an existing issue needs
the Planner role on GitLab, so that event is trusted as it is. A Guest can set
labels while opening an issue, and anyone who sees an issue can comment, so for
those two Gustwork asks GitLab for the person's role first: Planner or above to
open an issue with the label, Developer or above for a `/gustwork` comment.

### Differences from GitHub

- Repositories are named by their full path, subgroups included:
  `group/subgroup/project`.
- A change's head is fetched from `refs/merge-requests/<n>/head`.
- "Skip bots" in automatic reviews recognises group and project access token
  bots by their user name. GitLab's webhook does not say whether another
  author is a bot.
- GitLab has no deployment state for a rollback: a rollback arrives as a new
  deployment of an older commit.
- The docs connector for Markdown folders in a repository is GitHub only.
- Whether a merge request conflicts with its target comes from `conflicts` and
  `mergeStatusEnum`, not `detailedMergeStatus`: the detailed status names only
  the first thing in the way, and on a draft that is "draft".
- Pages, buttons, run logs, stack notes and the text Gustwork posts on GitLab
  say "merge request" and "MR". A few places still say "pull request": the
  audit log's sentences, permission names, insights reports and CSV exports,
  the `api/v1` field names, and the instructions agents are given.

Tested against GitLab 19.6 (Community Edition, self-managed). On an older
server, run the conformance suite against it first.

## Bitbucket

Bitbucket Cloud (bitbucket.org) and Bitbucket Data Center (self-managed) are two
code host kinds, `bitbucket` and `bitbucket-dc`, in one package. Which one an
install uses follows from the address: none, or bitbucket.org, is Cloud;
anything else is Data Center.

### Connect

1. Create an access token.
   - **Cloud:** a [workspace access token](https://support.atlassian.com/bitbucket-cloud/docs/workspace-access-tokens/)
     (or a repository access token for a single repository) with the scopes
     `repository:write`, `pullrequest:write` and `webhook`. Add `account`, which
     only a workspace access token can have, if Gustwork should ask people for
     their review: without it Bitbucket doesn't say who is in the workspace.
   - **Data Center:** an HTTP access token with **repository admin**
     permission, on a project or repository, or a service account's personal
     token for several projects. Admin is needed to add webhooks.
2. In Gustwork, open **Admin → Setup**, choose **Connect Bitbucket instead** in
   the first step, and paste the token. For Cloud, enter the workspace the token
   is for: the part after `bitbucket.org/` in its address. For Data Center,
   enter the server's address.

Or set it in `.env`, which wins over what setup stored:

```
BITBUCKET_TOKEN=...
BITBUCKET_WORKSPACE=acme                       # Bitbucket Cloud: the workspace the token is for
BITBUCKET_URL=https://bitbucket.example.com    # Data Center: its address. Leave out for Bitbucket Cloud
BITBUCKET_WEBHOOK_SECRET=...                   # openssl rand -hex 32
BITBUCKET_TOKEN_EXPIRES_AT=2027-06-30          # optional, for expiry reminders
```

`GUSTWORK_CODE_HOST=bitbucket` picks Bitbucket when other hosts are configured
too; Cloud or Data Center then follows from `BITBUCKET_URL`.

Bitbucket Cloud lists repositories by workspace only: Atlassian
[removed the list](https://community.developer.atlassian.com/t/bitbucket-cloud-announcing-end-of-life-for-cross-workspace-apis-timeline-next-steps-and-instructions-for-connect-apps/99972)
of everything a token reaches in April 2026 (gustwork#392). A connection made
before Gustwork asked for the workspace keeps working: Gustwork then looks in the
Bitbucket workspaces of the repositories it already works in. Setup offers, and
code search indexes, everything the token can read there. That includes public
repositories; leave out the ones you don't want under **Admin → Code search**.

### What the token is used for

As on GitLab: clone and push go through the worker's git gateway, which adds
the token (Cloud: `x-token-auth`; Data Center: a bearer header), and a run can
only reach its own repository and push its own branch. The token never enters
a sandbox. Pull requests are opened as drafts. CI status comes from the head
commit's build statuses; on Cloud, failure logs come from Bitbucket Pipelines
steps. Reviews are posted as inline comments plus a summary, then "request
changes" when the workspace asks for it. Bitbucket has no atomic review: a
comment that doesn't land on the diff goes in the summary, and if posting
fails part way, the comments already posted are deleted again.

Neither edition lets Gustwork mint a short-lived, repository-scoped token per
run, so the one token is used for every run, as on GitLab.

### Webhooks

Gustwork adds its own webhook to each repository when you create a workspace
for it (and to existing workspaces' repositories when you connect). That needs
the `webhook` scope (Cloud) or admin access to the repository (Data Center), and
an address Bitbucket can reach; with Bitbucket set up from the environment it
also needs `BITBUCKET_WEBHOOK_SECRET`.
To add it by hand, under the repository's **Repository settings → Webhooks**:

- URL: `<Gustwork's address>/api/webhooks/bitbucket`
- Secret: `BITBUCKET_WEBHOOK_SECRET`
- Cloud events: repository push; pull request created, updated, merged, comment
  created
- Data Center events: repository push; pull request opened, source branch
  updated, merged, comment added

Both editions sign deliveries with the secret (`X-Hub-Signature`, HMAC-SHA256),
checked before the body is parsed. Pull request events start automatic
reviews, pushes keep code search current, and merges follow a pull request to
its deploys.

Bitbucket has no issues to start work from: Atlassian
[removed Bitbucket Cloud's issue tracker](https://developer.atlassian.com/cloud/bitbucket/changelog#CHANGE-3071)
in August 2026, on every plan (gustwork#394), and Data Center has none. Use Jira
or Linear ([issue-trackers.md](issue-trackers.md#linear-and-jira)).

### Differences from GitHub

- Repositories are `workspace/repository` on Cloud and `PROJECT/repository` on
  Data Center (a personal repository: `~user/repository`).
- A change's head is fetched from `refs/pull-requests/<n>/from` on Data Center.
  Bitbucket Cloud has no such ref: Gustwork fetches the pull request's source
  branch, so pull requests from forks can't be reviewed on Cloud.
- Cloud webhooks name commits by 12-character hashes; Gustwork asks Bitbucket
  for the full hash before using one.
- Cloud answers [1,000 requests an hour](https://support.atlassian.com/bitbucket-cloud/docs/api-request-limits/)
  about all repositories together (more for an access token on a paid plan with
  over 100 people). So Gustwork asks less often about an open pull request that
  nothing happens to: every minute for an hour, every 5 minutes for a day, then
  every 30 minutes, with one request each time while nothing changed
  (gustwork#393). A merge arrives by webhook at once. An approval on a pull
  request that was quiet for a day can take half an hour to show in the review
  inbox.
- A push payload doesn't say which branch is the default, so any push to a
  branch that isn't an agent's re-indexes code search. The indexer does nothing
  when the default branch hasn't moved.
- Data Center: a draft pull request marked ready without a new push is reviewed
  on its next push. There are no CI failure logs (build statuses only link out).
- Whether a pull request conflicts with its destination comes from its
  diffstat on Cloud (a file listed as "merge conflict") and from the merge
  check (`/merge`) on Data Center.
- Bitbucket deployments are not tracked yet; report deploys through
  `POST /api/v1/deployments` ([deploys.md](deploys.md)).
- The docs connector for Markdown folders in a repository is GitHub only.

Written against Bitbucket Cloud's API 2.0 and Data Center's REST API 1.0 (8.x
and 9.x). It passes the conformance suite against the stand-ins; run it against
your Bitbucket (below) before relying on it.

## Azure DevOps

### Connect

Gustwork signs in to Azure DevOps with one of:

- **A service principal** (recommended): a Microsoft Entra app registration with
  a client secret. Gustwork asks Entra for a token that lasts about an hour and
  renews it; nothing long-lived is sent to Azure DevOps.
- **A managed identity**: the identity of the Azure VM, AKS pod, Container App
  or App Service the worker and web app run on. Short-lived tokens again, and no
  secret to keep. For a user-assigned identity, give its client id.
- **A personal access token**: for Azure DevOps Server, or when neither of the
  above is possible. Scopes: Code (read, write & manage), Build (read), Work
  Items (read & write), Identity (read) and Project and Team (read). Gustwork
  works as the token's owner, so use a dedicated account.

Add the service principal or managed identity to the organization
(**Organization settings → Users**, Basic access), and to each project's
**Contributors** group. Creating the service hooks needs **Project
Administrators** (or "Edit subscriptions" on the project).

Then open **Admin → Setup**, choose **Connect Azure DevOps instead** in the
first step, pick how Gustwork signs in, and enter the organization. For Azure
DevOps Server, enter its address too (`https://ado.example.com/tfs`) and use the
collection as the organization.

Or set it in `.env`, which wins over what setup stored:

```
AZURE_DEVOPS_ORG=acme                        # or the collection, on a server
AZURE_DEVOPS_URL=https://ado.example.com/tfs # leave out for dev.azure.com
# one of:
AZURE_DEVOPS_TENANT_ID=... AZURE_DEVOPS_CLIENT_ID=... AZURE_DEVOPS_CLIENT_SECRET=...
AZURE_DEVOPS_MANAGED_IDENTITY=1              # AZURE_DEVOPS_CLIENT_ID for a user-assigned one
AZURE_DEVOPS_TOKEN=...                       # a personal access token
AZURE_DEVOPS_WEBHOOK_SECRET=...              # openssl rand -hex 32
AZURE_DEVOPS_SECRET_EXPIRES_AT=2027-06-30    # optional: when the client secret or token expires
```

`AZURE_AUTHORITY_HOST` changes Entra's address for national clouds. With
GitHub or GitLab variables set too, `GUSTWORK_CODE_HOST=azure-devops` says which
host the install uses.

### What the identity is used for

- **Clone and push** go through the worker's git gateway, as on GitHub: the
  sandbox talks to `git.gustwork.internal/<org>/<project>/<repo>`, the gateway
  adds a fresh token, and a run can only reach its own repository and push its
  own branch.
- **Pull requests** are opened as drafts. CI status comes from the head commit's
  statuses, the latest Azure Pipelines build of each pipeline for that commit,
  and the pull request's own statuses. Builds and the pull request are looked up
  by the run's branch, so a project with thousands of builds or hundreds of open
  pull requests reads the same. Failure logs are the tails of the failed tasks'
  logs.
- **Build validation** builds a trial merge of the pull request, not its head
  commit. Gustwork goes by the head commit that build names
  ([`System.PullRequest.SourceCommitId`](https://learn.microsoft.com/en-us/azure/devops/pipelines/build/variables)),
  so the result for an older commit never counts for a newer one
  (gustwork#395). When the same pipeline also builds the branch, the validation
  decides, as it does for Azure DevOps.
- **Drafts and build validation**: Azure DevOps doesn't run build validation
  policies for a draft pull request. If that policy is a repository's only CI,
  nothing reports on a draft: after three minutes the run stops as "needs you"
  and says so, instead of waiting for the CI timeout. Either give the pipeline a
  CI trigger for the run's branches, or set `draft: false` on the blueprint's
  `open_pr` step so the pull request is opened ready for review. Pull requests
  of a stack are always drafts.
  A policy that is queued by hand only doesn't count: publishing wouldn't start
  it either. When every policy on the branch has a path filter, the message
  names the paths and says a build runs only if the change touches them.
- **Reviews** are one thread per inline comment on the latest iteration, plus a
  summary thread. "Request changes" sets Gustwork's vote to *Waiting for
  author*. If a comment can't be placed on a changed file, the findings go in
  the summary, as on GitHub. If posting fails halfway, the threads already
  posted are deleted.
- **Work items** (Azure Boards) are the issue tracker: Gustwork comments on them
  as it does on GitHub issues.

### Service hooks

Gustwork adds its service hook subscriptions to each repository's project when
you create a workspace for it (and for existing workspaces when you connect):
pull request created and updated, and code pushed, for the repository; work
item created, updated (tags only) and commented, for the project. If that
fails, the workspace page says why. To add them by hand, under **Project
settings → Service hooks → Web Hooks**:

- URL: `<Gustwork's address>/api/webhooks/azure-devops`
- Basic authentication: user `gustwork`, password `AZURE_DEVOPS_WEBHOOK_SECRET`
- Resource details to send: **All**

Azure DevOps doesn't sign deliveries. Gustwork compares the basic
authentication password in constant time before reading the body.

The service hooks do what GitHub's webhook does: pull request events start
automatic reviews, a work item tagged `gustwork` (or `gustwork:flaky`) or a
`/gustwork plan|implement|fix|fix-flaky` comment starts work, pushes to the default
branch keep code search current, and completed pull requests are matched to the
runs that opened them.

Who may start work from a work item: a Stakeholder or Reader can tag and comment
on work items, so for every work item event Gustwork asks Azure DevOps who made
that revision, and starts work only for an active member (directly or through
other groups) of the project's **Contributors** or **Project Administrators**.
Never for its own identity.

A work item belongs to a project, not a repository: the work starts in the
project's workspace. With several workspaces in one project, it goes to the one
whose repository is named like the project; without one, nothing starts and the
service hook's history says why.

### Supported releases

Azure DevOps Services, and **Azure DevOps Server 2020 or newer**. Gustwork asks
for REST API 7.1 (Services, Server 2022.1); a server that answers it is too new
is asked for the newest version it names instead: 7.0 on Server 2022, 6.0 on
Server 2020. Azure DevOps Server 2019 and Team Foundation Server stop at 5.x
and are refused with a message that says so. Pull request statuses are a
preview resource in 6.0, so on Server 2020 they are asked for as
`6.0-preview.1`. On a server older than 2022.1, work item comments are posted
as plain text.

### Differences from GitHub

- Repositories are named `organization/project/repository`. Names with spaces
  (or other characters git paths can't carry plainly) are not supported yet;
  rename them, or they don't appear in setup.
- Azure DevOps keeps no head ref for a pull request, only
  `refs/pull/<n>/merge`, a merge into the target branch whose second parent is
  the head. Azure DevOps writes it some time after each push and not at all
  while the pull request conflicts, so Gustwork doesn't trust it: a review
  fetches the commit it was queued for (or the head Azure DevOps reports) by its
  id and checks that out, and fails rather than review another commit. The merge
  ref goes away when the pull request completes; a restack then fetches the
  head by its id too.
- Organizations still on `https://<org>.visualstudio.com` addresses send
  service hooks with those addresses; Gustwork reads them as
  `https://dev.azure.com/<org>`.
- Azure DevOps has no line counts or raw diff for a pull request: Gustwork
  computes the diff itself from the files at both ends (up to 300 files and 1 MB
  each).
- An update delivery doesn't say what changed or what the head was before, so
  each one is treated as a new push; the automatic review skips a head it has
  already reviewed, and reviews the whole change otherwise.
- "Skip bots" recognises the build service and service principals.
- No deployments: Azure Pipelines environments aren't read, so the deploys
  pages stay empty.
- The docs connector for Markdown folders in a repository is GitHub only.

Not yet run against a real organization: the adapter is tested against the
stand-in below. Run the conformance suite against your organization before
relying on it.

## Credentials that expire

GitHub gets a short-lived token per run. GitLab, Bitbucket and Azure DevOps
with a personal access token or client secret use one long-lived credential
for every repository, and when it expires every run, review and webhook setup
fails at once (gustwork#209). So Gustwork keeps its expiry date:

| Host | Where the date comes from |
| --- | --- |
| GitLab | GitLab, when the token is connected (`GITLAB_TOKEN_EXPIRES_AT`, or GitLab itself, for a token in `.env`) |
| Bitbucket | **Expires on** when connecting: neither edition tells Gustwork (`BITBUCKET_TOKEN_EXPIRES_AT` in `.env`) |
| Azure DevOps | **Secret expires on** / **Token expires on** when connecting (`AZURE_DEVOPS_SECRET_EXPIRES_AT` in `.env`). A managed identity has nothing to expire |

Azure DevOps only lists personal access tokens to a Microsoft Entra sign-in,
and Entra only shows a client secret's end date to an app with directory read
permission, which Gustwork's identity normally doesn't have, so the date is
entered rather than read.

With a date known:

- `gustwork doctor` and Admin → System warn from 14 days ahead.
- Owners get a notification (inbox, then email and Slack per their settings,
  event "The code host's access token or secret is about to expire") 30, 14 and
  3 days ahead. The worker checks hourly with the doctor; each level is sent
  once per credential, and a new credential (a new date) starts over. A
  credential first seen 10 days out sends the 14-day reminder only. Nothing is
  sent until the first workspace exists, since nothing can fail before then.
- Owners see a banner on every page from 30 days ahead. It can be dismissed
  until the next level, and stays once the credential has run out.

Replace the credential by connecting again under Admin → Setup with the new
one and its date (or update the variables in `.env`).

Not yet: several connections to one host, each scoped to a GitLab group,
Bitbucket project or Azure DevOps project (HALL-128). An install still uses one
credential per host, and so one Bitbucket Cloud workspace. The database already
stores a scope for each connection (migration 0070, see
[upgrading.md](upgrading.md#code-host-connection-scopes-migration-0070)). For
Bitbucket Cloud that is the workspace; the next release reads it for the others.

## Review comments the agent addresses

A comment `/gustwork fix [notes]` on a pull request an agent opened sends the
agent back to it ("Review feedback" in [architecture.md](architecture.md)). The
comment counts only from someone who may push to the repository, and each host
is asked before anything starts:

| Host | Who may | How it is checked |
| --- | --- | --- |
| GitHub | Write, maintain or admin on the repository | The collaborator permission API |
| GitLab | Developer, Maintainer or Owner | The project member's access level |
| Bitbucket Cloud | Nobody | It can't be: an [access token](https://developer.atlassian.com/cloud/bitbucket/oauth-2/) may not read anyone's permissions, whatever its scopes (gustwork#393). Use **Address feedback** in Gustwork, on the pull request's step |
| Bitbucket Data Center | `REPO_WRITE` or more, by any route | The users-with-permission listing; needs a token that may administer the repository |
| Azure DevOps | Contributors or Project Administrators of the project | Group membership of the comment's author, after reading the comment back |

Gustwork answers the comment where it was written:

| When | GitHub, GitLab | Bitbucket, Azure DevOps |
| --- | --- | --- |
| The run starts | 👀 on the comment | A short reply with the session's link |
| It waits behind another turn | A reply that says so | The same |
| It isn't started (no push access, the round limit, a busy stack) | A reply that says why | The same |
| The run ends | A reply with the commit and the agent's one-line summary, or a link to the session when it needs a person | The same |

Someone without push access is told once a day per pull request, as is everyone
on Bitbucket Cloud. Where the host refuses the reaction, the comment gets the
short reply. On GitHub this needs
only the App's "Pull requests" permission.

A bot's comment (Gustwork's own included) never counts. On GitHub and GitLab
the comment events were already subscribed. Bitbucket (`pullrequest:comment_created`,
`pr:comment:added`) and Azure DevOps (the pull request comment service hook) gain
an event: webhooks registered before this release get it the next time the
workspace's webhook is set up again. Review threads are read with the
credentials the worker already has; on GitHub that is one GraphQL request for
the line threads (their resolved state is not in the REST API), with review
summaries and conversation comments read over REST and answered by a comment
that names the one it answers.

The GitLab, Bitbucket and Azure DevOps sides of this were written from the
hosts' documented APIs and pass the conformance suite against the stand-ins;
they have not been run against the real hosts yet.

## Marking a change ready for review

Agents open every change of a stack as a draft, and a draft is nobody's to
review: GitHub doesn't ask the code owners, GitLab won't merge it, and review
queues filter it out. Gustwork can take a change out of draft (gustwork#204)
without anyone opening the code host:

- **By hand.** "Mark ready for review" on a step of the stack (run page) and in
  the review inbox's panel, for people with "Hand off to agents". It marks that
  one change ready; the others of its stack stay drafts. The web app notes who
  asked on the change and queues the request (`gustwork-pr-ready`); the worker
  does it on the host, so a host that refuses shows its reason next to the
  button.
- **By the run.** Workspace settings, **Ready for review**: "Mark ready when CI
  passes and Gustwork's review has no blocking findings", off by default. A run
  then marks a change it pushed ready once both hold, in that run. A change that
  CI didn't check ("Don't wait for CI", no CI, no workflow that runs for it, or
  every check skipped) or left failing, that Gustwork didn't review, whose review
  is incomplete (a reviewer whose answer was cut off, empty or not in the
  expected format has given no verdict), or that has a blocking finding stays a
  draft, and the run's log says why. That includes every change of a repository
  whose workflows leave out drafts: mark it ready by hand, or let them run for
  drafts too. A host that refuses doesn't fail the run. With "Fix blocking
  findings once before asking for review" on, the agent first gets one attempt at
  the blocking findings, and what is left after it counts here. See "Fixing
  blocking findings once" in [blueprints.md](blueprints.md).

Either way the audit log gets one `pull_request.marked_ready` event, under the
person who pressed the button or under the system for a run, and the reviewers
Gustwork was told to ask (the repository's configured reviewers, or else the
code owners) are requested on the host, on top of whoever the host asks itself.
Gustwork never merges.

How each host does it (`Forge.setDraft`):

| Host | Ready for review is |
| --- | --- |
| GitHub | GraphQL's `markPullRequestReadyForReview` (REST can't change it), which is what makes GitHub request the code owners. Needs the App's existing pull requests write permission. |
| GitLab | The title without its `Draft:` prefix (also `[Draft]` and `(Draft)`). The rest of the title is kept. |
| Bitbucket Cloud | `draft: false` on the pull request, sent with its title, description and reviewers, which an update would otherwise drop. |
| Bitbucket Data Center | The same, with the pull request's version. Before 8.18 there are no drafts: every pull request is ready already, so there is nothing to mark. |
| Azure DevOps | `isDraft: false` ("Publish"). This also starts a branch's build validation policy, which doesn't run for drafts. |

Marking a change ready that already is ready is not an error on any of them.
The review inbox and the stack learn a change's draft state from the worker's
sync, within a minute of someone marking it ready on the host itself.

## Restacking where force-pushes are forbidden

When a pull request of a stack merges, Gustwork moves the open ones above it onto the branch it
merged into. A workspace chooses how, under **Restacking** in its settings:

- **Rebase and force-push** (the default). Each pull request's own commits are replayed onto the
  new base and pushed with `--force-with-lease`. The history stays a straight line. The branch is
  rewritten, which can mark earlier review comments outdated and, depending on the host's
  settings, dismiss approvals; the restack step logs a warning before it rewrites a pull request a
  person already reviewed.
- **Merge the new base in.** The new base is merged into each pull request's branch and pushed as
  an ordinary fast-forward. Nothing is rewritten, so it works under a GitHub ruleset, a GitLab
  protected-branch wildcard, a Bitbucket branch permission or an Azure DevOps policy that forbids
  force-pushes on every branch. Each pull request still shows only its own changes: the commits
  the merged one brought in are part of the base now. The cost is one merge commit per restack on
  each branch. A pull request closed by hand whose changes are to be dropped gets one more commit
  that takes them out, since a merge can't remove commits. After a squash or rebase merge the new
  base holds the merged pull request's changes as commits of its own, so the merge starts from the
  merged pull request's old head (the commits a rebase restack would drop) instead of from where
  the branch left the base. A pull request that builds on lines the one below it added then merges
  cleanly; a commit that landed on the one below after this branch was cut still conflicts when
  it touches the same lines.

Either way a pull request is pointed at its new base before its branch is pushed. A workflow with
`on: pull_request: branches: [main]` goes by the base the pull request has when the push arrives, and
GitHub starts none for a new base alone. Until the push arrives, a moment later, the pull request
shows the commits below it as well. When the push fails, the old base is put back.

When a host refuses the force-push of a rebase restack, the step stops with **Needs you** and says
which branch was refused, the host's own words, and the two ways out: switch the workspace to merge
restacks, or allow force-pushes on the agent branch prefix (`gustwork/` unless the branch pattern
says otherwise). "Retry step" then restacks in the workspace's current mode. The same on all four
hosts. The refusals recognised (`FORCE_PUSH_REFUSALS` in `packages/core/src/stack.ts`) come from
the hosts' documentation and error reports; they were not checked against each live host. A hook
or branch rule that declines the push for another reason and says so (a file too large, a commit
message rule, a required check) is not taken for a refused force-push: the step fails with the
host's output.

## Branches and drafts of runs that ended

A run that failed or was cancelled leaves its `gustwork/...` branches, and the
draft changes on them, on the code host. The branch of one that failed can hold
its agent's unfinished work ([When a run fails](blueprints.md#when-a-run-fails)).
Every night (03:15 UTC,
`GUSTWORK_BRANCH_CLEANUP_CRON`; `off` turns it off) the worker looks at the
runs that ended that way more than 14 days ago and that no newer run continued
on the same branch. A branch is only looked at when every run that worked on it
ended that way: a run that failed while addressing feedback on the change of a
run that succeeded leaves that change and its branch alone. A run that stopped
with a question only counts while nobody has answered or retried it. For each
it:

- closes the draft changes Gustwork opened that nobody touched, with a comment
  saying why;
- deletes the run's branches that are not the head of an open change;
- records one `run.branches_cleaned` event in the audit log with the changes it
  closed, the branches it deleted and what it kept and why.

It never closes a change somebody took over, and never deletes its branch. A
change counts as taken over once it is no longer a draft or somebody reviewed
it. It also keeps a change Gustwork did not open, every step of a stack below
one that is kept (the kept one is built on them), and the branch of a merged
change, which the host's own "delete head branch" setting decides about. A
push to a draft does not count as taking it over: mark it ready, or continue
the run.

`GUSTWORK_BRANCH_CLEANUP_DAYS` sets the grace period for the install (1 to
365; `never` leaves everything on the host). An organization's own period,
`organizations.branch_cleanup_days`, wins over it (0 is never); there is no
settings page for it yet. The first sweep after an upgrade covers every older
failed or cancelled run, 200 runs per organization a night.

A stack step that needed no changes is never pushed, so it leaves no branch.

## Which checks count

Real repositories run checks that don't block a merge: a coverage report, a preview deploy, a
scanner that is often red. A run waits for and fixes the checks that do (gustwork#210). The CI
loop asks the host about the branch the change merges into, and each check comes back marked
required or not where the host can say:

| Host | Required checks come from | Not read |
| --- | --- | --- |
| GitHub | The branch's rulesets (`GET /repos/{repo}/rules/branches/{branch}`) and its classic branch protection (the `protection` of `GET /repos/{repo}/branches/{branch}`), together. Both need only read access to the repository. Check runs and commit statuses are matched by name. | Whether a ruleset pins a check to one app. |
| Bitbucket Data Center | The repository's required builds (7.14 and later) whose branch condition covers the target branch: every branch, a branch by name, or a pattern. A build is matched by its key or its plan's key. A condition that exempts the source branch is left out. | Conditions that go by the branching model ("any release branch"). |
| Azure DevOps | Build validation policies and status policies on the target branch that are enabled and required, not optional. A build is matched by its pipeline, a status by its genre and name. On a published pull request only the validation itself will do: a build of the branch by the same pipeline doesn't stand in for it. Policies for the exact branch, a branch prefix and "the default branch of every repository" are all read. | Other policy types (reviewers, comment resolution): they aren't checks. |
| GitLab | Nothing: GitLab has no list of required checks per branch. Every job of the merge request's newest pipeline counts, as do the pipelines and external statuses on its head commit. Jobs with `allow_failure` count as passed and manual jobs are left out, as in GitLab's own pipeline status; for the ones that stop a pipeline, see [Pipelines on GitLab](#pipelines-on-gitlab). | The jobs of a child pipeline: the job that started it stands for them. |
| Bitbucket Cloud | Nothing: its merge checks count builds ("at least 2 passed builds") without naming any. | |

The rules are the same everywhere (`judgeCi` in `packages/core/src/ci.ts`):

- When the branch names required checks, only those decide: a failing optional check doesn't
  fail the change, and one that never finishes doesn't hold it. When the branch requires nothing,
  the host can't say, or the rules can't be read (no permission, an older server), every check
  counts, as it always did.
- A check on the workspace's or the repository's ignore list (`ci.ignoreChecks`, see
  [blueprints.md](blueprints.md#workspace-ci-settings)) never counts, required or not. That is the
  lever on GitLab and Bitbucket Cloud, and for a required check that waits on a person.
- A required check that hasn't reported yet is waited for, so an optional check that reports
  first is never taken for all of CI. If every other check that counts has passed and nothing
  reports for it within 10 minutes, the run goes on without it and says so: a workflow that
  skips drafts or runs for some paths only never reports for this commit, and waiting would end
  at the CI timeout. On GitHub it keeps waiting while a workflow is still running, because a job
  that waits for others (`needs:`) is only listed once those are done. Azure DevOps build
  validation that is queued by hand, limited to some paths, or targets a draft pull request is not
  waited for at all.
- When none of the required checks reports for the commit (the only one never came within those
  10 minutes, counted from the first other check reporting, or Azure DevOps won't start it),
  every check that did report counts, as on a branch that requires nothing: they are all there
  is to judge the commit by, and a run doesn't call CI passed with no check behind it. A failing
  optional check is then sent to the agent; put it on the ignore list to keep it out. The same
  goes when every required check is on the ignore list: the optional checks decide.
- When checks have reported and every one of them is on the ignore list, nothing is left to
  judge by. The run gives a check that counts 10 minutes to turn up (none when it already
  waited that long for a required check), then moves on with the change marked not checked by
  CI, rather than waiting out the CI timeout. A repository with no CI config still moves on
  after 3 minutes.
- A workflow that only adds a label or posts a comment is a check like any other. In a repository whose
  tests don't run on a pull request, it can then be the only one, and CI counts as passed. Put its
  name on the ignore list.
- Nothing is cached: branch rules are read on every poll, so a rule changed while CI runs takes
  effect at once. A passing error reading them (a rate limit, a bad gateway) fails that poll,
  which is tried again, rather than flipping the verdict.

What was left out, and why, is in the step log and on the run page.

### Pipelines on GitLab

GitLab lists jobs per commit, and a merge request's pipeline need not have run on its head commit. A
[merged results pipeline](https://docs.gitlab.com/ci/pipelines/merged_results_pipelines/) runs on the
merge of the head into the target branch, and the pipeline of a merge request from a fork can be in the
fork. So Gustwork asks for the merge request's newest pipeline and reads its jobs where it ran, once that
pipeline is about the head being judged. Until then, or when the token can't see the fork, only what is
on the head commit counts. A merge train's pipeline is passed over: it also tests the changes ahead of
this one.

A manual job is [optional or blocking](https://docs.gitlab.com/ci/jobs/job_control/#types-of-manual-jobs).
Nobody has to start an optional one, so it never counts. A blocking one (`allow_failure: false`, the
default under `rules`) stops its pipeline until a person starts it, and the jobs after it wait too. A run
doesn't wait for that person:

- Where a merge needs a passing pipeline ("Pipelines must succeed", on the project or its group), the
  manual job and the jobs behind it are required checks that haven't reported. The run gives them 10
  minutes, then goes on and says that the merge request can't merge without them.
- Elsewhere they are left out. The run names the jobs that never got their turn, so that nobody takes
  them for passed.
- When every job waits for a person, nothing tested the change, and it is marked not checked by CI.

The same goes for a job that starts a child pipeline with `strategy: mirror`. With the older `strategy:
depend`, GitLab [says that job is running](https://docs.gitlab.com/ci/yaml/#triggerstrategy) while the
child waits for a person, so the run waits too: use `mirror` (GitLab 18.2 and later), or put the job on
the ignore list.

### When CI didn't test the change

CI can end without having tested a commit. The run then goes on and says "Not checked by CI", never
"passed", in its log, on the run page and under the pull request's step in a stack:

- **No workflow or pipeline ran.** On GitHub, a workflow with `on: pull_request: branches: [main]` leaves out every
  pull request of a stack but the first; others leave some out by path or event. Gustwork asks GitHub
  which workflow runs the commit has. When it has none and nothing else reported either, the run
  moves on after 3 minutes, or after 10 when the base branch requires a check, and then also says
  that the pull request can't merge without it. A workflow that did start is waited for up to the CI
  timeout, however long it queues for a runner. GitHub can only speak for its own CI: when the
  repository has another system's config too (CircleCI, a Jenkinsfile), the run gives that system
  20 minutes to report anything. When it doesn't, it is most likely not connected, and the run moves on.
  GitLab works the same way: when the `rules` in `.gitlab-ci.yml` leave a merge request out, as those
  that only run for `main` do with the later ones of a stack, or a commit says `[skip ci]`, GitLab has
  no pipeline to show, and the run moves on after 3 minutes.
- **Every check that counts was skipped.** GitHub lets a skipped or neutral check pass, so that it
  doesn't hold up a merge, but nothing was tested: jobs with `if: !github.event.pull_request.draft`
  end like this on every draft. On GitLab it is a pipeline whose jobs were all skipped, or all wait for
  someone to start one. On Azure DevOps it is a status that says "not applicable". The run gives another
  check 3 minutes to turn up, then moves on.
  When only some of the checks were skipped, the others decide.

A mistake in `.gitlab-ci.yml` is a failure, not a pipeline that didn't run: the agent gets GitLab's
message and fixes it like any other failed check. On GitHub, a workflow that ended before it had a job
is one too when no other check reported. When GitHub holds the workflow runs back until a maintainer
approves them, the run stops after 3 minutes and asks for that.

GitHub's workflow runs also say which of a commit's check runs still stand:

- When an event started a workflow more than once for a commit (another label, a new title), each of
  its jobs counts once: as it is in the newest run that didn't skip it. Jobs that were cancelled
  because a newer run took over (`cancel-in-progress`) are not failures.
- When someone pushes to the branch and CI stops working on the commit before it, the run takes in the
  new commit and waits for CI on that one.
- A workflow that is unfinished while none of its listed jobs is (between two jobs, or held back by
  `concurrency`) is waited for under the workflow's own name. That name can go on the ignore list.

This needs the GitHub App's **Actions: read** permission. Without it a run goes by the check runs
alone: it can't tell a workflow that leaves the pull request out from one that is slow to start, so it
waits until the CI timeout.

## The conformance suite

`packages/forge-conformance` holds the checks every forge must pass: opening
and finding changes, drafts, CI states, failure logs, reading and posting
reviews, inline comments, diffs, files, restacking, merge state and whether a
change conflicts with its base. It also holds what real teams run into:

- the repository's default branch is named (`defaultBranch`), branches are
  suggested for what was typed, slashes included (`branches`), and the head of
  a branch that isn't there is refused: together they let a form propose
  `master` for a `master` repository and call a typo a typo before a run
  fails at clone (gustwork#207);
- a change opened as a draft is a draft on the host, and one opened ready is not;
- a draft marked ready (`draft-state`) is ready on the host and through the
  port, under the title it was opened with, while the draft next to it stays a
  draft; marking it ready twice fails nothing, and a ready change can be made a
  draft again;
- checks on an ignore list are left out of the verdict, failed or still running, and an ignored
  check that reports first is not taken for all of CI; where the host names a branch's required
  checks (`required-checks`), only those decide, a required check that hasn't reported is
  waited for by name, and a branch that requires nothing counts every check (gustwork#210);
- a second change for branches that already have an open one is refused as
  `PullRequestExists`, and the first stays as it was. The engine then goes on
  with the open one;
- a commit with 130 checks has all of them counted, the failing one on the
  second page included;
- a failing status from CI outside the host's own checks fails CI;
- a change that conflicts with its base says so;
- a closed change that somebody opened again is open, and is found by its branch;
- a deleted branch is gone, deleting it again says it was not there, and a
  repository that can't be reached is `RepoUnreachable`;
- a 429 with `Retry-After` is waited out and the request sent again, for reads
  and writes;
- the review threads people started are read and answered (`review threads by
  people`): a thread on a line and a general comment are listed, Gustwork's own
  are not, a reply lands in the thread as Gustwork and leaves it unresolved, and
  a resolved thread is reported as such;
- Gustwork's own findings are read back and resolved (`its own findings`, the
  `resolve-thread` check): with `own`, only the line threads Gustwork started are
  listed, a reply lands in one, and `resolveThread` resolves it while the threads
  people started stay as they are.

Each adapter runs it against an in-memory stand-in of its host on every `pnpm test`:

```
pnpm --filter @gustwork/forge-github test
pnpm --filter @gustwork/forge-gitlab test
pnpm --filter @gustwork/forge-bitbucket test
pnpm --filter @gustwork/forge-azure-devops test
```

The GitLab adapter also runs it against a real GitLab, when asked. It creates
and deletes a group, so use a throwaway server:

```
docker run -d --name gitlab -p 127.0.0.1:8929:80 --shm-size 256m gitlab/gitlab-ce:latest
# wait until http://127.0.0.1:8929 answers, then create an administrator token with the api scope
GUSTWORK_CONFORMANCE=gitlab GITLAB_CONFORMANCE_URL=http://127.0.0.1:8929 \
GITLAB_CONFORMANCE_TOKEN=<token> pnpm --filter @gustwork/forge-gitlab test
```

The Bitbucket adapter runs it against a real Bitbucket when asked. On Cloud it
creates and deletes a repository in the workspace; `BITBUCKET_CONFORMANCE_TOKEN`
is a workspace access token (the forge under test) and
`BITBUCKET_CONFORMANCE_ADMIN_TOKEN` a person's API token that plays the reviewer.
On Data Center it creates and deletes a project, with a system administrator's
HTTP access token:

```
GUSTWORK_CONFORMANCE=bitbucket BITBUCKET_CONFORMANCE_WORKSPACE=<workspace> \
BITBUCKET_CONFORMANCE_TOKEN=<token> BITBUCKET_CONFORMANCE_ADMIN_TOKEN=<token> \
pnpm --filter @gustwork/forge-bitbucket test

docker run -d --name bitbucket -p 127.0.0.1:7990:7990 atlassian/bitbucket   # needs a (trial) licence
GUSTWORK_CONFORMANCE=bitbucket-dc BITBUCKET_DC_CONFORMANCE_URL=http://127.0.0.1:7990 \
BITBUCKET_DC_CONFORMANCE_TOKEN=<token> pnpm --filter @gustwork/forge-bitbucket test
```

A host that lacks a capability skips its check by name (`skip`), and the reason
goes here:

| Host | Skips | Why |
| --- | --- | --- |
| Bitbucket Cloud | `change-ref` | It serves no ref for a pull request's head over git. The adapter names the source branch instead. |
| Bitbucket Cloud | `reopen` | A declined pull request can't be opened again there; people open a new one. |
| Bitbucket Cloud, Bitbucket Data Center | `labels` | Neither has labels on pull requests. The adapter opens the pull request without them and says so. |
| GitLab | `required-checks` | It has no list of required checks per branch; a pipeline's own rules (`allow_failure`, manual jobs) say what blocks it, and the adapter goes by those. |
| Bitbucket Cloud | `required-checks` | Its merge checks count builds without naming any. |
| Bitbucket Data Center | `resolve-thread` | Resolving a thread needs Data Center 8.9, and Gustwork supports older servers. A finding a later push fixed gets Gustwork's reply and stays open for a person to resolve. |
| Bitbucket Cloud, Bitbucket Data Center, Azure DevOps | `fork-head` | The adapters can't open a pull request from a branch in a fork yet (`forks` is unset), so a workspace there can't push to a fork. GitHub and GitLab can. |
| Bitbucket Data Center before 8.18 | `draft`, `draft-state` | It has no draft pull requests. The adapter opens a ready one instead, and has nothing to mark ready. Pass `skip: ["draft", "draft-state"]` when you run the suite against such a server. |

Some cases need something only some worlds can do, and are skipped without it:

- External commit statuses exist only on GitHub. On the other hosts every CI
  system reports through the one status API the CI cases already cover.
- The rate limit case needs a host that refuses on request, so it runs against
  the stand-ins only (`rateLimited` in `packages/forge-conformance`).
- A world without `isDraft` or `reopen` skips those cases. The stand-ins and the
  GitLab, Bitbucket and Azure DevOps worlds for real hosts have them.
- The required-checks case needs a world that can set a branch's required checks
  (`requireChecks`). The stand-ins for GitHub, Bitbucket Data Center and Azure DevOps can; the
  worlds for real hosts can't yet, so against a real host it is skipped.
- The fork case (`fork-head`) needs a world with a `fork`. The stand-ins for GitHub and GitLab
  have one; it has not been run against a real host.
- The label case needs a world with `labels`, and the reviewer cases one with
  `reviewers` and a `person` to ask. The stand-ins have all three. Of the worlds
  for real hosts, GitLab has all three and Azure DevOps has `labels`; the
  reviewer cases have not been run against a real Azure DevOps or Bitbucket.

Bitbucket Cloud's API reference doesn't say that it refuses a second pull request
for the same branches, so that adapter looks for an open one before it opens.
The other hosts refuse, and their adapters read the refusal.

The Azure DevOps adapter runs it against a real organization the same way. It
creates and deletes a repository in an existing project, so use a test project:

```
GUSTWORK_CONFORMANCE=azure-devops AZURE_DEVOPS_CONFORMANCE_ORG=<org> \
AZURE_DEVOPS_CONFORMANCE_PROJECT=<project> AZURE_DEVOPS_CONFORMANCE_TOKEN=<pat> \
AZURE_DEVOPS_CONFORMANCE_REVIEWER_TOKEN=<second account's pat> \
pnpm --filter @gustwork/forge-azure-devops test
```

A new host is a new package that implements `Forge` (and `CodeHost`,
`IssueTracker` and `ForgeInsights` where it can), a stand-in for its API, and a
test that calls `forgeConformance`. Add its kind to `CODE_HOST_KINDS` in
`packages/core/src/code-host.ts`, which also holds its words ("merge request"),
its web addresses and its change ref.
