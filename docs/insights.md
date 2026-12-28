# Insights

Settings > Insights shows what agent work delivered: how many pull requests agents opened and
got merged, how fast, how much rework they needed, and who uses Gustwork. Settings > Usage shows
what it cost; Insights puts the outcomes next to it, and both use the same runs and model calls.

Filter by period (the last 30 or 90 days, or one of the last six months), team, workspace and
blueprint. The same figures are available as CSV and through the API.

## Who sees what

- **View usage** opens Insights (owners, admins and members have it).
- **Manage budgets** shows every team, and workspaces without a team.
- A business unit's admin also sees the workspaces of their unit's teams
  ([business-units.md](business-units.md)).
- Everyone else sees only the workspaces of their own teams, whatever the filters or the API
  ask for. A revert or fix from a workspace you can't see still counts as a follow-up, without its
  link.

## The figures

| Figure | What counts |
| --- | --- |
| Runs handed off | Runs created in the period |
| PRs opened, merged, closed without merge | Agent PRs by the time of that event, as GitHub shows it |
| Merge rate | Merged / (merged + closed without merge), of PRs decided in the period |
| Hand-off to PR | From the run's creation to its PR being opened; median and p75, for PRs opened in the period |
| PR to first review | From the PR being opened to the first review by a person on GitHub |
| PR to merge | From the PR being opened to its merge |
| Over review SLA | PRs opened in the period that waited longer than the review SLA (`GUSTWORK_REVIEW_SLA_HOURS`, default 4) for a first review, including ones still waiting |
| Runs that needed a person | Runs in which the agent asked a question, someone took over, or that ended needing a person |
| CI rounds per run | `CI round N` steps the engine waited on, averaged over runs that waited on CI |
| Merged PRs needing follow-up | Merged PRs whose deploy failed or was rolled back (docs/deploys.md), or that a later PR in the same repository reverted (`Revert …` naming its title or number) or fixed (a title with "fix" touching one of its files, not counting lockfiles, package manifests and changelogs) within 7 days |
| Active people | People who started a run, wrote in a session or reviewed a plan |
| Plans written, approved | Plans with a version written, or an approval given, in the period |
| Cost per merged PR | Model spend and sandbox cost of the runs handed off in the period, over the PRs merged in it |

"Open agent PRs per week" shows, per workspace, the agent PRs open (not merged or closed) at the end of
each of those 12 weeks: the review backlog a workspace's review cap is about (docs/access-and-budgets.md,
"Review capacity"). Approval times aren't kept, so an approved PR counts until it merges.

Run figures count in the period the run was handed off; PR figures on the day of their own event.
"PRs merged per week" and "Active people per week" cover the 12 weeks up to the end of the period.

Limits: only PRs agents opened count. Reverts and fixes are recognized only among PRs Gustwork
knows about, so a fix someone pushed straight to the branch, or opened outside Gustwork, is not
seen. Active people and plans are not narrowed by the blueprint filter.

Merge and close times come from GitHub: the merge webhook (docs/deploys.md) and the review sync,
which records the `merged_at` and `closed_at` GitHub reports. A PR merged before the sync recorded
them (or whose webhook was missed) and that has only a closing time counts as merged at that time.

## Checking the numbers against GitHub

"Export PRs" (`/admin/insights/export?what=prs`) lists every agent PR behind the figures with the
timestamps used: handed off, opened, first review, merged, closed, and its follow-up. Each has its
GitHub URL, so a sample can be compared with GitHub's own pages. "Export CSV" gives the figures per
team and in total.

## API

```
GET /api/v1/insights?period=30d|90d|YYYY-MM&team=<id|none>&workspace=<id>&blueprint=<name>&followUpDays=7&prs=1
Authorization: Bearer <token from gustwork login>
```

Returns the totals, one entry per team and per cost centre (`costCentres`), the weekly trend and active people per team and week.
Durations are hours and money USD; a figure without data is `null`. `prs=1` adds the PR list.
Visibility is the same as on the page.

## Monthly digest

At 07:00 UTC on the first of each month the worker emails each organization's owners and admins
last month's figures, next to the month before, with a link to the month on Insights. It needs
email (Admin → Security → Email, or `GUSTWORK_SMTP_URL`), and nothing is sent for a month without agent work.
`GUSTWORK_INSIGHTS_DIGEST=off` on the worker turns it off.
