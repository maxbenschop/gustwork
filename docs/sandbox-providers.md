# Sandbox providers

Every run works in a sandbox. `GUSTWORK_SANDBOX_PROVIDER` on the workers picks
what a sandbox is:

| | `docker` (default) | `kubernetes` | `firecracker` |
| --- | --- | --- | --- |
| A sandbox is | A container on the worker's host | A Pod in a dedicated namespace | A microVM on the worker's host |
| Boundary | Shared kernel | Shared kernel, or gVisor / Kata with a RuntimeClass | A guest kernel per sandbox (KVM) |
| Capacity | One machine | The cluster | One machine |
| Only way out | Internal Docker network → the worker's proxy | NetworkPolicy → the workers' proxy | Isolated bridge port + firewall → the worker's proxy |
| Repo snapshots | `docker commit` | An extra image layer pushed to a registry | A copy of the disk |
| Needs | A Docker daemon | A cluster whose network plugin enforces NetworkPolicy | Linux with KVM, root, a guest kernel, Docker to read images |
| Guide | README | [deploy-kubernetes.md](deploy-kubernetes.md) | [deploy-firecracker.md](deploy-firecracker.md) |

**Admin → Environments** shows the provider the running workers use, its
isolation level, whether it takes snapshots and gives terminals, and how many
runs the workers take at once. Workers report this themselves (the
`sandbox_workers` table), so the page is empty when no worker runs.

Everything above the provider is the same on all three: warm pools and repo
snapshots, the egress proxy with its git, model and tool gateways, attaching
with a terminal or SSH, cancelling, and the reaper that removes what a dead
worker left behind.

Settings shared by all providers: `GUSTWORK_SANDBOX_IMAGE` (the default image),
`GUSTWORK_SANDBOX_CPUS` (default 4) and `GUSTWORK_SANDBOX_MEMORY` (default `8g`;
always with a unit, `8g` or `512m`, a bare number is refused) per sandbox, `GUSTWORK_EGRESS_PORT` and `GUSTWORK_SANDBOX_EGRESS`.
Docker refuses to start a sandbox that asks for more CPUs than its host has. So with Docker the
default is what the host has when that is less than 4, and `gustwork doctor` fails when the setting is higher.

On hosted Gustwork (`GUSTWORK_HOSTED=1`) a worker refuses to start with the
Docker provider, with Firecracker unless `GUSTWORK_FIRECRACKER_JAILER` is set,
and with Kubernetes unless `GUSTWORK_K8S_RUNTIME_CLASS` names a sandboxed
runtime. An environment's image, and an image a blueprint pins, must come
from a registry on `GUSTWORK_IMAGE_REGISTRIES` (comma-separated; default
`docker.io,ghcr.io,quay.io,gcr.io,public.ecr.aws`). A reference with no
registry means Docker Hub; a registry given as an address, with a port, or
off the list is refused when the environment is saved and again before every
pull. `GUSTWORK_SANDBOX_IMAGE`, the operator's own default, is exempt.
Self-hosted installs have no such rule.

Warm pools and repo snapshots belong to one organization. A pool's key and
a snapshot's name start with the organization's id, every sandbox carries an
`organization` label, and an environment or blueprint cannot name a snapshot
reference as its image. A provider says which references are snapshots with
`isSnapshot`, and lists the ones it holds with `listSnapshots`, so the worker
can delete the snapshots of an organization that no longer exists, and those a
worker that stopped left behind (a snapshot's name also says which worker built
it, and no other uses it).

## Writing a provider

A provider implements `SandboxProvider` from `packages/core/src/ports.ts` in
its own package (`create`, `capabilities`, and `snapshot` / `removeSnapshot`
if it can), and a `start…Backend` function that returns a `SandboxBackend`:
the provider, the address sandboxes reach the worker's proxy at, and
`list` / `remove` for the reaper. `apps/worker/src/sandbox-backend.ts` picks
the backend.

`list` gives each sandbox's `runId` and `worker` labels back: they decide what
the reaper removes. `listSnapshots` lists only images Gustwork made, never one a
person made or named, because the worker may remove whatever is listed.

A command may print without end. `exec` keeps the end of the output, up to
`maxOutput` bytes, and says when there was more (`OutputTail` in
`packages/core/src/output.ts` does this). `spawn` offers `pause` and `resume` if
it can, so that a slow reader makes the process wait instead of filling the
worker's memory.

Sandboxes must not carry anything run-specific when they start: idle ones
wait in a pool, and each run's proxy credentials are added per command.

What a command leaves running in the background has to go on after it: the
worker starts a proxy for Java that way ([security.md](security.md#java-and-go)).

## Conformance suite

`packages/sandbox/src/conformance.ts` is one test suite every provider must
pass: exec (output and its limit, exit codes, cwd, env, stdin, streaming,
timeouts), cancelling a command and everything it started, files in and out,
`spawn` with and without a terminal (including resizing and pausing), listing
and adopting for the reaper, snapshots (restore, list, remove), and the network:
the proxy is reachable, another port on the same machine is not, the internet is
not, outside names do not resolve, one sandbox cannot reach another, and the
proxy for Java keeps running and answers its own sandbox only. A last
case runs the warm pools for two organizations with the same repository: each
one's sandbox starts from its own pool and snapshot, neither can name the other's
snapshot, and their sandboxes cannot reach each other.

Each provider's package runs it when `GUSTWORK_CONFORMANCE` names it; without
that the suite is skipped, so `pnpm test` needs no Docker or cluster.

```sh
# Docker (CI runs this on every push)
GUSTWORK_CONFORMANCE=docker pnpm --filter @gustwork/sandbox test

# Kubernetes, on a local kind cluster with a registry (nightly in CI)
packages/sandbox-k8s/scripts/kind-up.sh
GUSTWORK_CONFORMANCE=kubernetes \
  GUSTWORK_K8S_PROXY_HOST=<address pods reach this machine at> \
  GUSTWORK_K8S_SNAPSHOT_REPOSITORY=localhost:5001/gustwork/snapshots \
  pnpm --filter @gustwork/sandbox-k8s test

# Firecracker's guest agent, with containers standing in for microVMs (CI, every push)
GUSTWORK_CONFORMANCE=firecracker-agent pnpm --filter @gustwork/sandbox-firecracker test

# Firecracker, real microVMs: Linux with KVM, as root (nightly in CI)
sudo -E env "PATH=$PATH" GUSTWORK_CONFORMANCE=firecracker GUSTWORK_FIRECRACKER_KERNEL=/path/to/vmlinux \
  pnpm --filter @gustwork/sandbox-firecracker test
# The same with every microVM in Firecracker's jailer: add GUSTWORK_FIRECRACKER_JAILER=jailer to the line above
```

`GUSTWORK_K8S_PROXY_HOST` for kind: on Linux the gateway of the `kind` Docker
network (`docker network inspect kind`), on Docker Desktop `192.168.65.254`
(what `host.docker.internal` resolves to). `GUSTWORK_CONFORMANCE_IMAGE` picks
another image; it needs `sh` and `node`.

The worker's own checks run on any provider too, with the same settings a
worker would get: `pnpm --filter @gustwork/worker check:egress` (the allowlist,
git through the gateway, no credentials in the sandbox) and `check:attach`
(take over, browser terminal, SSH, hand back; needs `DATABASE_URL`).

Known exception: on Docker, sandboxes share one internal network and can
reach each other, so that check is skipped there (docs/security.md).
