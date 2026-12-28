# Running sandboxes in Firecracker microVMs

With `GUSTWORK_SANDBOX_PROVIDER=firecracker` each sandbox is a
[Firecracker](https://firecracker-microvm.github.io/) microVM on the worker's
own host: its own guest kernel, booted from the environment's container
image. It gives VM isolation to self-hosters who do not run a cluster. See
[sandbox-providers.md](sandbox-providers.md) for how the providers compare.

> **Status.** The provider passes the whole conformance suite on real KVM,
> with and without the jailer: the weekly CI job boots real microVMs on a
> KVM runner (first full pass on 2026-12-04, with Firecracker 1.18 and a 6.1
> guest kernel) and checks commands, files, terminals, snapshots, the network
> lockdown and that two organizations never share a pool. That is one kind of
> host, a small cloud VM with nested virtualization. Nobody has run it on bare
> metal or for weeks at a time yet, so run the conformance suite on your host
> (below) before relying on it.

## What the host needs

- Linux with KVM: bare metal, or a VM with nested virtualization.
  `/dev/kvm` must be readable and writable.
- The worker **running as root**, directly on the host: it creates tap
  devices, firewall rules and root filesystems.
- The `firecracker` binary on the PATH (or `GUSTWORK_FIRECRACKER_BIN`).
- An uncompressed guest kernel (`vmlinux`) with virtio-blk, virtio-net, ext4
  and kernel IP autoconfiguration built in. The kernels Firecracker publishes
  for its own CI are built that way; its getting-started guide shows how to
  download one.
- Docker, to pull environment images and read their contents. Sandboxes do
  not run in it.
- `ip` and `bridge` (iproute2), `iptables`, `mkfs.ext4` (e2fsprogs), `tar`
  and GNU `cp`.

Environment images need two things beyond the usual git and agent CLIs:
**node 18 or newer** (the guest agent that runs commands is a Node script)
and **util-linux's `script`** for terminals (in Debian and Ubuntu base
images; `apk add util-linux` on Alpine). `docker/sandbox/Dockerfile` has both.

```sh
GUSTWORK_SANDBOX_PROVIDER=firecracker
GUSTWORK_FIRECRACKER_KERNEL=/opt/gustwork/vmlinux
sudo -E pnpm --filter @gustwork/worker start
```

## How it works

- **Disk.** The first sandbox from an image exports it with Docker and builds
  an ext4 root filesystem (kept by image ID in the data directory). Every
  microVM gets its own copy; on a filesystem with reflinks (XFS, Btrfs) the
  copy is instant and shares blocks.
- **Commands.** The microVM boots straight into Gustwork's init, which starts
  the guest agent. The worker connects to it over the microVM's network
  interface, one TCP connection per command. Processes run as the image's
  user, with its environment.
- **Network.** Every microVM has a tap device on one bridge (`gustwork-fc0`,
  `172.30.0.0/16`). The tap is an isolated bridge port, so microVMs cannot
  reach each other. Firewall rules, in a chain of the bridge's own
  (`GUSTWORK-FC-<bridge>`), let them reach one thing on the host, the worker's
  egress proxy port; nothing is forwarded and no name server is
  configured. Each microVM's address is set on the kernel command line.
- **Snapshots.** A repo snapshot is a copy of the microVM's disk, taken while
  it is paused after a `sync`. Sandboxes started from it boot fresh from that
  disk. Memory is not saved (see Limits).
- **Jailer.** With `GUSTWORK_FIRECRACKER_JAILER` set, each microVM's
  Firecracker process runs in a chroot as its own unprivileged user (see
  Jailer below).
- **Clean-up.** Each microVM has a directory with its process ID, address and
  labels, so a restarted worker (or the reaper) finds and removes microVMs
  left by a worker that died.

## Settings

| Variable | Default | |
| --- | --- | --- |
| `GUSTWORK_FIRECRACKER_KERNEL` | required | Path to the guest kernel |
| `GUSTWORK_FIRECRACKER_BIN` | `firecracker` | The Firecracker binary |
| `GUSTWORK_FIRECRACKER_DATA_DIR` | `/var/lib/gustwork/firecracker` | Root filesystems, microVM disks and snapshots. With the jailer, keep it under about 45 characters: each microVM's API socket lives below it, and a Unix socket path holds 107 |
| `GUSTWORK_FIRECRACKER_DISK_GB` | `20` | How large a sandbox's disk may grow (the file is sparse) |
| `GUSTWORK_FIRECRACKER_MAX_VMS` | ¾ of host memory ÷ memory per sandbox | Hard limit on microVMs on the host |
| `GUSTWORK_FIRECRACKER_JAILER` | off | The jailer binary (a path, or a name on the PATH). Set it to run every microVM through the jailer |
| `GUSTWORK_FIRECRACKER_JAILER_UID_BASE` | `200000` | The first user id jailed microVMs run as |
| `GUSTWORK_FIRECRACKER_CGROUP_VERSION` | `2` | The host's cgroup hierarchy, `1` or `2` |
| `GUSTWORK_FIRECRACKER_BRIDGE`, `GUSTWORK_FIRECRACKER_SUBNET` | `gustwork-fc0`, `172.30.0.0/16` | Change when they collide with your network |
| `GUSTWORK_SANDBOX_CPUS`, `GUSTWORK_SANDBOX_MEMORY` | `4`, `8g` | vCPUs and memory per microVM |

Memory is reserved per microVM, so set `GUSTWORK_SANDBOX_MEMORY` and the warm
pool sizes with the host's memory in mind: idle pooled sandboxes are running
microVMs.

## Jailer

Firecracker ships a second binary, `jailer`, in the same release archive.
Without it the Firecracker process of every microVM runs as root on the
host, so code that broke out of a guest through a bug in KVM or Firecracker
would be root there. With it, that process is boxed in a second time:

```sh
GUSTWORK_FIRECRACKER_JAILER=/usr/local/bin/jailer
```

- **Its own user.** Each running microVM gets a user and group id of its
  own, counted up from `GUSTWORK_FIRECRACKER_JAILER_UID_BASE` by the microVM's
  address, so no two share one and none is a user the host knows. The ids
  need no entry in `/etc/passwd`. Keep the range clear of real users and of
  container user namespaces on the host. Two workers on one host need
  different bases, as they need different bridges.
- **Its own chroot.** The jailer makes
  `<data dir>/jail/<firecracker binary's name>/<microVM id>/root`, copies
  Firecracker into it and locks the process inside. It holds the microVM's
  disk, the guest kernel (a hard link, or a copy when the kernel is on
  another filesystem) and the API socket, and nothing else of the host.
  Firecracker is told `/vmlinux` and `/rootfs.ext4`: it cannot name a path
  outside.
- **Its own tap.** The tap device is created for that user, so the
  unprivileged process can attach to it and to no other microVM's.
- The jailer also gives the process its own mount namespace, drops its
  privileges and applies Firecracker's seccomp filters before it starts.

The worker still runs as root: it creates the taps, firewall rules and
disks, and starts the jailer. The guest kernel file must be readable by
everyone, since the microVM's user reads it. The chroot is removed with the
microVM, by this worker or by whichever one cleans up after it.

Hosted Gustwork refuses to start a Firecracker worker without the jailer
([hosted.md](hosted.md)). On your own install it is optional and
recommended.

## Limits

- **No memory snapshots yet.** Firecracker can also save a running microVM's
  memory and resume it in milliseconds. Gustwork copies the disk only, so a
  sandbox from a snapshot still boots (a second or two). Resuming many copies
  of one memory image needs a network namespace per microVM; that is future
  work.
- **The jailer is off by default.** Without `GUSTWORK_FIRECRACKER_JAILER`,
  Firecracker runs as root with only the KVM boundary around agent code.
  With it there is no new PID namespace per microVM and no cgroup limits on
  the Firecracker process yet: memory and CPUs are bounded by the microVM's
  own size.
- **One host.** Capacity is this machine's memory. Run more workers on more
  hosts, each with its own microVMs.
- `GUSTWORK_SANDBOX_EGRESS=open` gives microVMs NAT to the internet through
  the host. Experiments only.

## Checking a host

```sh
# The whole conformance suite against real microVMs, on its own bridge and data directory
sudo -E env "PATH=$PATH" GUSTWORK_CONFORMANCE=firecracker GUSTWORK_FIRECRACKER_KERNEL=/opt/gustwork/vmlinux \
  pnpm --filter @gustwork/sandbox-firecracker test

# The same again with the jailer, if you use it: add this to the `sudo env` line
#   GUSTWORK_FIRECRACKER_JAILER=/usr/local/bin/jailer

# Then the worker's own checks
sudo -E env "PATH=$PATH" GUSTWORK_SANDBOX_PROVIDER=firecracker pnpm --filter @gustwork/worker check:egress
```

Name every setting on the `sudo env ...` line itself, as above. Some systems'
sudo (sudo-rs on recent Ubuntu) ignores `-E`, and without
`GUSTWORK_CONFORMANCE` the suite skips itself and reports success.

When a microVM does not come up, its serial console is in
`<data dir>/vms/<id>/console.log`.
