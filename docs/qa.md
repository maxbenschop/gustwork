# Manual dogfood checklist

The [end-to-end suite](e2e.md) proves the flow works. This list is for what
it can't judge: whether the output is good, whether the product is pleasant,
and the paths that need a real Slack workspace, a real identity provider or a
second person. Walk it before a minor release, on a real repository of your
own, with the release candidate's images.

Write down anything that made you hesitate, even if it worked. File what you
find as issues and link them from the release's pull request.

## Install and first run

- [ ] `docker compose up -d` from the release's `docker-compose.yml` and `env.example`, with nothing else on the machine but Docker
- [ ] The setup code is easy to find in the log, and a wrong code says so
- [ ] Each setup step explains what it needs in words a new admin understands
- [ ] A wrong model key gives an error that says what to fix; a right one shows a cost estimate
- [ ] On a laptop (`--domain localhost`): a new pull request is reviewed and a `gustwork` label starts work within a few minutes, with no webhook
- [ ] `sudo gustwork backup`, then follow "Losing the server" with it on a second server ([day-2.md](install/day-2.md#losing-the-server)); the nightly timer is listed
- [ ] Upgrade an install of the previous version with real data in it ([upgrading.md](upgrading.md)): nothing lost, runs in flight survive or fail cleanly. A version that doesn't exist leaves it running as it was

## Sign-in and people

- [ ] Email link sign-in with real SMTP: the mail arrives, reads well, the link works once
- [ ] Single sign-on with your identity provider, including a user who is not allowed
- [ ] An invited member sees only what their role allows; a viewer can't hand off
- [ ] Signing out everywhere ends other sessions
- [ ] Add a passkey and sign in with it; "Sign in with GitHub" after linking the account, and an unlinked GitHub account is refused
- [ ] Admin → Security → email: save SMTP settings, send a test email, then sign in with an email link sent through them
- [ ] Remove someone by hand, then invite the same address again: they come back with the invitation's role and teams only

## Plan

- [ ] Research answers are right about your repository and cite real files
- [ ] The plan is one you would approve: right files, right order, no invented APIs
- [ ] Comment on a passage, reply, resolve; the revision addresses every open thread and nothing else
- [ ] Comparing two versions shows what changed
- [ ] Two people in the same session see each other's comments and presence without reloading
- [ ] The approval rule holds: the author can't approve their own plan when the rule says so

## Implement

- [ ] The agent follows the repository's `AGENTS.md` and nested rules
- [ ] Local checks and the selected tests are the ones you would have run
- [ ] The pull request description says what changed and why, and links the plan
- [ ] The diff is one you would merge: no unrelated edits, no leftover debug code
- [ ] A stack reads well pull request by pull request, and merging the first restacks the rest
- [ ] A question from the agent is one worth asking, and reaches you where you asked to be notified
- [ ] CI failing for a reason unrelated to the change is reported as that, not "fixed" by weakening a test

## Review

- [ ] The AI review finds a bug you planted, and stays quiet on a clean change
- [ ] Findings point at the right lines and are few enough to read
- [ ] The review inbox shows what waits on you and nothing that doesn't

## Take over, cancel, limits

- [ ] The browser terminal is usable for real work: paste, resize, a long `git log`, an editor
- [ ] SSH into the sandbox with your own key
- [ ] Handing back with a note changes what the agent does next
- [ ] Cancel during each stage (clone, agent, checks, CI wait): the run stops within seconds
- [ ] A run that hits its budget or time limit says which, and where its unfinished work is; handing the plan off again goes on from there
- [ ] A blocked outbound request is visible on the run and tells you how to allow the host

## Where work starts and ends

- [ ] Real Slack: mention, reaction, answering a question in the thread, the status message keeps up
- [ ] A GitHub issue labelled `gustwork`, and `/gustwork implement` in a comment, with GitHub delivering the webhooks
- [ ] Linear or Jira, if you use one: status and comment come back on the issue
- [ ] Notifications by email and Slack DM arrive once, for the things you chose
- [ ] After merge, the run follows the deploy and offers to investigate a failed one

## Admin

- [ ] Usage adds up to what the provider billed, within rounding
- [ ] The audit log has every action from this walk, with the right person
- [ ] Rotating the GitHub App key or a model key takes effect without a restart
- [ ] Budgets and model access per workspace are enforced, and the refusal explains itself
- [ ] Close last month on Usage, move a team to another business unit, and the closed month reads as before
- [ ] A legal hold keeps a session from being deleted, by hand and by retention

## Code hosts: what only a real host shows

The test suite runs these against a model of each host. Walk the ones for the
hosts you ship for, and write on the release's pull request which you did.

- [ ] A stacked hand-off of two steps on real GitHub: both pull requests open, CI is read (check runs and commit statuses), merging the first restacks the second
- [ ] The same on GitLab, on the same install as GitHub: one workspace on each host, each one's webhooks reach its own workspaces (gustwork#212)
- [ ] A base branch that moves while CI runs: the conflict is found within minutes, not at the CI timeout (gustwork#177)
- [ ] A workspace that pushes to a fork, on GitHub and on GitLab: the pull request opens from the fork, its CI is seen, and it is reviewed automatically (gustwork#213)
- [ ] On GitLab, a project with merged results pipelines on (Premium) and a blocking manual job: the run reads the merge request's pipeline, and doesn't wait for the manual job (gustwork#389, gustwork#390)
- [ ] A GitHub organization with an IP allow list (Enterprise Cloud) that Gustwork isn't on: a run, Setup and `gustwork doctor` say so and what to add (gustwork#388)
- [ ] Commit signing on: GitHub shows the agent's commits as Verified (gustwork#182)
- [ ] Bitbucket Cloud with a workspace access token: Setup lists the workspace's repositories, and the webhook appears in a repository's settings when you create its workspace (gustwork#392, gustwork#393)
- [ ] Azure DevOps Server, if you ship for it: CI is found for a draft pull request (gustwork#201)
- [ ] Azure DevOps, a branch that requires build validation, with `draft: false` in the blueprint: the run waits for the validation, and fixes one that fails (gustwork#395)
- [ ] Azure DevOps, an approval followed by a push: the review inbox shows **Re-review** (gustwork#396)

## Look and feel

- [ ] Light and dark, a narrow window, 200% zoom: nothing overlaps or scrolls sideways
- [ ] Keyboard only: every action on the session and run pages is reachable, focus is visible
- [ ] A screen reader announces run status changes and new messages
- [ ] Nothing on a page moves while you are about to click it
- [ ] Empty states say what to do next; errors say what happened and what to try
