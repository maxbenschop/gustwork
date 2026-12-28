import { execFile, spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { closeSync, existsSync, ftruncateSync, lstatSync, mkdirSync, openSync, readdirSync, readFileSync, renameSync, rmdirSync, rmSync, unlinkSync, writeFileSync } from "node:fs";
import { request } from "node:http";
import { basename, join, resolve } from "node:path";
import type { ExecResult, SandboxInfo } from "@gustwork/core";
import { allocateIp, bootArgs, macFor, parseSubnet, toNumber, type Subnet } from "./net";
import { SNAPSHOT_PREFIX, type Vmm } from "./provider";

/** The last lines a microVM's VMM wrote, or "" when it wrote nothing. */
function consoleTail(file: string, lines = 20): string {
  try {
    return readFileSync(file, "utf8").trim().split("\n").slice(-lines).join("\n");
  } catch {
    return "";
  }
}

/** Runs a host command (`ip`, `iptables`, `docker`, `mkfs.ext4`...). Tests inject one that records instead. */
export type Run = (bin: string, args: string[]) => Promise<ExecResult>;

const defaultRun: Run = (bin, args) =>
  new Promise((done) => {
    execFile(bin, args, { maxBuffer: 64 * 1024 * 1024, encoding: "utf8" }, (err, stdout, stderr) => {
      const code = err && typeof (err as NodeJS.ErrnoException).code === "number" ? Number((err as NodeJS.ErrnoException).code) : err ? 1 : 0;
      done({ exitCode: code, stdout, stderr: err && !stderr ? String(err.message) : stderr });
    });
  });

/** Starts the firecracker process, detached so it outlives a worker restart, and returns its pid. */
export type Launch = (bin: string, args: string[], logFile: string) => number | Promise<number>;

const defaultLaunch: Launch = (bin, args, logFile) => {
  const log = openSync(logFile, "a");
  try {
    const child = spawn(bin, args, { detached: true, stdio: ["ignore", log, log] });
    child.on("error", () => {});
    child.unref();
    if (!child.pid) throw new Error(`could not start ${bin}`);
    return child.pid;
  } finally {
    closeSync(log);
  }
};

/**
 * Firecracker's `jailer`: each VMM process starts in its own chroot, as its own
 * unprivileged user, so a guest that breaks out of KVM into the VMM is not root on the host.
 */
export interface JailerOptions {
  /** The jailer binary, as an absolute path. */
  bin: string;
  /** The first of the user ids VMMs run as: each live microVM gets its own, counted up from here. */
  uidBase: number;
  /** The host's cgroup hierarchy (default 2). */
  cgroupVersion?: 1 | 2;
}

/** sun_path is 108 bytes on Linux, the last one a NUL. */
const MAX_SOCKET_PATH = 107;

/** Where a jailed Firecracker opens its API socket, inside its chroot. */
const JAILED_SOCKET = "/run/firecracker.socket";

export interface FirecrackerVmmOptions {
  /** Images, VM disks and snapshots live here. */
  dataDir: string;
  /** An uncompressed guest kernel (vmlinux) with virtio-blk, virtio-net, ext4 and IP autoconfiguration built in. */
  kernel: string;
  /** The firecracker binary. With `jailer` it must be an absolute path: the jailer copies it into each chroot. */
  firecracker: string;
  /** Runs every VMM through Firecracker's jailer. Without it Firecracker runs as root, straight on the host. */
  jailer?: JailerOptions;
  docker: string;
  /** The worker's egress proxy: the one port on the host that sandboxes may reach. */
  proxyPort: number;
  /** Sandboxes get a route to the internet (GUSTWORK_SANDBOX_EGRESS=open). */
  open: boolean;
  cpus: number;
  memoryMb: number;
  diskGb: number;
  bridge: string;
  subnet: string;
  maxVms?: number;
  /** Name servers for sandboxes in open mode. */
  dns?: string[];
  agentPort?: number;
  log?: (message: string) => void;
  run?: Run;
  launch?: Launch;
}

/** What is known about one VM, in `<dataDir>/vms/<id>/meta.json`: enough for another worker to list and remove it. */
export interface VmMeta {
  id: string;
  pid?: number;
  ip: string;
  tap: string;
  image: string;
  labels: Record<string, string>;
  /** Jailed VMs: the user and group id the VMM runs as, and its jail (`<dataDir>/jail/<exec name>/<id>`). */
  uid?: number;
  jail?: string;
  /** Set when a run adopted a pooled VM. */
  runId?: string;
  createdAt: number;
}

interface ImageConfig {
  uid?: number;
  gid?: number;
  user?: string;
  home?: string;
  env: string[];
  cwd?: string;
}

const ID = /^[0-9a-f]{12,32}$/;
/** `.tmp`: a copy that is being made, or that a crash cut off. */
const SNAPSHOT_FILE = /^[a-z0-9][a-z0-9_.-]*\.ext4(\.tmp)?$/;
/** The part `snapshot()` adds to a snapshot's name to make its file name unique. */
const SNAPSHOT_SUFFIX = /-[a-z0-9]+\.ext4(\.tmp)?$/;

/** A snapshot's name as it appears in its file name (and in `listSnapshots`). */
export const snapshotName = (name: string) => name.toLowerCase().replace(/[^a-z0-9_.-]+/g, "-").replace(/^[.-]+/, "").slice(0, 80) || "snapshot";
const here = import.meta.dirname;

/**
 * The firewall chain of one bridge. Each bridge has its own, so a second worker
 * or the conformance suite on the same host (another bridge, another proxy
 * port) never rewrites the rules a running worker's sandboxes depend on.
 * Interface names are at most 15 characters, chain names 28.
 */
export const chainFor = (bridge: string) => `GUSTWORK-FC-${bridge}`;

/**
 * A regular file of an unpacked image, or "" when it is missing or any part of
 * its path is a symlink: the tree is on the host, where an image's absolute
 * links would point at the host's own files.
 */
export function readTreeFile(tree: string, path: string): string {
  let at = tree;
  const parts = path.split("/").filter(Boolean);
  try {
    for (const [i, part] of parts.entries()) {
      at = join(at, part);
      const stat = lstatSync(at);
      if (i < parts.length - 1 ? !stat.isDirectory() : !stat.isFile()) return "";
    }
    return readFileSync(at, "utf8");
  } catch {
    return "";
  }
}

/**
 * Makes `tree/name` a new, empty directory that is really inside the tree,
 * whatever the image had there (a symlink to a host path, say).
 */
export function ownDirectory(tree: string, name: string): string {
  const dir = join(tree, name);
  // Removes a link itself, never what it points at.
  rmSync(dir, { recursive: true, force: true });
  mkdirSync(dir);
  return dir;
}

/** Whether anything, a dangling symlink included, is at `path`. */
const present = (path: string) => {
  try {
    lstatSync(path);
    return true;
  } catch {
    return false;
  }
};

/** `User` from an image ("", "agent", "1001", "agent:staff", "1001:1001") resolved against the image's own passwd and group files. */
export function resolveUser(user: string, passwd: string, group: string): Pick<ImageConfig, "uid" | "gid" | "user" | "home"> {
  const [name = "", groupName] = user.split(":");
  const rows = passwd.split("\n").map((l) => l.split(":"));
  const row = /^\d+$/.test(name) ? rows.find((r) => r[2] === name) : rows.find((r) => r[0] === (name || "root"));
  if (!row && !/^\d+$/.test(name)) throw new Error(`the image runs as user "${name}", which its /etc/passwd does not have`);
  const uid = row ? Number(row[2]) : Number(name);
  let gid = row ? Number(row[3]) : uid;
  if (groupName !== undefined) {
    if (/^\d+$/.test(groupName)) gid = Number(groupName);
    else {
      const g = group.split("\n").map((l) => l.split(":")).find((r) => r[0] === groupName);
      if (!g) throw new Error(`the image runs as group "${groupName}", which its /etc/group does not have`);
      gid = Number(g[2]);
    }
  }
  return { uid, gid, user: row?.[0], home: row?.[5] || "/" };
}

export class FirecrackerVmm implements Vmm {
  private run: Run;
  private launch: Launch;
  private log: (m: string) => void;
  private subnet: Subnet;
  private agentPort: number;
  private ready?: Promise<void>;
  /** Root filesystems being built, by image ID: concurrent creates share one build. */
  private building = new Map<string, Promise<string>>();
  /** Addresses handed out to VMs whose meta.json is not written yet. */
  private reserved = new Set<string>();
  private starting = 0;

  constructor(private opts: FirecrackerVmmOptions) {
    this.run = opts.run ?? defaultRun;
    this.launch = opts.launch ?? defaultLaunch;
    this.log = opts.log ?? (() => {});
    this.subnet = parseSubnet(opts.subnet);
    this.agentPort = opts.agentPort ?? 7070;
  }

  /** The address sandboxes reach the worker's proxy at. */
  get hostAddress() {
    return this.subnet.host;
  }

  private dir(...parts: string[]) {
    return join(this.opts.dataDir, ...parts);
  }

  private async must(bin: string, args: string[]): Promise<string> {
    const r = await this.run(bin, args);
    if (r.exitCode !== 0) throw new Error(`${bin} ${args.join(" ")} failed (${r.exitCode}): ${(r.stderr || r.stdout).trim().slice(-1000)}`);
    return r.stdout;
  }

  /** Adds an iptables rule unless it is already there. */
  private async rule(table: string | undefined, chain: string, spec: string[], position: "-I" | "-A" = "-I") {
    const t = table ? ["-t", table] : [];
    if ((await this.run("iptables", [...t, "-C", chain, ...spec])).exitCode === 0) return;
    await this.must("iptables", [...t, position, chain, ...spec]);
  }

  /**
   * The bridge every microVM's tap joins, and the firewall around it. Safe to run
   * again by this worker after a restart. Every rule names this worker's bridge,
   * so workers with different bridges on one host leave each other alone; two
   * workers on the same bridge must share one proxy port.
   */
  ensureHost(): Promise<void> {
    return (this.ready ??= this.setUpHost().catch((err) => {
      this.ready = undefined;
      throw err;
    }));
  }

  private async setUpHost() {
    const { bridge, proxyPort, open } = this.opts;
    for (const d of ["images", "vms", "snapshots", ...(this.opts.jailer ? ["jail"] : [])]) mkdirSync(this.dir(d), { recursive: true });
    if ((await this.run("ip", ["link", "show", "dev", bridge])).exitCode !== 0) await this.must("ip", ["link", "add", "name", bridge, "type", "bridge"]);
    await this.must("ip", ["addr", "replace", `${this.subnet.host}/${this.subnet.prefix}`, "dev", bridge]);
    await this.must("ip", ["link", "set", "dev", bridge, "up"]);
    // The rules below are IPv4 only, so the bridge carries no IPv6.
    await this.run("sysctl", ["-q", "-w", `net.ipv6.conf.${bridge}.disable_ipv6=1`]);

    // What sandboxes may send to this host: answers to connections the worker opened, and the proxy. Nothing else.
    // The chain is this bridge's own: flushing it cannot cut off another bridge's sandboxes.
    const chain = chainFor(bridge);
    await this.run("iptables", ["-N", chain]);
    await this.must("iptables", ["-F", chain]);
    await this.must("iptables", ["-A", chain, "-m", "conntrack", "--ctstate", "ESTABLISHED,RELATED", "-j", "ACCEPT"]);
    await this.must("iptables", ["-A", chain, "-p", "tcp", "-d", this.subnet.host, "--dport", String(proxyPort), "-j", "ACCEPT"]);
    await this.must("iptables", ["-A", chain, "-j", "DROP"]);
    await this.rule(undefined, "INPUT", ["-i", bridge, "-j", chain]);

    const dropOut = ["-i", bridge, "-j", "DROP"];
    const dropIn = ["-o", bridge, "-j", "DROP"];
    if (!open) {
      // No way through this host to anywhere else, in either direction.
      await this.rule(undefined, "FORWARD", dropOut);
      await this.rule(undefined, "FORWARD", dropIn);
      return;
    }
    for (const spec of [dropOut, dropIn]) await this.run("iptables", ["-D", "FORWARD", ...spec]);
    await this.must("sysctl", ["-q", "-w", "net.ipv4.ip_forward=1"]);
    await this.rule("nat", "POSTROUTING", ["-s", this.subnet.cidr, "!", "-o", bridge, "-j", "MASQUERADE"], "-A");
    await this.rule(undefined, "FORWARD", ["-o", bridge, "-m", "conntrack", "--ctstate", "ESTABLISHED,RELATED", "-j", "ACCEPT"]);
    await this.rule(undefined, "FORWARD", ["-i", bridge, "!", "-o", bridge, "-j", "ACCEPT"]);
    this.log(`[firecracker] open egress: sandboxes on ${bridge} (${this.subnet.cidr}) reach the internet through this host (NAT)`);
  }

  private metas(): VmMeta[] {
    let ids: string[] = [];
    try {
      ids = readdirSync(this.dir("vms"));
    } catch {
      return [];
    }
    const metas: VmMeta[] = [];
    for (const id of ids) {
      const meta = this.meta(id);
      if (meta) metas.push(meta);
    }
    return metas;
  }

  private meta(id: string): VmMeta | undefined {
    try {
      return JSON.parse(readFileSync(this.dir("vms", id, "meta.json"), "utf8")) as VmMeta;
    } catch {
      return undefined;
    }
  }

  private saveMeta(meta: VmMeta) {
    const file = this.dir("vms", meta.id, "meta.json");
    writeFileSync(`${file}.tmp`, JSON.stringify(meta));
    renameSync(`${file}.tmp`, file);
  }

  async start(opts: { image: string; labels: Record<string, string> }): Promise<{ id: string; agent: { host: string; port: number } }> {
    await this.ensureHost();
    const { maxVms } = this.opts;
    if (maxVms !== undefined && this.metas().length + this.starting >= maxVms) {
      throw new Error(`this host already runs ${maxVms} microVMs, its limit (GUSTWORK_FIRECRACKER_MAX_VMS)`);
    }
    this.starting++;
    const id = randomBytes(8).toString("hex");
    const vmDir = this.dir("vms", id);
    const tap = `hfc${id.slice(0, 11)}`;
    let ip: string | undefined;
    try {
      const base = opts.image.startsWith(SNAPSHOT_PREFIX) ? this.snapshotFile(opts.image) : await this.rootfs(opts.image);
      if (!existsSync(base)) throw new Error(`${opts.image} does not exist on this host`);
      // Nothing between choosing an address and reserving it may await: two starts must not pick the same one.
      ip = allocateIp(this.subnet, [...this.metas().map((m) => m.ip), ...this.reserved]);
      this.reserved.add(ip);
      mkdirSync(vmDir, { recursive: true });
      const { jailer } = this.opts;
      // One user per live microVM: addresses are unique among them, so the uid counted from one is too.
      const uid = jailer ? jailer.uidBase + (toNumber(ip) - this.subnet.first) : undefined;
      const jail = jailer ? this.dir("jail", basename(this.opts.firecracker), id) : undefined;
      const meta: VmMeta = { id, ip, tap, image: opts.image, labels: opts.labels, ...(jail ? { uid, jail } : {}), createdAt: Date.now() };
      this.saveMeta(meta);
      const { rootfs, socket } = this.paths(meta);

      if (jail) {
        // The chroot the jailer will lock Firecracker into, holding the two files the VMM opens.
        const root = join(jail, "root");
        mkdirSync(join(root, "run"), { recursive: true });
        await this.must("chown", [`${uid}:${uid}`, join(root, "run")]);
        // A hard link costs nothing; across filesystems it is a copy. The kernel stays root's: the VMM only reads it.
        const kernel = resolve(this.opts.kernel);
        if ((await this.run("ln", [kernel, join(root, "vmlinux")])).exitCode !== 0) await this.must("cp", [kernel, join(root, "vmlinux")]);
      }
      await this.must("cp", ["--reflink=auto", "--sparse=always", base, rootfs]);
      if (jail) await this.must("chown", [`${uid}:${uid}`, rootfs]);
      // A jailed VMM is not root, so the tap is its user's to attach to.
      await this.must("ip", ["tuntap", "add", "dev", tap, "mode", "tap", ...(jail ? ["user", String(uid), "group", String(uid)] : [])]);
      await this.must("ip", ["link", "set", "dev", tap, "master", this.opts.bridge]);
      // Isolated bridge ports only talk to the bridge itself: sandboxes cannot see each other.
      await this.must("bridge", ["link", "set", "dev", tap, "isolated", "on"]);
      await this.must("ip", ["link", "set", "dev", tap, "up"]);

      meta.pid = jailer
        ? await this.launch(
            jailer.bin,
            // No --daemonize and no --new-pid-ns: the jailer execs Firecracker, so the pid we started stays the VMM's.
            ["--id", id, "--exec-file", this.opts.firecracker, "--uid", String(uid), "--gid", String(uid), "--chroot-base-dir", this.dir("jail"), "--cgroup-version", String(jailer.cgroupVersion ?? 2), "--", "--api-sock", JAILED_SOCKET],
            join(vmDir, "console.log"),
          )
        : await this.launch(this.opts.firecracker, ["--api-sock", socket], join(vmDir, "console.log"));
      this.saveMeta(meta);
      await this.waitForSocket(socket);
      const gateway = this.opts.open ? this.subnet.host : undefined;
      const dns = this.opts.open ? (this.opts.dns ?? ["1.1.1.1", "8.8.8.8"]) : undefined;
      await this.api(socket, "PUT", "/machine-config", { vcpu_count: this.opts.cpus, mem_size_mib: this.opts.memoryMb });
      await this.api(socket, "PUT", "/boot-source", {
        // A jailed VMM sees only its chroot, so its paths are relative to that.
        kernel_image_path: jail ? "/vmlinux" : resolve(this.opts.kernel),
        boot_args: bootArgs({ ip, netmask: this.subnet.netmask, gateway, agentPort: this.agentPort, dns }),
      });
      await this.api(socket, "PUT", "/drives/rootfs", { drive_id: "rootfs", path_on_host: jail ? "/rootfs.ext4" : rootfs, is_root_device: true, is_read_only: false });
      await this.api(socket, "PUT", "/network-interfaces/eth0", { iface_id: "eth0", host_dev_name: tap, guest_mac: macFor(ip) });
      await this.api(socket, "PUT", "/actions", { action_type: "InstanceStart" });
      return { id, agent: { host: ip, port: this.agentPort } };
    } catch (err) {
      // The microVM's directory goes with it: keep what Firecracker or the jailer said, the only clue to why it would not start.
      const said = consoleTail(join(vmDir, "console.log"));
      await this.stop(id).catch(() => {});
      if (said && err instanceof Error) err.message += `\nIts console said:\n${said}`;
      throw err;
    } finally {
      this.starting--;
      if (ip) this.reserved.delete(ip);
    }
  }

  /** A VM's disk and API socket on the host: in its directory, or in its jail's chroot. */
  private paths(meta: Pick<VmMeta, "id" | "jail">): { rootfs: string; socket: string } {
    if (meta.jail) return { rootfs: join(meta.jail, "root", "rootfs.ext4"), socket: join(meta.jail, "root", JAILED_SOCKET) };
    return { rootfs: this.dir("vms", meta.id, "rootfs.ext4"), socket: this.dir("vms", meta.id, "fc.sock") };
  }

  private async waitForSocket(socket: string) {
    const deadline = Date.now() + 10_000;
    while (!existsSync(socket)) {
      if (Date.now() > deadline) throw new Error(`firecracker did not open its API socket ${socket}; see console.log next to it`);
      await new Promise((r) => setTimeout(r, 20));
    }
  }

  /** One call to a VM's Firecracker API. Every call used here answers 204. */
  private api(socketPath: string, method: string, path: string, body: unknown): Promise<void> {
    // The kernel takes 107 bytes for a Unix socket's path. A longer one fails as if the socket were missing, or
    // (macOS) throws outside the request, so say it before connecting.
    // A jail adds about 60 to the data directory: the default fits, a long directory of your own may not.
    if (Buffer.byteLength(socketPath) > MAX_SOCKET_PATH) {
      return Promise.reject(new Error(`${socketPath} is longer than the ${MAX_SOCKET_PATH} bytes a Unix socket path may be: use a shorter GUSTWORK_FIRECRACKER_DATA_DIR`));
    }
    return new Promise((done, fail) => {
      const payload = JSON.stringify(body);
      const req = request({ socketPath, method, path, headers: { accept: "application/json", "content-type": "application/json", "content-length": Buffer.byteLength(payload) } }, (res) => {
        let out = "";
        res.setEncoding("utf8").on("data", (d: string) => (out += d));
        res.on("end", () => {
          if (res.statusCode && res.statusCode >= 200 && res.statusCode < 300) done();
          else fail(new Error(`firecracker ${method} ${path} failed (${res.statusCode}): ${out.trim().slice(0, 500)}`));
        });
      });
      req.on("error", fail);
      req.end(payload);
    });
  }

  async stop(id: string): Promise<void> {
    if (!ID.test(id)) return;
    const vmDir = this.dir("vms", id);
    const meta = this.meta(id);
    const pid = meta?.pid;
    // A jailed VMM's command line carries its id (`--id`), an unjailed one its socket's path.
    const mark = meta?.jail ? id : join(vmDir, "fc.sock");
    if (pid && this.isOurs(pid, mark)) {
      try {
        process.kill(pid, "SIGKILL");
      } catch {}
      // The tap stays busy until the process is gone.
      for (let i = 0; i < 100 && this.isOurs(pid, mark); i++) await new Promise((r) => setTimeout(r, 20));
    }
    // By name, so a VM that died before its meta.json was complete still loses its tap.
    await this.run("ip", ["link", "del", "dev", meta?.tap ?? `hfc${id.slice(0, 11)}`]);
    this.removeJails(id);
    rmSync(vmDir, { recursive: true, force: true });
  }

  /**
   * Removes the VM's jail: its chroot (the disk, the device nodes the jailer made) and the cgroup
   * the jailer may have left. Found by id, under whatever binary name it was started with, so a VM
   * whose meta.json is gone, or one another worker started, loses its jail too.
   */
  private removeJails(id: string) {
    let names: string[] = [];
    try {
      names = readdirSync(this.dir("jail"));
    } catch {
      return;
    }
    for (const name of names) {
      rmSync(this.dir("jail", name, id), { recursive: true, force: true });
      for (const cgroup of [`/sys/fs/cgroup/${name}/${id}`]) {
        try {
          rmdirSync(cgroup);
        } catch {}
      }
    }
  }

  /** True while `pid` is the firecracker process whose command line holds `mark`: pids are reused, so check before killing. */
  private isOurs(pid: number, mark: string): boolean {
    try {
      return readFileSync(`/proc/${pid}/cmdline`, "utf8").includes(mark);
    } catch {
      return false;
    }
  }

  async adopt(id: string, runId: string): Promise<void> {
    const meta = this.meta(id);
    if (!meta) throw new Error(`microVM ${id} is gone`);
    this.saveMeta({ ...meta, runId });
  }

  async list(): Promise<SandboxInfo[]> {
    return this.metas().map((m) => {
      const runId = m.runId ?? m.labels.run ?? undefined;
      const pooled = Number(m.labels.pooled);
      return { id: m.id, runId, idleSince: !runId && m.labels.pooled && Number.isFinite(pooled) ? pooled : undefined, worker: m.labels.worker };
    });
  }

  private snapshotFile(ref: string): string {
    const file = ref.slice(SNAPSHOT_PREFIX.length);
    if (!ref.startsWith(SNAPSHOT_PREFIX) || !SNAPSHOT_FILE.test(file)) throw new Error(`"${ref}" is not a snapshot reference`);
    return this.dir("snapshots", file);
  }

  /**
   * Copies the VM's disk while the VM is paused. The guest synced just before,
   * so the copy is a clean filesystem; sandboxes started from it boot fresh
   * (no memory is saved).
   */
  async snapshot(id: string, name: string): Promise<string> {
    const meta = ID.test(id) ? this.meta(id) : undefined;
    if (!meta) throw new Error(`microVM ${id} is gone`);
    const { rootfs, socket } = this.paths(meta);
    const file = `${snapshotName(name)}-${Date.now().toString(36)}${randomBytes(3).toString("hex")}.ext4`;
    const target = this.dir("snapshots", file);
    await this.api(socket, "PATCH", "/vm", { state: "Paused" });
    try {
      await this.must("cp", ["--reflink=auto", "--sparse=always", rootfs, `${target}.tmp`]);
      // A jailed VM's disk belongs to its VMM's user; a snapshot is the host's.
      if (meta.jail) await this.must("chown", ["0:0", `${target}.tmp`]);
      renameSync(`${target}.tmp`, target);
    } catch (err) {
      rmSync(`${target}.tmp`, { force: true });
      throw err;
    } finally {
      await this.api(socket, "PATCH", "/vm", { state: "Resumed" });
    }
    return `${SNAPSHOT_PREFIX}${file}`;
  }

  isSnapshot(image: string): boolean {
    return image.startsWith(SNAPSHOT_PREFIX);
  }

  /** Every snapshot on this host, whichever worker took it, under the name it was taken with (see `snapshotName`). */
  async listSnapshots(): Promise<{ image: string; name: string }[]> {
    let files: string[] = [];
    try {
      files = readdirSync(this.dir("snapshots"));
    } catch {
      return [];
    }
    return files.filter((f) => SNAPSHOT_FILE.test(f) && SNAPSHOT_SUFFIX.test(f)).map((f) => ({ image: `${SNAPSHOT_PREFIX}${f}`, name: f.replace(SNAPSHOT_SUFFIX, "") }));
  }

  /** Every VM has its own copy of the disk, so a snapshot is never in use. */
  async removeSnapshot(ref: string): Promise<boolean> {
    try {
      unlinkSync(this.snapshotFile(ref));
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== "ENOENT") return false;
    }
    return true;
  }

  /** The ext4 root filesystem for a container image, built on first use and kept by image ID. */
  private async rootfs(image: string): Promise<string> {
    const { docker } = this.opts;
    let inspected = await this.run(docker, ["image", "inspect", image]);
    if (inspected.exitCode !== 0) {
      this.log(`[firecracker] pulling ${image}`);
      await this.must(docker, ["pull", "-q", image]);
      inspected = await this.run(docker, ["image", "inspect", image]);
    }
    if (inspected.exitCode !== 0) throw new Error(`docker image inspect ${image} failed: ${inspected.stderr.trim()}`);
    const info = (JSON.parse(inspected.stdout) as { Id: string; Config?: { User?: string; Env?: string[] | null; WorkingDir?: string } }[])[0]!;
    const key = info.Id.replace(/^sha256:/, "").replace(/[^a-z0-9]/gi, "");
    const file = this.dir("images", `${key}.ext4`);
    if (existsSync(file)) return file;
    let build = this.building.get(key);
    if (!build) {
      build = this.buildRootfs(image, key, file, info.Config ?? {}).finally(() => this.building.delete(key));
      this.building.set(key, build);
    }
    return build;
  }

  private async buildRootfs(image: string, key: string, file: string, config: { User?: string; Env?: string[] | null; WorkingDir?: string }): Promise<string> {
    const { docker, diskGb } = this.opts;
    const started = Date.now();
    this.log(`[firecracker] building a root filesystem for ${image}`);
    // Unique per build: another worker on this host may be building the same image.
    const tmp = `${file}.${randomBytes(4).toString("hex")}`;
    const tree = `${tmp}.tree`;
    rmSync(tree, { recursive: true, force: true });
    mkdirSync(tree, { recursive: true });
    const container = (await this.must(docker, ["create", image])).trim();
    try {
      // As root, so files keep their owners. `docker export` flattens the image's layers.
      await this.must("sh", ["-c", '"$1" export "$2" | tar -xf - -C "$3"', "sh", docker, container, tree]);
      const read = (path: string) => readTreeFile(tree, path);
      const env = config.Env ?? [];
      const path = env.find((e) => e.startsWith("PATH="))?.slice(5) ?? "/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin";
      const node = path.split(":").filter(Boolean).map((d) => join(d, "node")).find((p) => existsSync(join(tree, p)));
      if (!node) throw new Error(`${image} has no node on its PATH. The Firecracker provider's guest agent needs node 18 or newer in the image.`);
      const guest: ImageConfig = { ...resolveUser(config.User ?? "", read("etc/passwd"), read("etc/group")), env, cwd: config.WorkingDir || undefined };
      // We run as root on the host, and the image chose what is in the tree: nothing below may follow one of its links.
      for (const d of ["proc", "sys", "dev", "run", "tmp"]) if (!present(join(tree, d))) mkdirSync(join(tree, d));
      const gustwork = ownDirectory(tree, "gustwork");
      writeFileSync(join(gustwork, "agent.cjs"), readFileSync(join(here, "guest/agent.cjs")));
      writeFileSync(join(gustwork, "init"), readFileSync(join(here, "guest/init.sh")), { mode: 0o755 });
      writeFileSync(join(gustwork, "config.json"), JSON.stringify(guest));
      writeFileSync(join(gustwork, "env"), `NODE='${node.replace(/'/g, "")}'\n`);
      // A sparse file: it takes the space the image needs, and may grow to diskGb.
      const fd = openSync(tmp, "w");
      ftruncateSync(fd, diskGb * 1024 ** 3);
      closeSync(fd);
      await this.must("mkfs.ext4", ["-q", "-F", "-L", "gustwork", "-d", tree, tmp]);
      renameSync(tmp, file);
      this.log(`[firecracker] root filesystem for ${image} built in ${Math.round((Date.now() - started) / 1000)}s`);
      return file;
    } finally {
      rmSync(tmp, { force: true });
      rmSync(tree, { recursive: true, force: true });
      await this.run(docker, ["rm", "-f", container]);
    }
  }
}
