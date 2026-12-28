# Reviewer evals

Before you trust an AI reviewer, or change its prompt, replay it over pull
requests whose answer you already know. Stripe did the same with its coding
agents: test against real changes that caused problems in the past.

Everything lives under **Settings → Reviewers**.

## The pieces

- **Reviewer.** A preset in `prompts/reviewers/<name>.md`. That file is the
  **Built-in** version. You can save more versions (v1, v2, …) in Gustwork and
  **promote** one: real reviews (`review` and `stack` blueprint steps) then use
  the promoted prompt instead of the file. **New reviewer** saves a reviewer
  in Gustwork instead, with no file and no Built-in version: its first version
  is live at once. One owned by a business unit is managed by that unit's
  admins and offered only in the unit's workspaces (gustwork#220,
  `custom_reviewers`). **Delete reviewer** (on its Overview) removes a saved
  reviewer with its versions, and takes it out of every workspace's review
  settings and team's defaults; past evals keep their results. Presets are
  files and can't be deleted. Runs drop any name that is neither a preset nor
  a saved reviewer.
- **Eval set.** Past pull requests, each of one type:
  - **Caused incident.** You mark the **culprit**: the lines in the diff that
    caused the problem, and one sentence on what went wrong.
  - **Clean.** Nothing went wrong. Comments on these measure noise. Aim for
    twice as many clean as incident PRs.
- **Eval.** Up to three versions of one reviewer replayed over a set. The live
  version, when picked, is the baseline the others are compared with.

## How a pull request is replayed

Adding a PR by number or URL makes the worker fetch it once from the git host:
its title, head commit and diff (base...head at the PR's own head commit, so no
later history). The diff is stored, so the eval still runs after the branch is
deleted. Replaying needs no sandbox: a reviewer is one model call over a diff,
exactly as in a real review, and nothing is posted to GitHub.

In an eval the reviewer prompt gets one extra instruction: answer as a JSON
list with a file, a quoted line and a comment per issue. Gustwork finds the
quoted line in the diff to place the comment (models copy text more reliably
than they count lines).

## Scoring

| Outcome | Meaning |
| --- | --- |
| **Caught** | A comment within 5 lines of the culprit that the judge (a second model call) agrees describes the bug. |
| **Missed** | No such comment on an incident PR. |
| **Needs label** | A clean PR has comments nobody has labelled yet. |
| **Noise** | A clean PR has a comment a person labelled noise. |
| **Clean** | A clean PR with no comments, or only valid ones. |
| **Error** | No verdict: the review was cut off, empty or not in the format asked for, or the judge said neither yes nor no. It is left out of the other figures; open the PR for the reason. |

A person's label on a comment always wins over the judge: **Describes the
culprit**, **Valid, not the culprit** or **Noise**. False positives per PR is
the number of comments labelled noise divided by the number of clean PRs.

Below the key figures, **As line comments in a real review** shows what the
default review settings do to each version's comments: how many would be line
comments (blocking and should-fix; nits go in a collapsed part of the summary),
how many incident PRs are still caught by a line comment, and the false
positives per PR that remain as line comments (`signalAt` in
`packages/core/src/evals.ts`). Compare it with the key figures to see the noise
the threshold removes and the catches it hides. The reviewer assigns the
severity, so a version that calls a real bug a nit shows up here.

The results page shows the key figures per version and a table with one row per
PR and one column per version. Filter it to regressions, improvements, PRs
missed by every version, or PRs that need a label; open a row to read the
culprit and each version's comments side by side.

## Who can do what

"Manage reviewers" (owners and admins by default) is needed to create
reviewers, save versions, build eval sets, run evals, label comments and
promote. A business unit's admins hold it for the unit's own reviewers only:
they create them and save and promote their versions, but evals use the
organization's eval sets and budget and still need the role. Everyone who can view
workspaces can read sets and results.

An eval set can hold pull requests of any workspace, and nobody reads code of a
workspace they can't open. Sets, results and single cases show only the pull
requests of workspaces you can open and say how many more there are; the key
figures count them all. Adding a pull request, changing one, and starting an eval
need access to every workspace involved.

Creating a reviewer, saving a version, promoting one, starting an eval and deleting an eval set are
recorded in the audit log. Editing an eval set (adding or removing PRs, marking
a culprit, labelling a comment) is not: it changes no setting and spends nothing.

## How it runs

The web app only writes rows and enqueues jobs on the `gustwork-evals` queue
(`{ kind: "import", caseId }` and `{ kind: "run", evalRunId }`); the worker
does the GitHub and model calls (`apps/worker/src/evals.ts`). The scoring is
pure code in `packages/core/src/evals.ts`.

An eval is one queue job, however long it takes. The queue is created with
`EVAL_QUEUE_OPTIONS` (a 12-hour expiry and a 60-second heartbeat) instead of
pg-boss's 15-minute default, which would retry a long eval while it was still
running. When a worker dies mid-eval, the missing heartbeat hands the job to
another worker about a minute later, and it continues from the stored results:
no review is replayed twice. A PR removed from the set during an eval is
dropped from that eval; the rest carry on. Deleting the whole set stops the
eval: at most the three reviews already in flight are still paid for.

### Model calls and cost

An eval calls the model through the model gateway with its own key, like a run
does. Every call is a row in `model_calls` with `eval_run_id` set (and no
`run_id`), so eval spend is priced and shows in the totals on Settings > Usage.

- You can only start an eval with a model your teams may use, and not while a
  blocking organization budget is used up.
- Eval spend counts towards organization and provider budgets. An eval belongs
  to no workspace, so no team budget sees it.
- One eval may use as much as one run (`GUSTWORK_RUN_TOKEN_BUDGET`, and the
  organization's cap per run or `GUSTWORK_RUN_BUDGET_USD`). Over that, it stops as failed with the reason; the
  reviews already stored are kept.

## Not built yet

- Suggesting PRs from reverts, and culprits that span several PRs.
- A cost estimate before an eval starts, and the cost of each eval on its results page.
  The calls are priced and stored per eval; nothing shows them per eval yet.
- Real reviews now ask the reviewer for JSON in their own format (`REVIEW_FORMAT`), with a
  severity per finding. An eval adds a different instruction (`EVAL_OUTPUT_FORMAT`) to the same
  prompt, so it scores what the prompt finds, not how real reviews word it. The severity is the
  one thing both share, which is what the line-comment figures go by.
- The line-comment figures use the default threshold, not a workspace's own, and don't replay
  the cap on line comments or the follow-up on earlier findings.
- Running each PR several times to show the spread between runs.
- Shadow mode (a reviewer that posts only in Gustwork) and a rule that a reviewer
  needs a recent eval before it may post to GitHub. The reviewers list only
  shows whether the live version has an eval from the last 30 days.
- Flagging public repositories, whose fixes may be in the model's training data.
