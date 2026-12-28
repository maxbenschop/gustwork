# Test selection

Before every push, Gustwork can run only the tests an agent's change can affect, in
the sandbox, after the repo's [local checks](blueprints.md#local-checks). A
broken test then reaches the agent in seconds, with one chance to fix it, instead
of after a CI round. With `ci_loop` capped at two rounds, that is the difference
between a run that spends its rounds on real problems and one that spends them
waiting.

Selection only decides what runs **in the sandbox**. It never skips or trims CI:
CI still runs everything and has the final say.

Stripe does the same at a much larger scale with Selective Test Execution, which
records which files each test opens and runs about 5% of tests per build on
average.

## Turning it on

Add a `tests` section to `.gustwork/config.yml` on the base branch:

```yaml
# .gustwork/config.yml
checks:
  - { name: typecheck, run: pnpm tsc --noEmit }
tests:
  select: auto                      # auto | command | off
  run: "pnpm vitest run {files}"    # {files}: the selected test files, shell-quoted
  full: "pnpm vitest run"           # optional: when selection can't answer
  maxFiles: 200                     # more selected than this: run `full` instead
  timeoutSeconds: 900
```

| Key | Default | Does |
| --- | --- | --- |
| `select` | `auto` | `auto` tries a coverage map, then the test runner, then file names. `command` asks your `selector`. `off` runs no tests here. |
| `run` | required | Runs the selected tests. `{files}` becomes the test files, `{dirs}` their directories (`./pkg/api`, for `go test {dirs}`). With neither, the files are appended. |
| `full` | none | Runs every test. Used when selection can't answer, or picks more than `maxFiles`. Without it, no tests run then, and the run says so. |
| `selector` | none | With `select: command`: prints the test files to run, one per line. It gets the same environment as checks (`GUSTWORK_CHANGED_FILES_PATH`, `GUSTWORK_BASE`). |
| `maxFiles` | 200 | Above this many selected test files, `full` runs instead. |
| `timeoutSeconds` | 900 | Time limit for the test command, enforced in the sandbox like checks. |
| `map` | none | Builds a coverage map (see below). |
| `mapTimeoutSeconds` | 3600 | Time limit for `map`. |

The tests run as one more check: in the `checks` step, before each PR of a
`stack`, and after each CI fix in `ci_loop`. If they fail, the agent gets the
output once, together with any failing checks, then everything runs again and
the work is pushed either way. The CI round count does not change.

`protectTests` ([blueprints.md](blueprints.md#options)) still applies: an agent
can't make the selected tests pass by deleting or skipping them.

## How tests are picked

`select: auto` uses the first of these that applies.

1. **A coverage map.** If Gustwork has a map for the merge base, or for one of the
   200 commits before it, a test runs when any file it touched changed. A
   changed file the map doesn't know (new since the map, or reached by no test)
   is matched by name instead, and the run says so.
2. **The test runner's own graph**, when the repository root uses one that has it:
   - vitest (in `package.json`): `vitest list --changed <merge base>`
   - jest (in `package.json`): `jest --listTests --findRelatedTests <changed files>`
   - pytest with [pytest-testmon](https://testmon.org) data (`.testmondata`): `pytest --testmon --collect-only`
3. **File names.** `src/foo.ts` runs `foo.test.ts` or `foo.spec.ts` in the same
   directory, its `__tests__`, or a mirrored tree (`src/a/foo.ts` ↔
   `test/a/foo.test.ts`), or the only test named after it anywhere. Python's
   `test_foo.py`, Go's `foo_test.go` and Java's `FooTest.java` count too. A
   changed Go file runs every `_test.go` in its package, and a changed
   directory's `__tests__` runs in full.

Whatever selected them, test files the change itself added or edited always run.

Some changes can affect every test, so `full` runs instead: a `package.json` or
lockfile, `tsconfig*.json`, a vitest, jest or babel config, `conftest.py`,
`pyproject.toml`, `go.mod`, `.gustwork/config.yml`, and the like.

If a selector fails (the runner's listing exits non-zero, or takes more than
5 minutes), Gustwork runs `full`, or nothing, and shows why. It never guesses.

Monorepos whose runner lives in each package, not at the root, can use
`select: command` with a script that knows the layout, or rely on a coverage map
or file names, which work across packages.

## On the run page

Each test run is a row in the activity, for example
"Ran 37 of 4,120 test files (selected by coverage map, 12.0s)". **Which tests,
and why** expands to each file and why it was picked: "covers src/refunds.ts",
"named after src/money.ts", "changed in this run". When the full suite or no
tests ran, the row says why: "Pnpm-lock.yaml changed, which can affect every
test", "No test depends on the changed files", "Vitest could not list the
affected tests: ...". The sidebar's **Local checks** lists the tests with their
time.

## Coverage maps

A coverage map lists, for one commit, which files each test file touched. It
catches what an import graph can't: fixtures, files read at runtime, code
reached through configuration. Gustwork keeps maps per repository and commit (the
30 newest), and uses the newest one at or before a run's merge base.

The format is JSON:

```json
{ "version": 1, "tests": { "tests/test_refunds.py": ["app/refunds.py", "app/money.py"] } }
```

Paths are relative to the repository root. A test file maps to every file any of
its tests executed. Up to 200,000 test files and 1,000,000 files fit.

### Built nightly

Set `tests.map` to a command that writes a map to `$GUSTWORK_TEST_MAP_PATH`. Every
night (03:00 UTC; set `GUSTWORK_TEST_MAP_CRON` on the worker to change it, or `off`)
the worker starts a `map-tests` run for each repository that sets it, unless
the base branch's tip already has a map or a map run is still going. The run
clones the base branch in the environment the workspace's agents last used,
runs the command, and stores the map. It calls no model. It shows on the Runs
page as "Test map", with the stored map's size.

For pytest with [pytest-cov](https://pytest-cov.readthedocs.io), copy
[`examples/coverage-py-test-map.py`](examples/coverage-py-test-map.py) to the
repository's `scripts/` and set:

```yaml
tests:
  run: "python -m pytest -q {files}"
  full: "python -m pytest -q"
  map: >-
    COVERAGE_CORE=ctrace python -m pytest -q --cov=. --cov-context=test --cov-report= &&
    python -m coverage json --show-contexts -o .gustwork/coverage.json &&
    python scripts/coverage-py-test-map.py .gustwork/coverage.json "$GUSTWORK_TEST_MAP_PATH"
```

`COVERAGE_CORE=ctrace` matters on Python 3.12 and later: coverage.py's default
there credits each line only to the first test that runs it, so later tests
would be mapped to too few files.

### Uploaded from CI

If your CI already runs the suite with per-test coverage, upload the map from
there instead, with the [`gustwork` CLI](integrations.md) and a token of a
[service account](integrations.md#service-accounts) with the `test-maps:write`
scope, ideally limited to the workspace it uploads for. Store the token as a CI
secret:

```bash
GUSTWORK_URL=https://gustwork.example.com GUSTWORK_TOKEN=$GUSTWORK_SERVICE_TOKEN \
  gustwork tests upload test-map.json --workspace acme/payments-api --commit "$GITHUB_SHA"
```

A person's API token works too, if that person has **Manage workspaces**.

`--commit` defaults to the checked-out commit. Upload from builds of the base
branch: a map is looked up by the commits before a run's merge base. Uploads are
limited to 50 MB and recorded in the audit log ("Test coverage map uploaded",
by the service account and the token it used).
The API is `POST /api/v1/test-maps` with `{ workspace, commit, map }`.

## Measurements

Measured on Gustwork's own repository (a pnpm monorepo: 15 packages, 81 vitest
test files), by replaying the files changed by each of the last 30 commits on
`main` against today's code, on an Apple M-series laptop.
[`scripts/measure-test-selection.ts`](../scripts/measure-test-selection.ts)
reproduces it:

```bash
packages/db/node_modules/.bin/tsx scripts/measure-test-selection.ts --commits 30
```

Per push, local test time and test files run:

| | Median time | 90th percentile | Median test files |
| --- | --- | --- | --- |
| Before: full suite every push | 19.1s | 19.1s | 80 |
| After: `select: auto` (vitest's graph; full on global changes) | 6.7s | 19.1s | 36.5 |
| Pushes without a global change (19 of 30) | 5.9s | | 32 |
| File names only (for comparison) | 3.3s | | 7 |

- 11 of the 30 commits changed a `package.json`, lockfile or `tsconfig`, so
  `auto` ran the full suite for them, as it should.
- Across all 30, `auto` ran 58% of the test files on average; on the other 19
  it ran a median of 32 of 80. Packages import `@gustwork/core` through one
  `index.ts`, so vitest relates a change in core to most tests that import it.
- Selecting by file name alone runs far fewer tests, but it misses tests that
  depend on a file without being named after it. Its recall against vitest's
  graph was not measured; prefer the runner or a coverage map where you have one.
- One commit (docs only) affected no tests and ran none.

Times include vitest's start-up in each package it runs in, which is most of a
small selection's cost here.

What wasn't measured: **CI rounds per run**, before and after. That needs agent
runs against a live repository with and without selection, which this change
doesn't include; the expected effect is fewer CI rounds spent on test failures
an agent could have seen locally. Gustwork's `main` is squash-merged, so each of
these commits is a whole feature (median 26.5 files changed), much
larger than a typical agent push; smaller pushes select fewer tests.
