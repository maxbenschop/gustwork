# Scaling and high availability

How far one Gustwork install goes, where it runs out first, and how to set
it up so that losing a machine loses no work. For hardware per run and model
cost, see [install/sizing-and-cost.md](install/sizing-and-cost.md); for
backups and recovery objectives, [backup-and-restore.md](backup-and-restore.md).

## What has to scale

Two parts, sized separately:

- **Sandboxes.** Each run is a sandbox that clones, installs and tests. This
  is most of the hardware, and it scales out: more sandbox hosts, or a node
  pool that autoscales. Nothing in Gustwork is shared between sandboxes.
- **The control plane.** Web replicas, workers and Postgres: the run queue,
  heartbeats, run events and model calls, and the live session pages people
  watch. Everything goes through Postgres, so Postgres is what to watch.

The load test below measures the control plane.

## The load test

`apps/worker/scripts/load-test.ts` queues a burst of runs and executes them
with the workers' real code paths against a real database, while web replicas
serve open session pages:

- **Real:** migrations, the pg-boss run queue, fair queueing between teams,
  the durable-run heartbeats and the reaper, shutdown hand-off, every
  `run_events` and `model_calls` write a run makes, and live sessions (each
  web replica listens on the session channel and reruns the session page's
  queries for every open page on every signal; real browsers reload at most
  about once a second, so this is harsher than real use).
- **Mocked:** the sandbox, the model and the code host. A run is a number of
  steps, each a few mock model calls that take their time; the run ends with
  a pull request URL.

During the test it kills one worker with SIGKILL (a crash), stops another
with SIGTERM (a deploy: the worker hands its runs back) and kills one web
replica, and starts a replacement for each, as Kubernetes would. Then it
checks that every run finished, that every step of every run finished, and
that a team's limit held. It exits 1 if a run was lost.

Run it against a database of its own (it refuses a database with other
organizations in it, since it deletes runs):

```sh
createdb gustwork_loadtest
DATABASE_URL=postgres://…/gustwork_loadtest LOAD_HISTORY_RUNS=100000 \
  pnpm --filter @gustwork/worker load-test
```

| Setting | Default | |
| --- | --- | --- |
| `LOAD_RUNS` | 500 | Runs queued in one burst |
| `LOAD_WORKERS` | 4 | Worker processes |
| `LOAD_SLOTS` | runs ÷ workers | Runs each worker takes at once |
| `LOAD_WEB_REPLICAS`, `LOAD_VIEWERS` | 2, 200 | Web replicas, and the open session pages between them |
| `LOAD_TEAMS`, `LOAD_TEAM_CAP` | 10, 20 | Teams; the first queues a third of the runs, first, with this limit |
| `LOAD_STEPS`, `LOAD_CALLS`, `LOAD_STEP_MS` | 4, 4, 8000 | The shape of a run |
| `LOAD_KILL_WORKER_AT`, `LOAD_STOP_WORKER_AT`, `LOAD_KILL_WEB_AT` | 12, 18, 15 | Seconds after the burst; 0 skips the fault |
| `LOAD_HISTORY_RUNS`, `LOAD_HISTORY_EVENTS` | 0, 20 | Finished runs to fill the tables with first, kept between tests |
| `LOAD_POOL_MAX` | 6 | `GUSTWORK_DB_POOL_MAX` for each process |
| `LOAD_REPORT` | `load-test-report.md` | Where the results go |

## Results

Measured on 2026-12-04 on one laptop (Apple silicon, 8 cores, 16 GB, everything in one
Docker host, Postgres 17 with `max_connections` 100), with the defaults
above and `LOAD_HISTORY_RUNS=100000`: the tables held 100,000 finished runs
and 2 million run events before the burst.

**Setup:** 500 runs queued at once in 10 teams (Team 1 queued the first
third and is limited to 20 runs at once), 4 workers taking 125 runs each,
2 web replicas with 200 open session pages. A run is 4 steps of 4 mock model
calls, 32 seconds.

**Faults:** at 12 s worker 1 was killed (SIGKILL), at 15 s web replica 1 was
killed, at 18 s worker 2 was stopped (SIGTERM); each was replaced.

| Result | |
| --- | --- |
| Runs succeeded | **500 of 500**; no step finished twice, none missing |
| Runs resumed after the crash | 91 (worker 1's runs, picked up by the reaper within 45 to 60 s) |
| Runs handed off by the stopped worker | 88 (picked up at once) |
| Runs executing at once, peak | 353 (all but Team 1's held runs), reached within 5 s of the burst |
| Team 1 executing at once, peak | 20, its limit |
| Queue wait, other teams | p50 1.3 s, p95 2.1 s |
| Queue wait, Team 1 | p50 132 s, p95 260 s: waiting for its own runs, as intended |
| Live session pages | 3,434 reloads; signal to fresh data p50 2 ms, p95 6 ms, p99 13 ms, also across the web replica kill |
| Throughput | about 100 runs a minute; the wall time (310 s) is Team 1's backlog at 20 at a time |
| Database | 53 connections at peak, about 1,050 transactions a second (3 a second per running run: heartbeats, events, model calls, notifications) |

**The new indexes,** measured on the same 2 million events and 100,000 runs:

| Query | Without | With |
| --- | --- | --- |
| A run's events (run page, CLI, session page) | 142 ms, parallel sequential scan | 0.6 ms |
| A session's runs (session page, on every live update) | 14 ms | 0.05 ms |
| Runs with a stale heartbeat (every worker's reaper, every 15 s) | 18 ms | 0.07 ms |

Without them each of these grows with the table: at 50 million events a
run page would take seconds, and every open session page would rerun a
sequential scan of `runs` on every update.

The load test is not a substitute for a test on your own hardware: run it
against a copy of your setup (same Postgres size, same number of web
replicas and workers) before a large rollout.

## Sizing

Starting points, from the results above and the per-run hardware in
[sizing-and-cost.md](install/sizing-and-cost.md):

| Runs at once | Web | Workers | Postgres | Sandboxes |
| --- | --- | --- | --- | --- |
| Up to 40 | 2 replicas, 1 vCPU, 1 GB each | 2 to 4, `concurrency` 10 | 2 vCPU, 8 GB, 50 GB SSD | ~1 vCPU, 3 GB per run |
| 40 to 200 | 2 to 4 replicas | 4 to 10, `concurrency` 20 | 4 vCPU, 16 GB, 200 GB SSD, a standby | node pool that autoscales |
| 200 to 500 | 4 to 8 replicas | 10 to 25, `concurrency` 20 | 8 vCPU, 32 GB, 500 GB SSD, a standby; PgBouncer in session mode | several node pools or regions |

Above 500 runs at once, measure your own install with the load test first:
the claim lock below is the first limit.

## Where it runs out first

In the order the load test reached them:

1. **Starting a burst.** Workers claim runs one at a time across the install
   (one advisory lock, so two workers can never take a team's last free
   slot). Each claim is a few milliseconds, so a burst of 500 runs takes a
   few seconds to all start. That is nothing next to a sandbox's start-up,
   but it is serial: it does not get faster with more workers.
2. **Database connections.** Every process has a pool: each web replica and
   worker opens up to `GUSTWORK_DB_POOL_MAX` (default 10) for queries, pg-boss
   up to 10 more, and each web replica one more for LISTEN. Twenty
   workers and six web replicas at the defaults can open over 500
   connections: lower `GUSTWORK_DB_POOL_MAX`, raise `max_connections`, or put
   PgBouncer in front (below).
3. **Writes.** A run writes an event per agent step and tool call, and a row
   per model call. They are small, but a busy install writes millions a
   month; see "Large tables".

The web replicas were never the limit: a signal reaches every open page
within milliseconds, and the page's queries are index lookups.

## Large repositories

A run's sandbox clones the workspace's repository. On a monorepo of many
gigabytes that is most of a cold start, and it can fill a sandbox's disk (20 GB
by default on Firecracker). Two workspace settings bound it; they are
described in [blueprints.md](blueprints.md#monorepos):

- **Download file contents on demand** (on by default): a blobless partial
  clone. File contents of old commits are never downloaded.
- **Directories**: a sparse checkout of the team's directories. The clone then
  downloads those directories' files and the root's, and nothing else.

On the fixture in blueprints.md a full clone downloaded 157 MB, a blobless one
120 MB, and a blobless clone of one of twelve services 10 MB. The saving from
directories grows with the share of the repository a team does not own;
the saving from partial clone alone grows with how much the last 50 commits
rewrote.

What to know when you size for it:

- **Snapshots and pools are per repository, base branch and directories** (and
  per partial clone on or off). A snapshot holds one checkout with its
  dependencies installed, so two workspaces on one repository with different
  directories each get their own snapshot and their own warm pool of the
  environment's pool size. Ten such workspaces with a pool size of 2 keep up
  to 20 idle sandboxes; lower the environment's pool size if that is too many.
  Workspaces with the same repository, base and directories share one.
- **Warm starts keep both options.** A sandbox from a snapshot fetches the
  commits since it was taken, with the same filter and the same directories.
  A file that changed outside the directories costs nothing.
- **Files are fetched later, through the git gateway.** `git diff`, `git
  blame` or `git show` on a file that is not downloaded yet fetches it then,
  with the run's credentials. After a run ended its credentials are gone: a
  person who opens the sandbox afterwards can read what is on disk, and git
  commands that need other files fail.
- **A host that refuses partial clones** fails the clone step with the git
  server's message. Turn the setting off for that workspace.

## Database

### Connection pooling and PgBouncer

PgBouncer works in **session mode only**. Transaction mode breaks two
things:

- **Tenant scoping.** Gustwork sets the organization on each connection it
  checks out (`set_config` at session level) and remembers which connection
  has which; with transaction pooling the next statement can land on another
  server connection with another organization's setting.
- **LISTEN.** Live session pages listen on a channel, which needs a
  connection of its own for as long as the web replica runs.

With session mode, PgBouncer still helps: many short-lived web connections
share a smaller set of server connections. Size it as
`(web replicas + workers) × (GUSTWORK_DB_POOL_MAX + 11)`, or lower
`GUSTWORK_DB_POOL_MAX` to fit.

### Large tables

`run_events`, `model_calls`, `model_call_bodies` and `audit_events` grow
with use. What keeps them fast:

- **Indexes on what is read.** A run's events by run (`run_events_run`), a
  session's runs (`runs_session`), a workspace's runs (`runs_workspace_created`)
  and the runs that haven't ended (`runs_active`, a partial index, so the queue,
  heartbeats and the reaper stay fast however many finished runs there are).
  Migration `0030` adds them. On a large install, build them first with
  `CONCURRENTLY` and the migration skips them, so it doesn't lock writes to
  `run_events` while it builds:

  ```sql
  CREATE INDEX CONCURRENTLY IF NOT EXISTS run_events_run ON run_events (run_id, id);
  CREATE INDEX CONCURRENTLY IF NOT EXISTS runs_active ON runs (status, created_at) WHERE status IN ('queued', 'running', 'taken_over');
  CREATE INDEX CONCURRENTLY IF NOT EXISTS runs_session ON runs (session_id);
  CREATE INDEX CONCURRENTLY IF NOT EXISTS runs_workspace_created ON runs (workspace_id, created_at);
  ```

- **Retention.** Set how long run events, sandbox logs, model call bodies and
  the audit log are kept in Admin → Data ([data.md](data.md), [audit-log.md](audit-log.md)).
  The worker deletes older rows every day. This is the archive: stream the
  audit log to your SIEM or a bucket first if you need it for longer.
- **Partitioning** is not needed at these sizes: with retention on and the
  indexes above, the hot queries stay index lookups. If `run_events` grows
  past a few hundred million rows, check `pg_stat_user_tables` for autovacuum
  falling behind before anything else.

## Fair queueing and team limits

A worker that is woken by a run job does not have to run that job's run. It
takes the oldest queued run of the **least busy team**, among teams below
their own limit: one team's burst of 200 runs doesn't make every other team
wait behind it. On hosted Gustwork, organizations come first: the least busy
organization below its plan's limit, then its least busy team
([hosted.md](hosted.md), section 4).

Set a team's limit in Admin → People → Teams → the team → **Runs at once**.
Its other runs wait in the queue (they are not refused) and start as its own
runs finish. Workspaces without a team share one queue. With no limits and
one team, runs start oldest first, as before.

### Business units

In an organization with [business units](business-units.md), the queue takes
turns between **units** before teams: it takes the least busy unit, then that
unit's least busy team, then its oldest run. Teams outside a unit, and
workspaces without a team, take their turn together as the organization's own
bucket. A unit with ten teams therefore gets the same share of the workers as
a unit with one, however many teams its admin creates. "Busy" is the runs a
unit has executing divided by its **Queue share** (default 1): a unit with
share 2 gets two turns for every one of a unit with share 1. An organization
without business units queues exactly as above. When several organizations
share the workers, one without units is ranked by its team's busy count:
each of its teams is ranked like one unit of an organization with units.

Under Admin → Policies → **Run capacity per unit**
([business-units.md](business-units.md#policies)) the organization sets, for
each unit:

- **Runs at once**: the most runs the unit's teams may have executing
  together. A queued run of the unit waits while the unit is at its cap, even
  when its team has free slots, and the unit's teams can only set their own
  limit at or below it (they can't clear it either).
- **Queue share**: the unit's weight, from 1 to 100.
- **Warm sandboxes**: the most idle sandboxes each worker keeps ready for all
  of the unit's environments together, shared out a sandbox per repository in
  turn. 0 turns them off for the unit. Without it, each environment's own warm
  pool size applies (up to 20 per repository).

Admin → System lists each unit's running and queued runs, with its cap and
share. The functions are `gustwork_claim_next_run` and
`gustwork_claimable_runs` (migration `0057`).

## High availability

A setup that survives losing any one machine:

- **Web:** two or more replicas behind the load balancer. They keep nothing
  in memory that matters; live updates go through Postgres. A replica that
  dies drops its browsers' live connections; they reconnect to another and
  reload what they missed.
- **Workers:** two or more, on more than one host. Each writes a heartbeat
  on its runs every 3 seconds. When a worker dies, another one's reaper sees
  the heartbeat stop within 45 seconds and re-queues the run from its last
  finished step ([architecture.md](architecture.md), "Long runs"); a
  worker that is told to stop drains first and hands back what is left at
  once. A run that dies in a step that opens or rewrites pull requests is
  failed with the reason, not run twice.
- **Terminals and SSH** reach the worker that holds the sandbox: each run
  records its worker's own address ([deploy-kubernetes.md](deploy-kubernetes.md),
  "Terminals and SSH"). People attached to a worker that dies lose that
  sandbox; the run continues on another worker in a new one.
- **Postgres:** managed, with a standby in another zone and point-in-time
  recovery. During a restart or failover web and workers reconnect by
  themselves. Runs wait for it for up to 5 minutes and go on where they were
  ([architecture.md](architecture.md), "Long runs"); pages show an error until
  it is back. After a longer outage runs are resumed from their last step, like
  after a worker crash.

## Not measured yet

- **Code search at 10 million files.** The trigram index
  ([code-search.md](code-search.md)) has not been measured at that size.
  Until it is, organizations with very large monorepos should use
  Sourcegraph behind the same `code_search` tools.
- **Several regions.** Everything above is one region with one primary
  database.
