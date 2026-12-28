# Pull request conventions

Many repositories check how a pull request looks: a PR template, semantic
titles (`feat(api): ...`), commitlint, required labels, a link that closes the
issue on merge. Gustwork follows the repository's own conventions on the pull
requests agents open, so those checks pass without anyone editing the PR by
hand.

Everything here is read from the **base branch**, never from the agent's
branch: an agent can't change the rules its own pull request is held to.

## The PR template

When the repository has a pull request template, the description follows it.
A model fills each section from the change, ticks only the checklist items that
are true of it and writes "Not applicable" under a section that doesn't apply.
On a stack, the note that says which part of the plan the PR is stays above it.

| Host | Where the template is looked for |
| --- | --- |
| GitHub | `pull_request_template.md` (or `PULL_REQUEST_TEMPLATE.md`) in `.github/`, the root, then `docs/` |
| GitLab | `.gitlab/merge_request_templates/Default.md` |
| Azure DevOps | `pull_request_template.md` (or `PULL_REQUEST_TEMPLATE.md`) in `.azuredevops/`, `.vsts/`, `docs/`, then the root |
| Bitbucket | Nowhere by itself: the default description is a repository setting, not a file. Point `template` at a file instead |

`template` in the config below names another file, on any host. A template
longer than 8,000 characters is cut.

Without a template the description is what it was before: the blueprint's
`body`, or the plan's text for a step of a stack.

## Titles and commit messages

```yaml
# .gustwork/config.yml
pullRequests:
  # Every PR title must match this regular expression.
  titlePattern: '^(feat|fix|docs|refactor|test|chore)(\([a-z0-9-]+\))?: .+'
  # The same for the first line of commit messages. Left out, titlePattern is used.
  commitPattern: '^(feat|fix|docs|refactor|test|chore)(\([a-z0-9-]+\))?: .+'
  template: docs/pull_request_template.md   # only when it isn't where the host looks
  labels: [gustwork]
  reviewers: [priya, acme/backend]          # left out: the code owners
```

With a pattern, a model proposes the title and the commit message for each
change and Gustwork checks them against it. A proposal that doesn't match is
asked for once more. If the second doesn't match either, the run goes on with
the usual text (`[2/3] <step title>`, `gustwork: PR 2 <step title>`, or the
blueprint's `title` and `message`) and says so in its log.

Patterns are JavaScript regular expressions, as commitlint and most title
checks write them. One with escapes such as `\-` or `\!` works as it does
there, and `\p{Lu}` and other Unicode classes work too. A pattern that is no
regular expression at all makes the whole of `.gustwork/config.yml` invalid:
the run ignores the file and says so in its log.

A title or message that already matches is left alone, and no model is asked:
a repo blueprint that sets `title: "chore: apply changes"` keeps it. A
repository with neither a pattern nor a template gets exactly the pull requests
it got before, at no extra model cost.

On GitLab a draft merge request's title starts with `Draft: `, because that
prefix is what makes it a draft there. The pattern is checked on the title
without it, and GitLab drops the prefix when the merge request is marked ready.

The pattern covers the commits Gustwork makes. A commit the agent made itself
during its work keeps its message.

An invalid `pullRequests` section makes the whole config file invalid, as any
other mistake in it does: the run says so and uses none of it.

## The issue

A pull request from a session that started from an issue
([issue-trackers.md](issue-trackers.md)) ends with a line that names it:

| Issue in | Line | On merge |
| --- | --- | --- |
| GitHub Issues | `Fixes #12` | GitHub closes the issue |
| GitLab issues | `Closes #12` | GitLab closes the issue |
| Azure Boards | `Fixes #12` | The pull request mentions the work item. Whether completing it closes the work item is up to the project's settings; this has not been checked against a real Azure DevOps |
| Linear | `Fixes ENG-123` | Linear closes the issue |
| Jira | `Jira issue: PAY-456` | The pull request shows on the issue; Gustwork moves the issue itself (see "Status and pull requests") |

Only the last pull request of a stack closes the issue. The ones before it say
`Part of #12` (`Related to #12` on GitLab), so merging the first step leaves
the issue open. An issue on another code host than the repository's gets no line.

When the last step of a stack needs no changes, it opens no pull request, and
the ones already open only mention the issue. The run's log says so; close the
issue by hand once the stack is merged.

On Azure DevOps the line comes first instead of last: Azure DevOps keeps only
the first 4,000 characters of a description, and a long filled template would
otherwise lose it.

## Labels and reviewers

`labels` are put on every pull request Gustwork opens. GitHub, GitLab and Azure
DevOps (where they are called tags) create a label that doesn't exist yet.
Bitbucket has no labels on pull requests; the run's log says they were left out.

Reviewers are asked on the host **when the pull request is ready for review**,
not while it is a draft:

- A pull request that opens ready (`draft: false` on `open_pr`) asks them as it opens.
  The run's log names the ones the host took. If it took none, the worker asks
  once more at its next sync.
- A draft asks them once somebody marks it ready. The worker notices within about
  a minute, when it next syncs the review inbox, and asks once.

Who is asked: the `reviewers` in the config, or without that setting the code
owners of the changed files, from CODEOWNERS on the base branch. `reviewers: []`
asks nobody. At most 15 are asked. Pull requests opened before this feature
are not asked for after an upgrade.

A reviewer is named as the host names its users, with or without the `@` that
CODEOWNERS writes:

| Host | A reviewer can be |
| --- | --- |
| GitHub | A login, or `org/team` for a team. Not an email address |
| GitLab | A username. Groups can't review. GitLab Free keeps one reviewer per merge request |
| Azure DevOps | An email address (the sign-in name), a display name, or a group or team |
| Bitbucket Cloud | A workspace member's nickname, display name, account id or UUID. Needs a workspace access token with the `account` scope |
| Bitbucket Data Center | A username |

A reviewer the host refuses (an unknown name, the pull request's own author, a
team where the host has none) never stops the others or the run: the pull
request opens, and the log names who couldn't be asked. This is separate from
Gustwork's own review inbox, which routes each pull request to one person in
Gustwork whatever the host does.
