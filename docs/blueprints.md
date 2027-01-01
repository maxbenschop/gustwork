# Writing blueprints

A blueprint is a YAML file. The built-in ones live in `blueprints/` on the
Gustwork server; teams keep their own in their repository (see
[Team blueprints](#team-blueprints-in-your-repository)). Steps run in order; any failure
stops the run. Agent steps call a coding agent; every other step is
deterministic and never calls a model.

```yaml
name: upgrade-dependency
use: implement
owner: platform # optional: the team that maintains it, shown in the UI
description: Bump one dependency and fix what breaks.
steps:
  - { id: sandbox, kind: provision }
  - { id: checkout, kind: clone, createBranch: true }
  - { id: bump, kind: run, cmd: "npm install {{instructions}}@latest" }
  - { id: fix, kind: agent, prompt: "@agents/implement.md" }
  - { id: checks, kind: checks }
  - { id: push, kind: push }
  - { id: pr, kind: open_pr, title: "Upgrade {{instructions}}" }
  - { id: ci, kind: ci_loop, maxRounds: 2 }
  - { id: review, kind: review, reviewers: [correctness, tests] }
```

A blueprint may set `timeoutMinutes` for the whole run (default 720, which is
12 hours; at most 1440). A run that reaches it stops and fails with a message
that says so. A step's own `timeoutMinutes` limits its agent, or how long it
waits for CI; the error names the option to raise. What the agent did until
then isn't lost: see [When a run fails](#when-a-run-fails).

## Options

| Option | Does |
| --- | --- |
| `protectTests: true` | Before every push, scans the whole change against the base branch and blocks the push if it deletes, skips, focuses or retries a test, removes test cases or assertions, or raises a timeout. The run goes to a human instead. `fix-flaky-test` uses it. |

## Step kinds

| Kind | Does | Options |
| --- | --- | --- |
| `provision` | Creates a fresh sandbox | `image` |
| `clone` | Shallow-clones the repo at the base branch, without file contents until they are read, and with only the workspace's directories checked out when it has any (see [Monorepos](#monorepos)). Then checks out the submodules the workspace allows and downloads Git LFS files (see [Submodules and Git LFS](#submodules-and-git-lfs)). When it continues a branch that is already on the remote, it fetches more history until the branch and the base share a commit | `createBranch` |
| `docs` | Searches the workspace's connected docs sources and copies the best pages to `.gustwork/docs/`; sets `{{docs}}` to the list of pages with their URLs | `query` (default `{{question}}`), `limit` (default 6) |
| `agent` | Runs the coding agent with a prompt | `prompt`, `output: { kind: message\|plan, from: stdout\|file:<path> }`, `timeoutMinutes`, `tools` |
| `run` | Runs a shell command in the repo | `cmd`, `allowFail` |
| `checks` | Runs the repo's [local checks](#local-checks): autofix, then checks, then the tests the change affects; failures go back to the agent once, for at most `fixTimeoutMinutes` (default 60) | `fixPrompt`, `fixTimeoutMinutes` |
| `push` | Commits any changes and pushes the work branch. When `open_pr` follows and the agent changed nothing, the run fails here with the agent's own words, before the code host gets an empty branch. Where the repository sets a commit pattern that `message` doesn't match, a model writes one that does ([pull-request-conventions.md](pull-request-conventions.md)) | `message` |
| `open_pr` | Opens a (draft) pull request, with the repository's PR template filled in, its labels, and a line that closes the issue the session started from ([pull-request-conventions.md](pull-request-conventions.md)). The title is one line: the first line of `title`, cut at 100 characters. `{{title}}` is the plan's title (the one given with `gustwork handoff --title`, or else its heading), or the first line of the instructions when there is no plan | `title`, `body`, `draft` |
| `ci_loop` | Waits for CI, at most `timeoutMinutes` for one CI run (default 45); on failure gives the agent `maxRounds - 1` fix attempts of at most `fixTimeoutMinutes` each (default 60), running local checks after each. A poll the code host fails to answer (a rate limit, a 5xx, a dropped connection) counts as still running and the next wait doubles; after 5 in a row the run goes to a human with the host's message. While CI is pending it also asks the code host, on the first poll and every third after it, whether the change still merges into its base: a change that conflicts gets no CI at all on GitHub. When it conflicts, the base is merged into the branch in the sandbox; a merge without conflicts is pushed and CI starts again with a fresh timeout, and a real conflict stops the run as "needs you" with the conflicting files. When nothing at all (no check, status or pipeline) reports for 3 minutes and the repository has no CI config file (GitHub Actions, GitLab CI, CircleCI, Buildkite, Azure Pipelines, Bitbucket Pipelines, a Jenkinsfile and others, `CI_CONFIG_PATHSPECS` in `packages/core/src/ci.ts`), the step logs "No CI configured for this repository" and moves on; the change is marked not checked by CI. A poll the code host fails to answer doesn't count as something reporting. The step also moves on, with the change marked the same way, when GitHub started no workflow for the commit or every check that counts was skipped (see [When CI didn't test the change](code-hosts.md#when-ci-didnt-test-the-change)). The workspace's CI settings apply on top: see [Workspace CI settings](#workspace-ci-settings) | `maxRounds`, `fixPrompt`, `checks`, `timeoutMinutes`, `fixTimeoutMinutes`, `pollSeconds`, `tools` |
| `address` | Works through the open review threads on the run's pull request (`prNumber`), on the pull request's own branch: the agent gets the threads as untrusted context, local checks run, the change is committed and pushed on top of the branch (never force-pushed), each thread gets a reply, and CI is awaited as in `ci_loop`. `timeoutMinutes` (default 60) limits the agent's work on the feedback and each fix after it. With no open thread and no instructions it ends at once | `prompt`, `checks`, `maxRounds`, `timeoutMinutes`, `ciTimeoutMinutes`, `pollSeconds`, `tools` |
| `stack` | Implements the plan's PR stack one pull request at a time: branch per PR stacked on the previous one, local checks, draft PR, CI loop and review for each. `timeoutMinutes` (default 90) limits the agent's work on one PR and each fix of its checks or CI. Each PR's branch is `<branch>/pr-<n>`, so leave `createBranch` off the `clone` step | `prompt`, `checks`, `lint`, `maxRounds`, `reviewers`, `timeoutMinutes`, `tools` |
| `restack` | Moves a stack's open PRs off one that merged on GitHub: rebases each onto the branch the merged PR went into, points its PR there and force-pushes it. In a workspace set to merge restacks it merges that branch into each PR instead and pushes without force (see "Restacking where force-pushes are forbidden" in [code-hosts.md](code-hosts.md)). It also carries out the answer about a PR closed by hand: drop its commits from the PRs above, keep them in the PR above, or close the PRs above. A conflict, or a force-push the host refuses, stops at that PR with Needs you. Reads the stack from the run's inputs; the worker starts it after a merge, the web app after an answer (`restack-stack`) | none |
| `test_map` | Runs the repo's `tests.map` command and stores the coverage map it writes for the checked-out commit ([test selection](test-selection.md)). The worker starts it nightly (`map-tests`) | none |
| `review` | Runs reviewer prompts over the diff and posts one GitHub review: a summary plus line comments with a severity (see [Reviews](#reviews)) | `reviewers` |

## Reviews

Each reviewer answers in JSON (`REVIEW_FORMAT` in `packages/core/src/review.ts`,
appended to every reviewer prompt): a summary and findings with a file, line,
severity (`blocking`, `should_fix`, `nit`), explanation and an optional
suggested fix. Gustwork then posts one review on the pull request:

- Findings on a line the diff adds or shows become line comments. A suggested
  fix becomes a GitHub suggestion the author can apply in one click.
- Findings on the same line are merged into one comment; the same finding from
  several reviewers is shown once, crediting each of them.
- Findings outside the diff and severity counts go in the summary at the top.
- A reviewer that gave no whole answer makes the review **incomplete**: its
  answer was cut off, empty or not in this format. The summary then starts with
  "Review incomplete", says why for each such reviewer and quotes what can't be
  read. That is never an approval, whatever the other reviewers found: the
  change stays a draft, and the review inbox shows "Incomplete" and counts it as
  a risk. On the Anthropic API a reviewer may write 32,000 tokens, its thinking
  included; an OpenAI-compatible server has a limit of its own.
- Only findings at or above the workspace's severity threshold become line
  comments (default: `should_fix`, so nits don't). The ones below it are listed
  in a collapsed part of the summary (a plain section on Bitbucket, which shows
  HTML as text). A review with only nits is one short summary and no line
  comments.
- A review posts at most the workspace's number of line comments (default 10,
  never more than 40), the most severe first. The rest are listed in the
  summary, highest severity first. A finding listed in the summary carries its
  marker too, so it is said once.
- A finding in the collapsed part is marked with its severity
  (`<!-- gustwork:listed … -->`). Nobody sees it on its line, so it only keeps
  back later findings there that are no worse: a listed nit does not stop a
  later blocking finding on the same line from being posted.
- Every comment carries a hidden `<!-- gustwork:finding … -->` marker made from
  the file and the code around the line. A re-run reads Gustwork's own earlier
  comments on the pull request (markers anyone else writes are ignored) and
  skips findings already posted, even if the code moved; with
  nothing new, it posts nothing, unless this review or the one before it is
  incomplete. A new finding on a line Gustwork already commented on is skipped
  too.
- The review requests changes only when a finding is blocking and the
  workspace allows it. It never requests changes on a pull request the run
  opened itself (GitHub forbids it).

Per repository, the workspace's **Review settings** choose which reviewer
presets run (replacing the `reviewers` list of `review` and `stack` steps that
have one), whether blocking findings request changes (off by default), which
findings get a line comment (**Post line comments for**) and how many line
comments one review posts (**Line comments per review**).

### Fixing blocking findings once

Workspace settings, **Ready for review**: "Fix blocking findings once before asking for
review" (gustwork#16), off by default. When the review of a pull request **this run opened**
has blocking findings, its agent gets one attempt at them (`fixBlocking` in
`packages/core/src/engine.ts`), in the same sandbox, in a `review` step and for every pull
request of a `stack` step:

1. The agent gets the findings (`prompts/agents/fix-findings.md`), fenced as untrusted. It
   answers each one, and the answer is posted in the finding's thread. A finding without a
   thread has its answer in the run's log.
2. Local checks run and the fix is pushed as new commits, never with a force-push.
3. CI runs again, with the rounds of the step and the workspace's cap on CI fixes. A single
   pull request takes its CI options from the `ci_loop` step before the review.
4. Gustwork reviews the new commits and asks about every finding of the round, whatever file
   the fix is in, as in the follow-up below.

What is blocking then is the new findings **plus the earlier ones not confirmed fixed**. A
review of only the new commits says nothing about the code before them, so an unfixed finding
would otherwise count as none. When the follow-up fails or can't be read, all of them are
open. There is never a second round: the pull request stays a draft for a person.

- Only `blocking` findings start a round. None starts when CI was left failing, when the
  review is incomplete, or when a budget that blocks is used up; the run's log says so.
- An agent that disagrees changes nothing and says why. Then nothing is pushed, CI doesn't run
  again, and the finding stays open.
- In a stack the round finishes before the next step starts, which builds on the fixed code.
- A pull request the run didn't open is never changed.

### Follow-up on earlier findings

An automatic review after a push covers only the new commits, or the whole pull
request when the review before it was incomplete. It also follows up on what
Gustwork said before: for each of its own open findings in a file the new
commits changed, one extra model call asks whether the finding is fixed (`FOLLOW_UP_SYSTEM` in
`packages/core/src/review.ts`). A fixed finding gets the reply "Fixed in
`<commit>`." and its thread is resolved where the host can
(`Forge.resolveThread`: GitHub, GitLab, Bitbucket Cloud and Azure DevOps; on
Bitbucket Data Center the reply is all, and a person resolves the thread).

- Only threads the account Gustwork posts as started, and that carry its finding
  marker, are read. A thread a person opened is never answered or resolved here.
- A finding the model is unsure about, or an answer that can't be read, leaves
  the thread open. Nothing in the follow-up fails the review.
- The reply is Gustwork's own fixed text: nothing the model wrote is posted.
- A full re-review (after a force-push, or when the base was merged in) does not
  follow up: there are no new commits to judge a fix by.
- Findings are picked by file, not by line: a host reports the line a finding
  was posted on (or none once the code under it changed), and an earlier push
  may have moved the code since. Up to 30 are asked about per review, the ones
  whose line sits in a changed hunk first.
- The thread is resolved before the reply is posted. When the host refuses the
  resolve, the reply says so in a hidden marker and every later automatic review
  tries the resolve again, without asking the model or replying twice. It stops
  once a person writes in the thread after the reply.

## Tools

Agent steps (`agent`, and the agents inside `ci_loop` and `stack`) can use MCP
servers registered under **Admin → Tools**. A step gets only the servers it
lists under `tools:`; by default it gets none, and the agent CLI is told to
ignore every other MCP config (including a `.mcp.json` in the repository).

```yaml
- id: answer
  kind: agent
  prompt: "@agents/research.md"
  tools:
    - sourcegraph                         # every tool on the server, except destructive ones
    - server: linear
      allow: [search_issues, get_issue]   # only these tools (plus any under approve)
      approve: [create_comment]           # each call waits for a person
      block: [delete_issue]               # refused and logged
```

Policy per tool, in order:

1. `block`: hidden from the agent; a call is refused and logged.
2. `approve`: the agent sees the tool, but a call is held, not made. When the
   step ends, the run pauses with the held calls (server, tool and exact
   arguments, shown in full as plain text) as a question. **Approve and
   continue** starts a new run on the same branch in which each approved call
   may run once; **Deny** tells the agent not to make them. An approval is used
   up by the call it allows: later runs in the same chain do not get it again.
   One that was not used yet (for example because a different call was held
   first) carries over to the next run.
3. `allow`: if given, every tool not named in `allow` or `approve` is hidden
   and refused.
4. Otherwise every tool is allowed, except tools the server marks destructive
   (`destructiveHint: true` without `readOnlyHint`), which are blocked unless
   named in `allow` or `approve`. A tool the server does not list counts as
   destructive.

Agents do worse when they see many tools: list the few a step needs.

`code_search` is built in: Gustwork's own code search across every repository
the GitHub App can read, with the tools `code_search`, `read_file` and
`find_symbol` ([code-search.md](code-search.md)). The research, plan and
implement blueprints list it; it needs no registration and the same rules
apply to it.

How it is enforced: the agent reaches its servers at
`http://mcp.gustwork.internal/<name>`, a host served by the worker's egress
proxy, like the git gateway. The gateway authenticates the run, serves only
the current step's servers, removes hidden tools from `tools/list`, checks
every `tools/call` before forwarding it, and adds the server's credential (the
optional Authorization header set on the Tools page) on the way out. The real
server is never reachable from the sandbox, so the policy holds even if the
agent rewrites its own config. Every call shows in the run's activity:
allowed, blocked (with the reason) or held for approval. Access ends when the
step ends.

Team access applies too: a step can only use a server the run's team may use
(Admin → Tools, Access). A step that lists any other server stops with the
reason. This also covers blueprints kept in a repository, whose `tools:` anyone
who can push there can edit.

`allow`, `approve` and `block` cover tools only. Other MCP methods on a
selected server, such as `resources/read`, `prompts/get` and
`completion/complete`, pass through unchecked, so selecting a server gives the
step every resource and prompt it exposes. Only select servers whose resources
the step may read.

## Local checks

A repo opts in with `.gustwork/config.yml` on its base branch. Before every push
of agent changes (the `checks` step, each PR of a `stack`, and each CI fix
attempt), Gustwork runs the `autofix` commands, then the `checks`, in the
sandbox. If a check fails, the agent gets the failures once; autofix and checks
then run again and the work is pushed either way, so CI has the final say.
Nothing here calls a model except that one fix attempt.

```yaml
# .gustwork/config.yml
autofix:
  - pnpm prettier --write .
  - { name: eslint --fix, run: pnpm eslint --fix . }
checks:
  - { name: lint, run: pnpm eslint . }
  - { name: typecheck, run: pnpm tsc --noEmit, timeoutSeconds: 120 }
  - { name: format, run: pnpm prettier --check . }
  # Targeted tests: only the files this run changed.
  - name: tests
    run: xargs -r -d '\n' -a "$GUSTWORK_CHANGED_FILES_PATH" pnpm vitest related --run
```

- Each entry is a shell command, or `{ name, run, timeoutSeconds, paths }`
  (default timeout 300 seconds). Commands run from the repo root.
- `paths` scopes a command to directories: `{ name: payments tests, run: make
  -C services/payments test, paths: [services/payments] }`. A workspace with
  directories of its own (see [Monorepos](#monorepos)) runs the commands
  without `paths` and those whose `paths` overlap its directories: the same
  directory, or one inside the other. The rest are skipped, and the run's
  activity names them. A workspace that covers the whole repository runs
  every command.
- A command that hits its timeout is stopped inside the sandbox with
  coreutils `timeout`, along with everything it started, and shows as "timed
  out". Custom sandbox images need `timeout` on the `PATH` for this.
- `GUSTWORK_CHANGED_FILES_PATH` is a file listing the files changed since the
  base, one per line; `GUSTWORK_BASE` is the git ref they are compared against.
  Prefer the file: `GUSTWORK_CHANGED_FILES` has the same list inline, but only
  while it is under 64 KB, and is left unset (with a note in the activity) when
  it is larger. If the shallow clone has no merge base with the base (a
  long-lived branch), the list is taken against the base's tip, so it can
  include extra files, but none are missed.
- Autofix commands never fail the run; whatever they change is committed.
- Keep checks fast: they run before every push. Stripe aims for under 5 seconds.
- The config is read from the base branch once per run, so an agent cannot
  change which checks it is held to.
- Every command's result and time shows in the run's activity.
- Repos without a config file but with an executable `.gustwork/lint.sh` get it
  as their only check.
- A `tests:` section runs only the tests the change affects, after the
  checks, picked from a coverage map, the test runner's own graph, or file
  names. See [test-selection.md](test-selection.md).
- A `pullRequests:` section says how the repository's pull requests must look:
  a pattern for titles and commit messages, labels and reviewers. See
  [pull-request-conventions.md](pull-request-conventions.md).
- A `ci:` section names CI checks the CI loop leaves alone in this repository:
  `ci: { ignoreChecks: ["coverage/*", "Preview deploy"] }`. See
  [Workspace CI settings](#workspace-ci-settings).
Unknown options are errors, so a typo such as `maxRound:` fails the check
instead of being ignored.

## Submodules and Git LFS

The `clone` step handles both, for every blueprint, and the run's activity
says what it downloads and how that went. A download has no time limit of its
own, only the run's: it ends when nothing arrives any more. Everything goes
through the worker's git gateway (`git.gustwork.internal`), which adds the code
host's credential on the way out: no token and no storage address reaches the
sandbox, and neither needs an entry in an environment's allowed hosts.

**Git LFS** needs no setting. When the repository tracks files with LFS
(`filter=lfs` in a `.gitattributes`):

- The clone runs `git lfs install --local`, so the files have their real
  contents, a new file that matches is committed as a pointer, and
  `git push` uploads its contents first (git-lfs's pre-push hook). The log
  says "Git LFS: downloaded the contents of the checked-out LFS files through
  the git gateway", or "Git LFS is set up: LFS files have their contents" when
  the image's git already did it during the clone.
- The gateway answers git-lfs's batch API for the run's repository: it asks
  the code host with Gustwork's credential and hands the sandbox download and
  upload addresses on the gateway itself. The host's storage (GitHub's media
  host, an object store, usually with pre-signed addresses) is only ever
  reached by the worker. Uploads are refused for a run that may not push
  (research, plan, review). LFS file locking is not offered.
- In a workspace with [directories](#monorepos), only the LFS files of those
  directories and the root are downloaded.
- The sandbox image needs `git-lfs` on the `PATH`; the shipped image has it.
  Without it the log says "This repository keeps files in Git LFS, but the
  sandbox image has no git-lfs", and the files stay pointer text.
- A file that cannot be downloaded fails the step, with git-lfs's words:
  building against pointer text fails later and less clearly.
- A repository whose own pre-push hook is already in `.git/hooks` keeps it;
  the log says so, and that hook has to run `git lfs pre-push` for new LFS
  files to be uploaded.

**Submodules** need a list. Under **Settings → Checkout → Submodule
repositories**, name the other repositories this workspace's submodules live
in, one per line, as the code host names them (`acme/shared-lib`). Runs may
fetch those repositories and never push to them. After the clone:

- Each submodule in `.gitmodules` whose repository is the workspace's own or
  on the list is checked out at the commit the repository pins, with
  `git submodule update --init --depth 1`. The log says "Checked out
  submodule vendor/lib (acme/shared-lib) through the git gateway, read-only".
- A submodule in any other repository stays an empty directory, and the log
  says "Submodule vendor/secrets was not checked out: acme/secrets is not on
  this workspace's list of submodule repositories (workspace settings →
  Checkout). Its directory is empty." Anything in the sandbox that tries
  anyway gets the same answer from the gateway.
- With [business units](business-units.md), the list takes only repositories
  the workspace's team may use. One that a unit was given later is left out
  of the run, and the log says "Submodule repository acme/payments-secrets
  left out: this workspace's team may not use it."
- A submodule on another host (a GitHub submodule in a GitLab repository) is
  not fetched: runs reach one code host. The log names the host.
- An allowed submodule that cannot be fetched (the GitHub App is not
  installed on that repository, the token cannot read it) leaves its directory
  empty and the log says why; the run goes on.
- Addresses in `.gitmodules` are rewritten to the gateway with git's
  `url.<base>.insteadOf`: `https://github.com/acme/lib.git`,
  `git@github.com:acme/lib.git` and `ssh://git@github.com/acme/lib.git` all
  work, as does a relative address (`../lib.git`). This is tested on the
  GitHub and GitLab stand-ins. On Bitbucket Cloud the same rewrite is set up
  but not tested. On Bitbucket Data Center and Azure DevOps only relative
  addresses resolve, and neither is tested: their clone addresses
  (`/scm/PROJECT/repo.git`, `/org/project/_git/repo`) are not the
  repository's name.
- Submodules of submodules are not fetched, nor are LFS files inside a
  submodule. A submodule outside a workspace's directories is not checked out.
- A run never changes which commit a submodule is pinned to: it cannot push
  to a submodule's repository, and the `push` step leaves submodule entries
  out of what it commits. Move a pin by hand.
- Git LFS through the gateway is tested the same way: against stand-ins for
  GitHub's way of serving it (storage on another host, pre-signed, with a
  verify step) and GitLab's (storage on the host itself). Bitbucket and Azure
  DevOps speak the same batch API at the same address and should work; they
  have not been tested.

Snapshots are built with the same steps, before `.gustwork/setup.sh` runs, so
a setup script can build against submodules and LFS files. A workspace's list
is part of its snapshot's key.

## A change across repositories, and forks

A plan's PR stack may have steps in other repositories (gustwork#213). Link the
workspaces first: Workspace Settings → General → Repositories, up to ten. The
agent that plans is told which repositories are linked, and a step that isn't
in the plan's own repository says so with a line in its body:

```markdown
### PR 2 — Read the new field in the client
- Repository: acme/client
- ...
```

At hand-off Gustwork groups the steps by repository, in the plan's order. Each
repository gets an `implement-stack` run of its own in that repository's
workspace: its own sandbox, its own branch from that workspace's branch
pattern, its own blueprint and checks. A run starts when the one before it has
succeeded, that is when its pull requests are in review. A later pull request
names the earlier ones in its description, and the earlier ones get a comment
naming it. The rules:

- A repository's steps must be next to each other in the plan. A hand-off
  whose plan splits them, or names a repository that isn't linked, is refused
  with the step named.
- A change across repositories is always handed off as a stack.
- The linked workspaces must be on the same code host as the plan's own
  (an install may use several): one change can't span two hosts.
- Each repository's run counts toward its own workspace's cap on open agent
  pull requests awaiting review, and waits there like any other hand-off.
- The base branch picked at hand-off applies to the plan's own repository,
  also when its steps come after another repository's; the others build on
  their workspace's base branch.
- The person handing off must be able to open every workspace in the change,
  and the plan must meet each one's approval rule.
  Both are read again when each later repository's run starts: if that
  person has left, can no longer open the workspace or hand off, or the
  workspace was unlinked, the run is not started and the session says why.
- A repository whose run has not started takes its steps from the plan
  version the run before it finished on, so steps a newer version added
  there are included.
- Only the last pull request of the last repository closes the issue the
  session started from; the others say "Part of".
- `/gustwork implement` on an issue and the short path for small changes
  start one run in one repository, so they refuse a plan with steps in
  another one: hand it off from the session.
- Each run pushes to its own repository only and may fetch the others
  ([security.md](security.md)).
- What a run does, says and asks is only for people who can open its workspace.
  To anyone else the session says that there is work in that repository and who
  to ask for access. They can't answer its questions or find it by searching,
  and it is left out of what the agent reads when someone asks something new in
  the session.

**Push to a fork.** The same section has "Push to a fork" (`owner/name`). With
it set, runs clone the workspace's repository, push their branches to the fork
(a second git remote, `fork`) and open pull requests in the repository from the
fork's branch. On GitHub and GitLab; a run on another host fails with a message
that says so. A stack can't be opened from a fork, because each pull request
after the first would merge into a branch that is only in the fork: a plan
with several steps is handed off as one pull request there, and a change
across repositories is refused when a forked repository has more than one of
its steps. The agent's own pull requests from the fork are reviewed
automatically like its others. The fork must be a repository the workspace's team may use,
like the workspace's own repository: a business unit's rule for repositories
applies to it when the setting is saved, when the workspace moves to another
team, and before each run that starts an agent.

## Monorepos

Two workspace settings, under **Settings → Checkout**, keep runs on a large
repository small. Both apply to runs that start after you save, and need no
change to a blueprint: the `clone` step reads them.

**Download file contents on demand** (on by default). The clone is a partial
clone, `git clone --depth 50 --filter=blob:none`: commits and directory
listings come down first, and git fetches a file's contents the first time
something reads it. A checkout reads every file of the checked-out
directories, so on its own this saves the contents of files that changed in
the last 50 commits and are no longer current. GitHub and GitLab serve partial
clones. A git server that does not know the filter ignores it and sends
everything, with a warning. One that refuses the request fails the clone:
turn the setting off for that workspace. Bitbucket Cloud, Bitbucket Data
Center and Azure DevOps have not been checked; on Data Center partial clone
is a server setting an administrator turns on.

**Directories.** A list such as `services/payments` and `libs/shared`, one
per line, from the repository root. When set:

- Only those directories, the files in the repository root and `.gustwork/`
  are checked out (`git sparse-checkout set --cone`). With the setting above,
  the contents of everything else are never downloaded.
- Every coding agent (research, plan, implement, and the fix steps) is told
  which directories are its own, that the rest is not on disk, and how to read
  a single file elsewhere (`git show HEAD:<path>`): from the commit that is
  checked out, so a run that continues a branch or addresses review feedback
  sees that branch's version, not the base's. Code search stays
  repository-wide.
- A change outside the directories is not refused, because some tasks need
  one (a shared type, a lockfile in another package). It is committed with the
  rest, and the run's activity says "Changed outside this workspace's
  directories (services/payments): libs/money/round.rb", once per file.
- Local checks with `paths` run only where they overlap the workspace's
  directories (see [Local checks](#local-checks)).
- `.gustwork/setup.sh` runs in the sparse checkout when a snapshot is built:
  an install command that needs a directory the workspace does not list will
  fail there, so list it.

Directories are plain paths: no wildcards, no `..`, at most 50. A directory
inside another listed one is dropped. Custom sandbox images need git 2.34 or
newer for Directories: changes are staged with `git add --sparse`, which older
versions lack, so the clone would succeed and the first commit would fail. The
shipped image has git 2.39. Several workspaces can share one
repository, each with its own directories, team and settings.

What it saves, measured with `scripts/measure-monorepo-clone.sh` on a fixture
of 12 services of 40 files of 256 KB with 30 later commits (a local `file://`
remote, git 2.42):

| Clone | Downloaded | On disk |
| --- | --- | --- |
| Full, depth 50 (before) | 157 MB | 280 MB |
| File contents on demand | 120 MB | 248 MB |
| File contents on demand, one service's directory | 10 MB | 20 MB |

Repo snapshots hold exactly one checkout, so they are kept per repository,
base branch and directories; see [scaling.md](scaling.md#large-repositories).

## Team blueprints in your repository

Put blueprints in `.gustwork/blueprints/*.yaml` in a workspace's repository.
Gustwork reads them from the workspace's base branch when the workspace is
created and whenever someone presses **Refresh** on the workspace's
**Blueprints** tab. The tab lists each one with its steps and a form to run it;
the text you type there is `{{instructions}}`, and its first line is `{{title}}`.
When the agent asks a question, `{{instructions}}` also holds the question and
its answer in the run that continues. A run uses the copy Gustwork read,
so a push to the repo never changes a run that already started.

What a repository blueprint can do is decided by its `use`: starting an
`implement` blueprint needs "Hand off to agents", `review` needs "Review pull
requests", `plan` needs "Write and revise plans" and `research` needs "Start
sessions". Research, plan and implement blueprints run in a new session, so
an agent that writes a question to `.gustwork/question.md` can be answered there;
review blueprints open the run page.

They follow the same rules as server blueprints, with one difference: anyone
who can push to the repository writes them, so a `provision` step can't set
`image`. The sandbox image comes from the environment picked when starting the
run. Prompts (`@agents/...`) and reviewers still come from the server's
`prompts/` directory. Gustwork reads at most 50 files of 64 KB each.

Invalid files are listed on the Blueprints tab with every problem and its line,
and can't be run.

### Checking blueprints in CI

```sh
gustwork blueprint check            # checks .gustwork/blueprints
gustwork blueprint check path/to/a.yaml other/dir
gustwork blueprint check --server blueprints   # a Gustwork install's own, which may set image
```

It prints `file:line:column: message` for every problem and exits 1 if any
blueprint is invalid. On GitHub Actions it also annotates the pull request.
Until the CLI is published, run it from a Gustwork checkout:
`node <gustwork>/packages/cli/bin/gustwork.js blueprint check`.

### Examples

[`docs/blueprint-examples/`](blueprint-examples/) has four to copy and adapt.
Each says at the top what to type as instructions.

| Blueprint | For | How |
| --- | --- | --- |
| [`upgrade-dependency`](blueprint-examples/upgrade-dependency.yaml) | Bumping one npm package | `npm install` as a fixed step, an agent fixes what broke, lint, PR, CI, review |
| [`framework-migration`](blueprint-examples/framework-migration.yaml) | Migrations a codemod can't finish | Runs the repo's `codemod` script if it has one, then an agent migrates the rest; three CI rounds |
| [`deprecate-api`](blueprint-examples/deprecate-api.yaml) | Retiring an internal API | An agent marks it deprecated and moves every caller to the replacement, reviewed for API design |
| [`fix-flaky-test`](blueprint-examples/fix-flaky-test.yaml) | Flaky tests | Runs the test 20 times to reproduce, an agent fixes the cause, the same 20 runs must pass before a PR opens |

## Shipped blueprints

`research`, `plan`, `implement-plan`, `implement-stack`, `review-pr`,
`address-feedback` (the agent works through the review comments on a pull
request it opened; see "Review feedback" in [architecture.md](architecture.md)), and
`fix-flaky-test`, which reproduces and fixes a flaky test without weakening it
and can be started from an issue ([issue-trackers.md](issue-trackers.md)).
The worker also starts `restack-stack` after merges and `map-tests` nightly
([test-selection.md](test-selection.md)); neither calls a model.

## Questions from the agent

Any agent step can pause the run: if the agent writes a question to
`.gustwork/question.md`, Gustwork pushes the work so far, posts the question in the
session and marks the run "Needs you". Answering starts a new run on the same
branch with the question and answer added to its instructions.

## When a run fails

A run can fail after its agent did part of the work: a later step breaks, a
model call is refused, the agent runs out of time or memory. Before the run
ends, Gustwork commits what the agent had done as "gustwork: unfinished work"
and pushes it to the run's branch, through every check a push goes through and
without opening a pull request. The run's error names the branch, and the
timeline links to it.

- **What can't be pushed is kept.** A push that is refused (a detected secret,
  a path outside a guest team's limit, a workflow file, the code host itself)
  isn't tried another way. Gustwork keeps a copy of the work for 7 days
  instead. So it does when a run ends without its sandbox: at the run's time
  limit, or when its worker is lost.
- **Hand off the plan again to go on.** The same plan version, handed off
  against the same base branch and in the same shape (one pull request or a
  stack), continues the branch the last run stopped on, from what was pushed or
  from the copy. The agent is told to look at the earlier work first. "Retry
  step" does the same for one step of a stack. A run about feedback on a pull
  request leaves its unfinished work on that pull request's branch, and the next
  round starts from it.
- **To start over**, save a new version of the plan and hand that off: it gets a
  branch of its own. So does the same version after a run you cancelled, which
  keeps no copy either.

Runs that only answer a question or write a plan have no branch, and leave
nothing behind.

## Rule files

Teams describe how their part of a repository works in rule files: `AGENTS.md`,
`CLAUDE.md` and `.cursor/rules/*.mdc`, at any directory level. A rule file
covers the directory it sits in (for Cursor rules, the directory that holds
`.cursor`) and everything below it.

Before every agent run (agent steps, CI fixes and each PR of a `stack`), Gustwork
adds to the end of the prompt:

- the rule files at the repository root, always;
- the rule files of every directory on the way down to a path the task
  mentions. A plan that names `payments/ledger/entry.ts` gets
  `payments/AGENTS.md` and `payments/ledger/AGENTS.md`, not `web/AGENTS.md`.

The task is the plan, instructions, question, conversation and CI failures;
inside a `stack` it is the current PR's section instead of the whole plan. A
path needs a slash to count (`payments/`, not the word "payments"), so write
file paths in plans. A path inside the sandbox checkout
(`/workspace/repo/payments/ledger.ts`) counts as `payments/ledger.ts`, and
route group directories such as `app/(app)/` are read as part of the path.
Cursor rules with `globs` apply only when a mentioned path matches one, unless
`alwaysApply` is true. Several globs are separated by commas or written as a
list; a comma inside a `{a,b}` group belongs to the glob, so
`globs: src/**/*.{ts,tsx}` is one glob. The agent is also told to read the rule files of any
other directory before editing there.

Keep root rules sparse: every run pays for them. A file over 12,000 characters
is cut off, and no more than 60,000 characters of rules are attached. When the
rules for a task are longer than that, the deepest ones are kept; the files
left out are named in the prompt, so the agent can read them itself, and in
the run's activity. Globs and paths have size limits too: a glob over 200
characters, any glob after a rule's first 50, a glob whose `{a,b}` groups
expand to more than 64 patterns, and a mentioned path over 300 characters are
ignored, as is a path with more than eight brackets or full stops in a row
before or after it, and only the first 500 paths in a task are looked at. Only
files tracked by git count. Each rule is shown with its path inside an
`<untrusted-data>` block, and the run page lists the files that were applied
under Details. Reviewers do not get rule files.

## Templates

Prompts and string options support `{{name}}`. Available variables:
`repo`, `base`, `branch`, `question`, `plan`, `title` (what the work is
called, on one line), `instructions`, `history`,
`ci_failures` (inside `ci_loop`), `check_failures` (in a local checks fix
attempt), `diff` (inside `review`), `pr_number`,
`pr_title`, `pr_body` and `pr_total` (inside `stack`), `pr_url` (after `open_pr`), `docs` (after a `docs` step), and the output of any earlier step by its `id`.

In agent prompts, every variable except `repo`, `base`, `branch`, `pr_number`,
`pr_total` and `pr_url` is wrapped in an `<untrusted-data>` block, because it
can carry prompt injection. In `run` commands every variable is shell-quoted,
so don't add quotes of your own. See [security.md](security.md).

`prompt: "@agents/implement.md"` loads a preset from `prompts/`. Reviewer names
map to `prompts/reviewers/<name>.md`.

## Tips from teams running this at scale

- Keep deterministic work deterministic: lint, format and codegen belong in `run` steps.
- Cap CI rounds. Returns diminish fast after one fix attempt.
- Give agents a small set of tools and short, scoped rules files; more context is not better.
- Split big work into a plan with a stack of small PRs; review is the real bottleneck.

## Workspace CI settings

Workspace settings, **CI** (gustwork#196), change every `ci_loop`, `stack` and `address` step of
the workspace's runs without a blueprint:

- **Don't wait for CI.** Steps don't poll CI at all. Local checks still run before each push; each
  change is marked "Not checked by CI" on the run page and in the stack.
- **CI fix pushes per run.** At most this many CI fix pushes in one run, counted across every pull
  request of a stack. A blueprint's `maxRounds` still limits each pull request. Once the cap is
  used up, a stacked pull request whose CI fails goes on to review as it is ("CI failed, not
  fixed") and the next one is implemented; a single pull request (`ci_loop`, `address`) goes to
  "needs you". 0 means never push a CI fix. The count lives in the worker running the run: a run
  resumed from its checkpoint after a worker restart, and a continued or retried stack run, start
  with the full allowance again.

- **Checks to ignore** (gustwork#210). Check names the CI loop never waits for and never tries to
  fix, one per line: a coverage report, a preview deploy, a scanner that is often red, a check
  that waits for a manual approval. `*` stands for any text, names are matched whole and without
  regard to case, and everything else is literal (`coverage/*`, `Preview deploy`, `*sonar*`). Up
  to 50 patterns; `*` alone is refused, because "Don't wait for CI" is the setting for that. A
  repository adds its own with `ci.ignoreChecks` in `.gustwork/config.yml` on its base branch; a
  run uses both lists together.

Which checks count without any setting depends on the code host: where the branch a change merges
into names its required checks, only those are waited for and fixed. See
[Which checks count](code-hosts.md#which-checks-count). A check left out that failed or was still
running is named in the step log ("Left out of CI round 1: coverage failed (not required)"), on
the run page and under the pull request's step in a stack. It is never sent to the agent.

The run page's summary shows how CI went ("No CI configured", "2 PRs not checked: no workflow
ran", "1 of 2 fix pushes used", "Passed · 1 check ignored").

Workspace settings, **Ready for review** (gustwork#204): with "Mark ready when CI passes and
Gustwork's review has no blocking findings" on, a `stack` step marks each pull request ready after
its CI passed and its review found nothing blocking, and a single pull request is marked ready
after the later of its `ci_loop` and `review` steps. It needs both in the same run: a pull request
whose CI wasn't waited for, didn't test it or was left failing, or a blueprint with no reviewers,
leaves it a draft. Where the agent fixes blocking findings once (see
[Fixing blocking findings once](#fixing-blocking-findings-once)), what is left after that counts.
See "Marking a change ready for review" in [code-hosts.md](code-hosts.md).

