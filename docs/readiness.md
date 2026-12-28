# Repo readiness

An agent is only as trustworthy as the checks around it. A coding agent can't
tell a correct change from a plausible one. The repository's own gates can:
the type checker, the linter, the tests, CI. Where those gates are weak, agent
pull requests get worse whichever model writes them, and humans end up doing
the checking.

Each workspace has a **Readiness** tab that scores those gates and links to the
fix. The worker refreshes every workspace daily (`GUSTWORK_READINESS_CRON`,
default `0 6 * * *`; `off` disables it). The tab's Refresh button asks for a new
report right away. Admins see each repository's level on Home, and a
session shows it above the plan until the workspace's first hand-off.

## Levels

| Level | Means |
| --- | --- |
| **Not ready** | No type checker or linter, no CI on the base branch, or CI so flaky (≥ 10 %) that its result means nothing. Fix this before handing off real work. |
| **Supervised** | Agents can work here, but some gates are weak or unmeasured. Review agent PRs closely. |
| **Ready** | Local checks, types and lint, CI speed, CI reliability and rules files are all good. |

A gate with no data yet shows **No data** and never counts against a repository.

## The gates

### Local checks

**Measured:** `.gustwork/config.yml` on the base branch lists checks (or, without
one, the legacy `.gustwork/lint.sh` exists), and the median time the blueprints'
`checks` step took over the last 28 days of agent runs. **Good:** present,
under 60 s. A config file that doesn't parse, or that lists no checks, counts
as "needs work".

Agents fix what they can run. Before every push, the `checks` step runs the
repo's autofix commands and checks from `.gustwork/config.yml` (see
[blueprints.md](blueprints.md#local-checks)), so mistakes get caught in the
sandbox instead of a CI round or a reviewer. Keep them fast and deterministic:
types, lint, formatting. Leave slow suites to CI. **Add local checks** on the
tab starts an agent run that writes the config and opens a PR. Pushes leave
the rest of `.gustwork/` (the agent's plan, notes and questions) out of commits,
but `.gustwork/config.yml` and `.gustwork/lint.sh` are committed like any other
file, even in repositories that gitignore `.gustwork/`.

### Types and lint

**Measured:** a type checker or linter config in the repo (tsconfig, ESLint,
Biome, mypy, Pyright, Ruff, Sorbet, RuboCop, golangci-lint, Clippy, Go,
Rust), wired into CI: a check named like lint or a type check (`lint`,
`typecheck`, `tsc`, `mypy`…), or such a command in the CI config
(`.github/workflows/*.yml`, `.gitlab-ci.yml`…), in which case every check on
the commit has to pass. **Good:** present and passing on the latest
base-branch commit.

A type checker answers in seconds and never guesses. It catches the
plausible-looking mistakes models make most: a wrong field name, a missing
argument, a call that doesn't exist. Stripe's agents lean on strict Sorbet for
the same reason. If your check has an unusual name, rename the job or give it
one that includes `lint` or `typecheck`.

### Test selection

**Measured:** `.gustwork/config.yml` has a `tests:` section (see
[test-selection.md](test-selection.md)), and the share of agent pushes over
the last 28 days whose tests were picked by selection rather than the full
suite. A push where selection found no affected test counts as selected; one
where selection couldn't answer and no full command is set doesn't count.
**Good:** more than 80 % of pushes. `select: off` counts as "needs work".

Running only the tests a change touches keeps CI fast enough for an agent to
iterate within its round limit.

### CI speed

**Measured:** for each of the last 30 base-branch commits, the wall-clock time
from the first check run starting to the last one finishing (first attempt of
each check, so a re-run the next day doesn't count as a day of CI), from the
GitHub Checks API. **Good:** p50 under 10 minutes.

Each CI round an agent waits on costs wall-clock time. Blueprints cap CI
rounds, so slow CI means fewer fix attempts and more work handed back to people.
Only check runs count: GitHub Actions and most CI apps report them. Legacy
commit statuses don't.

### CI reliability

**Measured:** the share of (commit, check) pairs over the same 30 commits where
the check failed and then passed on a re-run of the same commit. **Good:** under 2 %.

A flaky check either teaches agents (and people) to ignore red CI or burns the
agent's fix attempt on a failure it didn't cause. **Fix flaky tests** starts an
agent run on the worst offenders. It's told to fix causes (races, timing,
ordering, shared state, network) and not to hide them with retries or skips.
As with the flaky-test fixer, any push that deletes, skips, retries or weakens
a test is blocked and handed back to a person.

### Coverage

**Measured:** a coverage check in CI (Codecov, Coveralls, any check named
`coverage`) or a coverage config in the repo (`codecov.yml`, `.coveragerc`,
`.nycrc`, `.simplecov`). **Good:** reported. Trends per changed area come later.

Green CI only means something where tests exist. Untested code passes CI
whatever the agent changes.

### Rules files

**Measured:** `AGENTS.md`, `CLAUDE.md`, `.cursor/rules/`, `.cursorrules` or
`.github/copilot-instructions.md`, and how many are scoped to a directory.
**Good:** present.

Short, scoped rules files tell agents the repo's conventions instead of leaving
them to guess. Keep them short. More context isn't better.

### Agent outcomes

**Measured:** Gustwork's own implementation runs in this workspace over the last
28 days: the share handed back to a person (failed, needs you, or taken over), and CI
rounds per run, with the last 14 days compared to the 14 before. **Good:**
improving, or under 25 % handed back. Needs at least 3 finished runs.

This is the real test of the gates above. If agents keep handing work back,
open the runs and look at where they stopped: usually a gate that's missing or
too slow.

## Where it lives

- Scoring: `packages/core/src/readiness.ts` (pure, tested in `packages/core/test/readiness.test.ts`).
- GitHub history: `ForgeInsights` in `packages/core/src/ports.ts`, implemented by `GitHubForge`. It needs only the App's existing `contents` and `checks` read permissions.
- Job: `apps/worker/src/readiness.ts` on the `gustwork-readiness` queue. Reports are stored in `readiness_reports`, one row per refresh.
- Fix runs: `blueprints/readiness-fix.yaml` with `prompts/agents/readiness-fix.md`. Starting one needs the **Hand off to agents** permission. Refreshing needs **Start sessions**.
