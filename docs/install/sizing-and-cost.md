# Sizing and cost

Gustwork itself is small. What needs hardware is the agent runs: each one is a
sandbox that clones a repository, installs its dependencies and runs its tests.
Size for the number of runs you want at the same time; the rest wait in the
queue.

## Hardware per run

| | Per run at the same time | Gustwork itself |
| --- | --- | --- |
| CPU | About 1 vCPU on average, up to the limit (default 4) | About 1 vCPU (Postgres, web, worker) |
| Memory | About 3 GB on average, up to the limit (default `8g`) | About 2 GB |
| Disk | 1 to 5 GB while the run lasts | About 10 GB of images |

A monorepo with a heavy test suite needs more per run. The limits are
`GUSTWORK_SANDBOX_CPUS` and `GUSTWORK_SANDBOX_MEMORY` (or `sandbox.cpus` and
`sandbox.memory` in the Helm chart); how many runs go at once is
`GUSTWORK_WORKER_CONCURRENCY` (`worker.concurrency` × `worker.replicas`).

How many runs at once? Count on one to two at the same time for every ten
engineers who hand work to agents daily, and watch the queue on Admin → System
to adjust.

| Path | Runs at once | Machines | Rough cloud price a month (December 2026) |
| --- | --- | --- | --- |
| Small, trying it out | 1 | 2 vCPU, 4 GB, 40 GB disk (the installer refuses below 2 vCPU, 4 GB or 15 GB free) | $20 to $50 |
| Small, 5 to 15 people | 2 to 4 | 4 to 6 vCPU, 8 to 16 GB, 80 GB | $50 to $150 |
| Small, 15 to 30 people | 5 to 7 | 8 vCPU, 24 to 32 GB, 160 GB | $150 to $350 |
| Medium | 8 to 40 | Web and workers: 2 nodes of 4 vCPU, 16 GB. Sandboxes: about 1 vCPU and 3 GB per run, on nodes of 16 vCPU, 64 GB | Depends on the cluster |
| Large | 40 and more | The same per run, on a sandbox node pool that autoscales; cap it with `sandbox.resourceQuota` | Depends on the cluster |

The prices are on-demand list prices for a general-purpose server of that size
with its disk, as of December 2026: the low end at smaller cloud and VPS
providers, the high end at the large public clouds. Reserved or committed use
costs less. Add backup storage and model calls ([below](#model-cost-per-run)),
which are usually most of the bill.

Above about 40 runs at once, the database and the number of connections
matter too: see [scaling.md](../scaling.md) for load test results, team
limits and a highly available setup.

On Kubernetes each sandbox asks for only `250m` and `512Mi` so idle warm
sandboxes pack tightly; size the node pool for the averages above, not the
requests. Kata and gVisor add some overhead of their own; measure a few runs
before you settle the node size.

## Storage

- **Images:** about 10 GB for Gustwork and the default sandbox image, more for
  each environment image you add.
- **Repo snapshots** (warm starts): one per repository for each worker, the size
  of its checkout with dependencies, typically 1 to 5 GB; twice that while one is
  rebuilt. On Kubernetes they live in your registry.
- **Postgres:** plans, comments, run events and the code search index. Under
  1 GB a year for most teams, plus up to three times the indexed source for
  code search (at most 256 MB of source per repository). Give a medium install
  20 GB and let it grow.
- **Backups:** keep them off the machine, as long as you need run history and
  at least a year for the audit log.

The single-server sizing table and what fills the disk are in
[install.md](../install.md#sizing).

## Model cost per run

Model calls are most of the bill. Admin → Setup shows a rough cost per run
for the model you add, and after a few hand-offs the hand-off dialog shows an
estimate from your own last 20 runs. Before you have any, these are list
prices for a typical run, before prompt caching (which usually cuts input cost
a lot):

| Model | A plan (200k tokens in, 10k out) | An implementation run (1.5M in, 30k out) |
| --- | --- | --- |
| Claude Haiku 5.5 | about $0.03 | about $0.17 |
| Claude Sonnet 5.5 | about $0.50 | about $3.30 |
| Claude Opus 5.5 | about $1.00 | about $6.60 |

Add to that:

- **CI fix attempts**: one per run, at most, so CI runs at most twice (`maxRounds: 2`
  in `implement-plan.yaml`). The fix attempt is a shorter agent loop.
- **Preset reviewers**: three on every agent pull request (correctness, tests,
  security), on the model the workspace chooses for reviews. They read a diff
  rather than run a long loop, and a cheaper model is usually enough.
- **Automatic reviews** (the `review-pr` blueprint), which run four reviewers
  (correctness, tests, security, API design): about 240k tokens in and 16k
  out, so about $0.64 on Sonnet 5.5 and $1.28 on Opus 5.5 each, and again on
  each push. New workspaces review only pull requests from agents, once they
  are out of draft; automatic reviews of human pull requests are off by
  default. Choose "Every pull request" when creating the workspace or later
  under **Automatic reviews** on its page to turn them on, or "None" to turn
  automatic reviews off. Each review starts a sandbox; on a one-server install
  with one or two run slots they also queue in front of agent work. An install
  GitHub can't reach (`--domain localhost`) gets them too: it asks GitHub
  for new pull requests every 2 minutes instead of waiting for a webhook
  ([install.md](../install.md#trying-gustwork-on-a-laptop)).

For example, ten plans and hand-offs a day on Sonnet 5.5, about 220 a month,
come to roughly $1,000 a month before prompt caching, reviews included.

Admin → Setup asks for the organization's monthly budget right after the
model. It suggests one plan and hand-off per person per working day (22 a
month) at these prices, reviews included: about $100 a person on Sonnet 5.5
and $200 on Opus 5.5, so $400 for a team of four on Sonnet 5.5. The budget
alerts at 80% and 100% and does not block. Add budgets per team, or a blocking
one, in Admin → Usage ([access-and-budgets.md](../access-and-budgets.md)).

Each run is capped as well. A run stops at 6,000,000 tokens (four typical
implementation runs: about $13 on Sonnet 5.5 and $26 on Opus 5.5 before
caching) unless you change `GUSTWORK_RUN_TOKEN_BUDGET`. Admin → Usage → **Cap
per run** adds a dollar cap per organization; `GUSTWORK_RUN_BUDGET_USD` sets
one for the whole install and is the most an organization can choose. A PR
stack is one run: raise the token cap if your stacks are long.

Self-hosted models cost nothing per call in Gustwork's figures; their cost is
the GPUs they run on.

## Sandbox cost

Give each environment an hourly rate (Admin → Environments → **Cost** on each environment, or
`GUSTWORK_SANDBOX_HOURLY_RATE_USD`) and the Usage page shows sandbox time and
cost next to model spend. A budget counts model spend only, unless it is set to
count sandbox time too ([access-and-budgets.md](../access-and-budgets.md)).
