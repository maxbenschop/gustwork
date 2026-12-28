# End-to-end acceptance suite

The unit tests prove the pieces. This suite proves the flow: a fresh install
from the container images, first-run setup, a repository connected, and then
real agents planning, implementing, pushing, waiting for CI and getting
reviewed, driven through the web app the way a person uses it.

It lives in [`e2e/`](../e2e) and runs nightly on preview, the default branch,
and after every release (`.github/workflows/e2e.yml`). The manual checklist
for what a browser test can't judge is [docs/qa.md](qa.md).

## What it runs

| Scenario | What it proves |
| --- | --- |
| `00-setup` | Fresh install: setup code from the server log, GitHub connected, model added and tested, the fixture connected as a workspace, a teammate invited and signed in, a Slack channel mapped |
| `10-plan-to-pr` | Research, plan, comment on a passage, revise, teammate approves, hand off, sandbox, local checks and selected tests, push, draft pull request, CI loop, AI review, a person merges, Gustwork follows the merge |
| `20-pr-stack` | A plan handed off as a stack: two pull requests, the second based on the first, CI and review on each |
| `30-question` | The agent stops to ask, the answer is given in the session, and it continues on the same branch |
| `40-ci-fix` | CI fails on the first push and the agent fixes it |
| `50-cancel` | Cancelling mid-run stops the agent, removes the sandbox and pushes nothing |
| `60-take-over` | A person takes over the sandbox in the browser terminal, changes a file and hands back; the change is in the pull request |
| `70-github-issue` | An issue labelled `gustwork` starts a plan session and gets a comment back |
| `80-slack` | A mention in a mapped Slack channel starts a plan session and the thread follows it (Slack is mocked) |

What is real: the images, the database, the worker, the sandboxes, the model,
GitHub, GitHub Actions on the fixture. What is not:

- **Slack** is a small mock of its Web API (`e2e/src/slack-mock.ts`). Gustwork's
  own Slack code runs against it through `GUSTWORK_SLACK_API_URL`.
- **Webhook delivery.** GitHub and Slack can't reach an install on a CI
  runner, so the suite delivers those events itself, signed with the secrets
  it gave the install. The issue, the pull request and the merge they
  describe are real.

## The report

Every run writes `e2e/results/`:

| File | What |
| --- | --- |
| `report.md`, `report.json` | Per scenario: pass or fail per step, wall time, model cost, CI rounds, pull requests. Per run: status, cost, tokens, CI rounds |
| `runs/<run id>.md` | A run's timeline, one line per event; `.json` has the full events |
| `logs/` | Web and worker logs, and for a failed scenario the last 800 lines at the time it failed |
| `playwright/` | Browser traces and screenshots of failures. `00-setup` has a screenshot only: a trace would hold the model API key it types |
| `trend.json`, `trend.md` | One entry per suite run: result, wall time, cost, CI rounds, which scenarios failed |

A failing step in the report names the run it was waiting on and links that
run's timeline and events, the logs, the browser trace and the pull request;
the end of the timeline is printed under it. In CI the report is the job
summary (there the files are named by their path in the artifact, not linked), the files are the `e2e-results` artifact, and the trend is carried
from run to run in the `e2e-trend` artifact (kept 90 days).

CI rounds per run are counted from the engine's own `CI round N: success` or
`failure` lines, so the trend shows how often agents need more than one.

## The fixture repository

[`e2e/fixture/`](../e2e/fixture) is a small TypeScript and Python library
with tests, a CI workflow, an `AGENTS.md` and a `.gustwork/config.yml`. The
suite force-pushes it to the fixture repository's default branch before every
run, closes what earlier runs left open and deletes their `gustwork/` branches,
so each night starts from the same commit. Its CI has one job no local check
covers (a change under `py/tally` needs a line in `py/CHANGELOG.md`); that is
what fails the first push in `40-ci-fix`.

To change what agents are asked to work on, change `e2e/fixture/` here. The
repository on GitHub is only where it runs.

Gustwork commits everything in the sandbox's working tree, so the fixture's
`.gitignore` must cover whatever its checks and tests leave behind. A stray
file under `py/tally` would fail the changelog job in every scenario.

Because the reset can't be undone, the suite first checks that
`GUSTWORK_E2E_REPO` is the fixture: the repository must have the
`.gustwork-e2e-fixture` file on its default branch, or have no commits yet (the
first publish). Otherwise it stops before changing anything. To turn a
repository that already has commits into the fixture, run once with
`GUSTWORK_E2E_ADOPT_REPO=<owner>/<name>`.

### Setting it up, once

1. **Create the repository**, for example `<org>/gustwork-e2e-fixture`, empty
   (no README or licence, so it has no commits),
   with Actions enabled and no branch protection on the default branch.
   Public is simplest: anyone's token can read its check results.
2. **A token for the suite** (`GUSTWORK_E2E_GITHUB_TOKEN`), from a machine
   account if you have one. It plays the people in the story: it pushes the
   fixture (including its workflow file), opens the issue, takes the pull
   request out of draft and merges it. A classic token needs the `repo` and
   `workflow` scopes. A fine-grained token, limited to the fixture, needs
   write access to Contents, Workflows, Pull requests and Issues. Gustwork
   never gets this token.
3. **A GitHub App for Gustwork**, created as the README describes, installed on
   the fixture repository only. Its ID and private key are
   `GUSTWORK_E2E_GITHUB_APP_ID` and `GUSTWORK_E2E_GITHUB_APP_PRIVATE_KEY`. Use an
   App of its own, not the one a real install uses.
4. **A model key** (`GUSTWORK_E2E_MODEL_API_KEY`) with a spend limit. The
   default model is `claude-haiku-5-5`; each run is also capped at
   `GUSTWORK_RUN_BUDGET_USD` (2 unless set).
5. Publish the fixture and watch its own CI pass before pointing Gustwork at it:

   ```sh
   GUSTWORK_E2E_REPO=<org>/gustwork-e2e-fixture GUSTWORK_E2E_GITHUB_TOKEN=... pnpm --filter @gustwork/e2e fixture:publish
   ```

6. **In this repository's settings**, add the variable `GUSTWORK_E2E_REPO`
   (`<org>/gustwork-e2e-fixture`) and the four secrets above. The workflow does
   nothing until the variable is set.

## Running it

```sh
pnpm --filter @gustwork/e2e exec playwright install chromium   # once

export GUSTWORK_E2E_REPO=<org>/gustwork-e2e-fixture
export GUSTWORK_E2E_GITHUB_TOKEN=...          # the suite's token
export GUSTWORK_E2E_MODEL_API_KEY=...
export GITHUB_APP_ID=... GITHUB_APP_PRIVATE_KEY="$(cat app.pem)"   # Gustwork's App; or GITHUB_TOKEN for a local try

pnpm --filter @gustwork/e2e e2e               # builds the images, installs, runs everything
pnpm --filter @gustwork/e2e e2e:report        # writes report.md and adds to trend.json
```

The suite installs Gustwork into `e2e/.stack/install` (the published
`docker-compose.yml`, a generated `.env`, and an override for ports and
images) as the compose project `gustwork-e2e`, and removes it afterwards with
its database. It needs Docker and ports 3000, 3200, 2222, 5432 and 3999 free.
A full run takes about an hour and a few dollars of model usage.

One scenario: `pnpm --filter @gustwork/e2e e2e tests/40-ci-fix.spec.ts` (setup
runs first on its own). `pnpm --filter @gustwork/e2e test` runs only the unit
tests of the suite's own code (report, trend, release gate, settings, install
files, Slack mock) and needs none of the above.

| Setting | Default | What |
| --- | --- | --- |
| `GUSTWORK_E2E_REPO` | required | The fixture repository, `owner/name` |
| `GUSTWORK_E2E_GITHUB_TOKEN` | required | The suite's own GitHub access |
| `GUSTWORK_E2E_MODEL_API_KEY` | required | Key for the model the agents use |
| `GITHUB_APP_ID`, `GITHUB_APP_PRIVATE_KEY` | required for compose | Gustwork's App, written into the install's `.env`. `GITHUB_TOKEN` works for a local run, without the App-only parts of setup |
| `GUSTWORK_E2E_GITHUB_URL` | `GITHUB_URL`, else `https://github.com` | A GitHub Enterprise Server's web URL, `https://ghe.internal`. Used for the suite's own GitHub access and written into the install as `GITHUB_URL` |
| `GUSTWORK_E2E_GITHUB_API_URL` | `<web URL>/api/v3`; without a web URL `GITHUB_API_URL`, else `https://api.github.com` | The same server's API. Written into the install as `GITHUB_API_URL` |
| `GUSTWORK_E2E_IMAGES` | `build` | `build` builds from the checkout; `local` uses `gustwork-web:e2e`, `gustwork-worker:e2e` and `gustwork-sandbox:e2e` as already built; anything else is a published version (`1.4.2`, `latest`) |
| `GUSTWORK_E2E_REGISTRY` | unset: `ghcr.io/maxbenschop` | Where a published version is pulled from, `registry.internal/gustwork`. Written into the install as `GUSTWORK_REGISTRY`. `GUSTWORK_POSTGRES_IMAGE`, when set, is passed on as it is |
| `GUSTWORK_E2E_MODEL`, `_MODEL_PROVIDER`, `_MODEL_PROTOCOL`, `_MODEL_BASE_URL` | `claude-haiku-5-5`, `Anthropic`, `anthropic`, `https://api.anthropic.com` | The model. `_MODEL_PROTOCOL=openai` for an OpenAI-compatible endpoint |
| `GUSTWORK_E2E_WORKERS` | `3` | Scenarios running at once; each has a sandbox and an agent |
| `GUSTWORK_E2E_SCENARIO_MINUTES` | `45` | Time limit for one scenario |
| `GUSTWORK_E2E_ADOPT_REPO` | unset | `<owner>/<name>`, the same as `GUSTWORK_E2E_REPO`: lets the suite overwrite a repository that has commits but isn't the fixture yet |
| `GUSTWORK_E2E_KEEP` | unset | `1` leaves the install running afterwards, to look around |
| `GUSTWORK_E2E_WEB_PORT`, `_ATTACH_PORT`, `_SSH_PORT`, `_POSTGRES_PORT`, `_SLACK_PORT` | 3000, 3200, 2222, 5432, 3999 | Host ports |
| `GUSTWORK_E2E_STACK` | `compose` | `external`: Gustwork already runs at `GUSTWORK_E2E_URL`, fresh and not set up. Also set `GUSTWORK_E2E_DATABASE_URL`, and `GUSTWORK_E2E_WEB_LOG` (a file the web app logs to, for the setup code) |

## On a network without internet access

The suite can run against a GitHub Enterprise Server and a model server on
your own network. With the settings below, nothing in it calls github.com,
api.github.com, ghcr.io or a model provider. The suite drives GitHub only:
Gustwork also works with GitLab, Azure DevOps and Bitbucket
([code-hosts.md](code-hosts.md)), but the suite cannot run against them yet.
What Gustwork needs on such a network is in [air-gapped.md](air-gapped.md).
Before you set all of this up, `scripts/offline-e2e-k8s.sh` checks the install
on your cluster against stand-ins for the forge and the model
([air-gapped.md](air-gapped.md#checking-an-install)).

```sh
export GUSTWORK_E2E_GITHUB_URL=https://ghe.internal          # API: https://ghe.internal/api/v3
export GUSTWORK_E2E_REPO=<org>/gustwork-e2e-fixture
export GUSTWORK_E2E_GITHUB_TOKEN=...                         # a token made on the server
export GITHUB_APP_ID=... GITHUB_APP_PRIVATE_KEY="$(cat app.pem)"   # an App made on the server

export GUSTWORK_E2E_MODEL_PROTOCOL=openai
export GUSTWORK_E2E_MODEL_BASE_URL=http://models.internal:8000/v1
export GUSTWORK_E2E_MODEL=<the model's name on that server>
export GUSTWORK_E2E_MODEL_PROVIDER=Local
export GUSTWORK_E2E_MODEL_API_KEY=...                        # any value if the server checks none

export GUSTWORK_E2E_IMAGES=1.4.2 GUSTWORK_E2E_REGISTRY=registry.internal/gustwork
export GUSTWORK_POSTGRES_IMAGE=registry.internal/library/postgres:17
```

- **GitHub Enterprise Server.** `GUSTWORK_E2E_GITHUB_URL` is the server's web
  URL. The API URL is taken to be `<web URL>/api/v3`; set
  `GUSTWORK_E2E_GITHUB_API_URL` if yours differs. The suite uses both for its
  own calls, for pushing the fixture and for checking that pull request links
  point at your server, and writes them into the install as `GITHUB_URL` and
  `GITHUB_API_URL`. Without the two settings it reads `GITHUB_URL` and
  `GITHUB_API_URL` themselves. When `GUSTWORK_E2E_GITHUB_URL` is set, a
  `GITHUB_API_URL` in the environment is ignored (a CI runner sets its own).
- **The fixture, the token and the App** are set up as above, on the server:
  the repository, a personal access token for the suite, and a GitHub App for
  Gustwork created on the server and installed on the fixture.
- **CI on the fixture** needs GitHub Actions enabled on the server and a
  runner that takes `runs-on: ubuntu-latest` jobs (a self-hosted runner with
  that label), with `bash`, `git` and `python3`. The workflow uses
  `actions/checkout@v4` and `actions/setup-node@v4` with Node 24. Both actions
  have to exist on the server: the `actions` organisation synced with
  `actions-sync`, since GitHub Connect needs github.com. `setup-node`
  downloads Node unless the runner's tool cache already has Node 24, so fill
  the tool cache first. Publish the fixture and watch its CI pass before
  running the suite.
- **The model** is any server with OpenAI's Responses API and Chat Completions
  ([air-gapped.md](air-gapped.md#5-a-self-hosted-model)) that Gustwork's
  containers can reach. It has to be good enough to do the fixture's tasks:
  plan, change TypeScript and Python, fix a failing CI job, write a review. A
  weak model fails scenarios for reasons that have nothing to do with the
  install.
  `localhost` in the base URL means the container, not your machine; use
  `host.docker.internal` for a server on the host.
- **Images.** A published version comes from `GUSTWORK_E2E_REGISTRY`, which
  must hold `gustwork-web`, `gustwork-worker` and `gustwork-sandbox` at that
  version, and Postgres from `GUSTWORK_POSTGRES_IMAGE`. Or load the images
  with `docker load`, tag them `gustwork-web:e2e`, `gustwork-worker:e2e` and
  `gustwork-sandbox:e2e`, have `postgres:17` on the machine too, and set
  `GUSTWORK_E2E_IMAGES=local`; then nothing is pulled. The default, `build`,
  needs base images and packages from the internet.
- **The suite's own packages and browser.** `pnpm install` needs an npm
  mirror. Playwright's Chromium has to be there before the run; the suite
  never downloads it. Either point the download at a mirror
  (`PLAYWRIGHT_DOWNLOAD_HOST=https://mirror.internal pnpm --filter @gustwork/e2e exec playwright install chromium`),
  or run that install on a machine with internet and the same operating
  system, with `PLAYWRIGHT_BROWSERS_PATH=<directory>`, copy the directory
  over and set `PLAYWRIGHT_BROWSERS_PATH` to it for the run. The browsers
  must come from the same Playwright version as the suite's.
- **Certificates.** For a server with a certificate from your own authority,
  set `NODE_EXTRA_CA_CERTS` for the suite's calls and `GIT_SSL_CAINFO` (or
  the system trust store) for its `git push`.
- **A Kubernetes cluster.** Install Gustwork on the cluster as
  [deploy-kubernetes.md](deploy-kubernetes.md) and [air-gapped.md](air-gapped.md)
  describe, with the GitHub settings in its own configuration, and run the
  suite with `GUSTWORK_E2E_STACK=external`, `GUSTWORK_E2E_URL`,
  `GUSTWORK_E2E_DATABASE_URL` and `GUSTWORK_E2E_WEB_LOG`. The suite then
  installs nothing and pulls no images; it must be able to reach the web app
  and the database, and the install must be able to reach the Slack mock on
  the machine running the suite (`GUSTWORK_SLACK_API_URL` in the install,
  `http://<that machine>:3999/api`). The install also needs the secrets the
  suite signs with: `GITHUB_WEBHOOK_SECRET` and `GUSTWORK_SLACK_SIGNING_SECRET`
  set to the same values on both sides, and `GUSTWORK_SLACK_BOT_TOKEN=xoxb-gustwork-e2e`.
- **Inside sandboxes.** The fixture has no dependencies, so its checks and
  tests install nothing. A repository of your own that runs `npm install` or
  `pip install` in the sandbox needs a mirror: [air-gapped.md](air-gapped.md).

Slack is a mock on the machine running the suite and webhooks are delivered
by the suite, so neither needs anything outside your network.

## The release gate

A stable release needs the last seven scheduled runs of this suite on preview
to have passed, the newest within 36 hours. `scripts/e2e-release-gate.mjs` checks
it and the release workflow runs it before any image is pushed. Check before
you tag:

```sh
GITHUB_REPOSITORY=<org>/gustwork GITHUB_TOKEN="$(gh auth token)" pnpm --filter @gustwork/e2e release:gate
```

The gate applies once `GUSTWORK_E2E_REPO` is set; until then the release
workflow only warns. Pre-releases are not gated. To let one release through
(a security fix while the fixture's CI is down), set the repository variable
`GUSTWORK_E2E_GATE` to `off` and remove it afterwards.

## When it fails

1. Open the job summary. The failing step says what it expected, and the last
   events of the run it was waiting on are printed below it.
2. `runs/<id>.md` in the `e2e-results` artifact is the run's whole timeline;
   the worker log next to it has what the timeline doesn't.
3. For a failure in the browser, `pnpm --filter @gustwork/e2e exec playwright show-trace <trace.zip>`
   replays it.
4. The pull requests and branches of the failed run stay on the fixture until
   the next run resets it.

A renamed button or label is fixed in one place: every selector is in
`e2e/src/gustwork.ts` (and `e2e/tests/00-setup.spec.ts` for setup).

Agents are not deterministic. The scenarios assert outcomes (a pull request
with these files, CI green, a review posted), not wording. A scenario that
fails one night in ten for a reason of the agent's is a finding about the
product; the trend is where it shows.
