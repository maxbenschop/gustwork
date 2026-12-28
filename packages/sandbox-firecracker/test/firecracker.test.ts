import { copyFileSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import { join } from "node:path";
import type { ExecResult } from "@gustwork/core";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { chainFor, FirecrackerVmm, ownDirectory, readTreeFile, resolveUser, snapshotName, type FirecrackerVmmOptions } from "../src/firecracker";
import { checkHost, startFirecrackerBackend } from "../src/index";

/** The VM layer with every host command recorded instead of run, and Firecracker's API played by a local server. */
function harness(overrides: Partial<FirecrackerVmmOptions> = {}) {
  // Short: unix socket paths are limited to about 100 characters.
  const dataDir = mkdtempSync("/tmp/hfc-");
  const commands: string[] = [];
  const api: { vm: string; method: string; path: string; body: unknown }[] = [];
  const servers: Server[] = [];
  const launched: string[] = [];
  const state = { bridgeExists: false, rules: new Set<string>(), imageUser: "agent" };
  const ok = (stdout = ""): ExecResult => ({ exitCode: 0, stdout, stderr: "" });
  const fail = (stderr = "no"): ExecResult => ({ exitCode: 1, stdout: "", stderr });

  const run = async (bin: string, args: string[]): Promise<ExecResult> => {
    commands.push([bin, ...args].join(" ").replaceAll(dataDir, "$DATA"));
    if (bin === "ip" && args[1] === "show") return state.bridgeExists ? ok() : fail();
    if (bin === "ip" && args[1] === "add" && args.includes("bridge")) state.bridgeExists = true;
    if (bin === "iptables") {
      const check = args.indexOf("-C");
      const key = args.filter((a) => !["-C", "-I", "-A"].includes(a)).join(" ");
      if (check >= 0) return state.rules.has(key) ? ok() : fail();
      if (args.includes("-I") || (args.includes("-A") && args.includes("POSTROUTING"))) state.rules.add(key);
      if (args.includes("-N")) return fail("Chain already exists");
    }
    if (bin === "docker" && args[0] === "image") return ok(JSON.stringify([{ Id: "sha256:abc123", Config: { User: state.imageUser, Env: ["PATH=/opt/bin:/usr/bin", "LANG=C"], WorkingDir: "/workspace" } }]));
    if (bin === "docker" && args[0] === "create") return ok("container-1\n");
    if (bin === "sh") {
      // `docker export | tar -x`: leave behind what the build reads from the image.
      const tree = args[5]!;
      await new Promise((r) => setTimeout(r, 20));
      mkdirSync(join(tree, "etc"), { recursive: true });
      mkdirSync(join(tree, "opt/bin"), { recursive: true });
      writeFileSync(join(tree, "etc/passwd"), "root:x:0:0:root:/root:/bin/sh\nagent:x:1001:1002::/home/agent:/bin/bash\n");
      writeFileSync(join(tree, "etc/group"), "root:x:0:\nstaff:x:50:\n");
      if (state.imageUser !== "no-node") writeFileSync(join(tree, "opt/bin/node"), "");
    }
    if (bin === "mkfs.ext4") {
      const tree = args[args.indexOf("-d") + 1]!;
      writeFileSync(args.at(-1)!, JSON.stringify({ config: JSON.parse(readFileSync(join(tree, "gustwork/config.json"), "utf8")), files: readdirSync(join(tree, "gustwork")).sort(), env: readFileSync(join(tree, "gustwork/env"), "utf8") }));
    }
    if (bin === "cp") copyFileSync(args.at(-2)!, args.at(-1)!);
    return ok();
  };

  const launch = async (_bin: string, args: string[]) => {
    // Plain: `--api-sock <socket>`. Jailed: the socket is in the chroot the jailer would make for `--id`.
    const arg = (name: string) => args[args.indexOf(name) + 1]!;
    const jailed = args.includes("--chroot-base-dir");
    launched.push([_bin, ...args].join(" ").replaceAll(dataDir, "$DATA"));
    const vm = jailed ? arg("--id") : args[1]!.split("/").at(-2)!;
    const socket = jailed ? join(arg("--chroot-base-dir"), arg("--exec-file").split("/").at(-1)!, vm, "root", arg("--api-sock")) : args[1]!;
    const server = createServer((req, res) => {
      let body = "";
      req.on("data", (d) => (body += d));
      req.on("end", () => {
        api.push({ vm, method: req.method!, path: req.url!, body: JSON.parse(body) });
        res.writeHead(204).end();
      });
    });
    servers.push(server);
    await new Promise<void>((r) => server.listen(socket, r));
    return 0;
  };

  const options: FirecrackerVmmOptions = {
    dataDir, kernel: "/boot/vmlinux", firecracker: "firecracker", docker: "docker", proxyPort: 3128, open: false,
    cpus: 2, memoryMb: 2048, diskGb: 1, bridge: "gustwork-fc0", subnet: "172.30.0.0/16", run, launch, ...overrides,
  };
  return {
    dataDir, commands, api, state, options, launched,
    vmm: new FirecrackerVmm(options),
    close: async () => {
      await Promise.all(servers.map((s) => new Promise((r) => s.close(r))));
      rmSync(dataDir, { recursive: true, force: true });
    },
  };
}

describe("FirecrackerVmm", () => {
  let h: ReturnType<typeof harness>;
  beforeEach(() => void (h = harness()));
  afterEach(() => h.close());

  it("sets up the bridge and a firewall that only lets sandboxes reach the proxy", async () => {
    await h.vmm.ensureHost();
    expect(h.commands).toEqual([
      "ip link show dev gustwork-fc0",
      "ip link add name gustwork-fc0 type bridge",
      "ip addr replace 172.30.0.1/16 dev gustwork-fc0",
      "ip link set dev gustwork-fc0 up",
      "sysctl -q -w net.ipv6.conf.gustwork-fc0.disable_ipv6=1",
      "iptables -N GUSTWORK-FC-gustwork-fc0",
      "iptables -F GUSTWORK-FC-gustwork-fc0",
      "iptables -A GUSTWORK-FC-gustwork-fc0 -m conntrack --ctstate ESTABLISHED,RELATED -j ACCEPT",
      "iptables -A GUSTWORK-FC-gustwork-fc0 -p tcp -d 172.30.0.1 --dport 3128 -j ACCEPT",
      "iptables -A GUSTWORK-FC-gustwork-fc0 -j DROP",
      "iptables -C INPUT -i gustwork-fc0 -j GUSTWORK-FC-gustwork-fc0",
      "iptables -I INPUT -i gustwork-fc0 -j GUSTWORK-FC-gustwork-fc0",
      "iptables -C FORWARD -i gustwork-fc0 -j DROP",
      "iptables -I FORWARD -i gustwork-fc0 -j DROP",
      "iptables -C FORWARD -o gustwork-fc0 -j DROP",
      "iptables -I FORWARD -o gustwork-fc0 -j DROP",
    ]);
    expect(h.vmm.hostAddress).toBe("172.30.0.1");
  });

  it("does not add the bridge or its rules twice", async () => {
    await h.vmm.ensureHost();
    const again = new FirecrackerVmm(h.options);
    h.commands.length = 0;
    await again.ensureHost();
    expect(h.commands.filter((c) => c.includes(" -I ") || c.includes("link add"))).toEqual([]);
  });

  it("gives each bridge its own chain, so a second worker or the conformance suite leaves a running worker's rules alone", async () => {
    await h.vmm.ensureHost();
    const other = harness({ bridge: "gustwork-fct0", subnet: "172.31.0.0/24", proxyPort: 45123 });
    try {
      await other.vmm.ensureHost();
      const touched = other.commands.filter((c) => c.startsWith("iptables"));
      expect(touched).toContain("iptables -F GUSTWORK-FC-gustwork-fct0");
      expect(touched).toContain("iptables -A GUSTWORK-FC-gustwork-fct0 -p tcp -d 172.31.0.1 --dport 45123 -j ACCEPT");
      // Nothing it ran names the first worker's chain or bridge.
      expect(touched.filter((c) => /gustwork-fc0\b/.test(c))).toEqual([]);
    } finally {
      await other.close();
    }
    // The longest interface name still makes a chain name iptables accepts (28 characters).
    expect(chainFor("a".repeat(15)).length).toBeLessThanOrEqual(28);
  });

  it("routes sandboxes to the internet in open mode, still keeping them off the host", async () => {
    const open = harness({ open: true, log: (m) => open.commands.push(`log ${m}`) });
    try {
      await open.vmm.ensureHost();
      expect(open.commands).toContain("iptables -I INPUT -i gustwork-fc0 -j GUSTWORK-FC-gustwork-fc0");
      expect(open.commands).toContain("iptables -D FORWARD -i gustwork-fc0 -j DROP");
      expect(open.commands).toContain("sysctl -q -w net.ipv4.ip_forward=1");
      expect(open.commands).toContain("iptables -t nat -A POSTROUTING -s 172.30.0.0/16 ! -o gustwork-fc0 -j MASQUERADE");
      expect(open.commands).not.toContain("iptables -I FORWARD -i gustwork-fc0 -j DROP");
      expect(open.commands.at(-1)).toMatch(/^log .*open egress/);
      const vm = await open.vmm.start({ image: "img", labels: {} });
      const boot = open.api.find((c) => c.path === "/boot-source")!.body as { boot_args: string };
      expect(boot.boot_args).toContain("ip=172.30.0.2::172.30.0.1:255.255.0.0::eth0:off");
      expect(boot.boot_args).toContain("gustwork.dns=1.1.1.1,8.8.8.8");
      await open.vmm.stop(vm.id);
    } finally {
      await open.close();
    }
  });

  it("builds a root filesystem from the image, then boots a microVM on its own tap", async () => {
    await h.vmm.ensureHost();
    h.commands.length = 0;
    const vm = await h.vmm.start({ image: "gustwork-sandbox:local", labels: { run: "run-1", blueprint: "x" } });
    expect(vm.id).toMatch(/^[0-9a-f]{16}$/);
    expect(vm.agent).toEqual({ host: "172.30.0.2", port: 7070 });
    const tap = `hfc${vm.id.slice(0, 11)}`;
    const build = h.commands.find((c) => c.startsWith("mkfs.ext4"))!.match(/(\$DATA\/images\/abc123\.ext4\.[0-9a-f]{8})$/)![1]!;
    expect(h.commands).toEqual([
      "docker image inspect gustwork-sandbox:local",
      "docker create gustwork-sandbox:local",
      `sh -c "$1" export "$2" | tar -xf - -C "$3" sh docker container-1 ${build}.tree`,
      `mkfs.ext4 -q -F -L gustwork -d ${build}.tree ${build}`,
      "docker rm -f container-1",
      `cp --reflink=auto --sparse=always $DATA/images/abc123.ext4 $DATA/vms/${vm.id}/rootfs.ext4`,
      `ip tuntap add dev ${tap} mode tap`,
      `ip link set dev ${tap} master gustwork-fc0`,
      `bridge link set dev ${tap} isolated on`,
      `ip link set dev ${tap} up`,
    ]);
    const vmDir = join(h.dataDir, "vms", vm.id);
    expect(h.api.map((c) => `${c.method} ${c.path}`)).toEqual(["PUT /machine-config", "PUT /boot-source", "PUT /drives/rootfs", "PUT /network-interfaces/eth0", "PUT /actions"]);
    expect(h.api.map((c) => c.body)).toEqual([
      { vcpu_count: 2, mem_size_mib: 2048 },
      { kernel_image_path: "/boot/vmlinux", boot_args: "console=ttyS0 reboot=k panic=1 pci=off quiet ip=172.30.0.2:::255.255.0.0::eth0:off init=/gustwork/init gustwork.port=7070" },
      { drive_id: "rootfs", path_on_host: join(vmDir, "rootfs.ext4"), is_root_device: true, is_read_only: false },
      { iface_id: "eth0", host_dev_name: tap, guest_mac: "06:00:ac:1e:00:02" },
      { action_type: "InstanceStart" },
    ]);
    // What went into the image: the agent, init, and who processes run as.
    const built = JSON.parse(readFileSync(join(h.dataDir, "images/abc123.ext4"), "utf8"));
    expect(built).toEqual({
      config: { uid: 1001, gid: 1002, user: "agent", home: "/home/agent", env: ["PATH=/opt/bin:/usr/bin", "LANG=C"], cwd: "/workspace" },
      files: ["agent.cjs", "config.json", "env", "init"],
      env: "NODE='/opt/bin/node'\n",
    });
    expect(readdirSync(join(h.dataDir, "images"))).toEqual(["abc123.ext4"]);
  });

  it("builds an image once, however many sandboxes start at the same time", async () => {
    const vms = await Promise.all(Array.from({ length: 4 }, () => h.vmm.start({ image: "img", labels: {} })));
    expect(h.commands.filter((c) => c.startsWith("mkfs.ext4")).length).toBe(1);
    expect(vms.map((v) => v.agent.host).sort()).toEqual(["172.30.0.2", "172.30.0.3", "172.30.0.4", "172.30.0.5"]);
    await h.vmm.stop(vms[1]!.id);
    expect((await h.vmm.start({ image: "img", labels: {} })).agent.host).toBe("172.30.0.3");
    expect(h.commands.filter((c) => c.startsWith("mkfs.ext4")).length).toBe(1);
  });

  it("refuses an image without node", async () => {
    h.state.imageUser = "no-node";
    await expect(h.vmm.start({ image: "img", labels: {} })).rejects.toThrow(/no node on its PATH/);
    expect(readdirSync(join(h.dataDir, "images"))).toEqual([]);
    expect(readdirSync(join(h.dataDir, "vms"))).toEqual([]);
    expect(h.commands).toContain("docker rm -f container-1");
  });

  it("lists microVMs for the reaper, across workers, and removes them", async () => {
    const run = await h.vmm.start({ image: "img", labels: { run: "run-1" } });
    const pooled = await h.vmm.start({ image: "img", labels: { pooled: "1700000000000", pool: "default|o/r|main", worker: "0a1b2c3d" } });
    // Another worker on the same host sees the same microVMs.
    const other = new FirecrackerVmm(h.options);
    const sort = <T extends { id: string }>(l: T[]) => l.sort((a, b) => a.id.localeCompare(b.id));
    expect(sort(await other.list())).toEqual(sort([{ id: run.id, runId: "run-1", idleSince: undefined }, { id: pooled.id, runId: undefined, idleSince: 1700000000000, worker: "0a1b2c3d" }]));
    await h.vmm.adopt(pooled.id, "run-2");
    expect((await other.list()).find((s) => s.id === pooled.id)).toEqual({ id: pooled.id, runId: "run-2", idleSince: undefined, worker: "0a1b2c3d" });

    h.commands.length = 0;
    await other.stop(run.id);
    expect(h.commands).toEqual([`ip link del dev hfc${run.id.slice(0, 11)}`]);
    expect(existsSync(join(h.dataDir, "vms", run.id))).toBe(false);
    expect((await h.vmm.list()).map((s) => s.id)).toEqual([pooled.id]);
    // Again, or with something that is not an id: nothing happens.
    await other.stop(run.id);
    await other.stop("../../etc");
    await expect(h.vmm.adopt(run.id, "run-3")).rejects.toThrow(/gone/);
  });

  it("cleans up when a microVM cannot start", async () => {
    const broken = harness({ launch: () => { throw new Error("firecracker: not found"); } });
    try {
      await expect(broken.vmm.start({ image: "img", labels: {} })).rejects.toThrow(/not found/);
      expect(readdirSync(join(broken.dataDir, "vms"))).toEqual([]);
      expect(broken.commands.at(-1)).toMatch(/^ip link del dev hfc/);
    } finally {
      await broken.close();
    }
  });

  it("keeps the last lines of the console in the error when a microVM cannot start", async () => {
    const broken = harness({
      launch: (_bin, _args, logFile) => {
        writeFileSync(logFile, `${Array.from({ length: 30 }, (_, i) => `line ${i + 1}`).join("\n")}\nfailed to open /dev/kvm: Permission denied\n`);
        throw new Error("firecracker exited with 1");
      },
    });
    try {
      const err: Error = await broken.vmm.start({ image: "img", labels: {} }).then(() => { throw new Error("it started"); }, (e) => e);
      expect(err.message).toMatch(/^firecracker exited with 1\nIts console said:\nline 12\n/);
      expect(err.message).toMatch(/failed to open \/dev\/kvm: Permission denied$/);
      expect(err.message).not.toContain("line 11\n");
      // The console went with the microVM's directory: the error is the only copy.
      expect(readdirSync(join(broken.dataDir, "vms"))).toEqual([]);
    } finally {
      await broken.close();
    }
  });

  it("says so when the data directory makes the API socket's path too long", async () => {
    const dataDir = join(mkdtempSync("/tmp/hfc-"), "d".repeat(90));
    mkdirSync(dataDir);
    // A VMM that "opened" its socket: the path is there, and too long for anything to connect to.
    const long = harness({ dataDir, launch: async (_bin, args) => (writeFileSync(args[1]!, ""), 0) });
    try {
      await expect(long.vmm.start({ image: "img", labels: {} })).rejects.toThrow(/fc\.sock is longer than the 107 bytes a Unix socket path may be: use a shorter GUSTWORK_FIRECRACKER_DATA_DIR/);
    } finally {
      await long.close();
      rmSync(join(dataDir, ".."), { recursive: true, force: true });
    }
  });

  it("stops at the host's limit", async () => {
    const small = harness({ maxVms: 1 });
    try {
      const vm = await small.vmm.start({ image: "img", labels: {} });
      await expect(small.vmm.start({ image: "img", labels: {} })).rejects.toThrow(/already runs 1 microVMs/);
      await small.vmm.stop(vm.id);
      await small.vmm.start({ image: "img", labels: {} });
    } finally {
      await small.close();
    }
  });

  it("snapshots a paused microVM's disk and boots new ones from it", async () => {
    const vm = await h.vmm.start({ image: "img", labels: {} });
    writeFileSync(join(h.dataDir, "vms", vm.id, "rootfs.ext4"), "disk with a clone on it");
    h.api.length = 0;
    h.commands.length = 0;
    const ref = await h.vmm.snapshot(vm.id, "Default/Owner Repo@main");
    expect(ref).toMatch(/^snapshot:default-owner-repo-main-[a-z0-9]+\.ext4$/);
    const file = ref.slice("snapshot:".length);
    expect(h.api.map((c) => [c.method, c.path, c.body])).toEqual([["PATCH", "/vm", { state: "Paused" }], ["PATCH", "/vm", { state: "Resumed" }]]);
    expect(h.commands).toEqual([`cp --reflink=auto --sparse=always $DATA/vms/${vm.id}/rootfs.ext4 $DATA/snapshots/${file}.tmp`]);
    expect(readdirSync(join(h.dataDir, "snapshots"))).toEqual([file]);

    h.commands.length = 0;
    const restored = await h.vmm.start({ image: ref, labels: {} });
    expect(h.commands[0]).toBe(`cp --reflink=auto --sparse=always $DATA/snapshots/${file} $DATA/vms/${restored.id}/rootfs.ext4`);
    expect(readFileSync(join(h.dataDir, "vms", restored.id, "rootfs.ext4"), "utf8")).toBe("disk with a clone on it");

    expect(await h.vmm.removeSnapshot(ref)).toBe(true);
    expect(await h.vmm.removeSnapshot(ref)).toBe(true);
    await expect(h.vmm.start({ image: ref, labels: {} })).rejects.toThrow(/does not exist/);
    await expect(h.vmm.start({ image: "snapshot:../../etc/passwd", labels: {} })).rejects.toThrow(/not a snapshot reference/);
  });

  it("resumes the microVM when the copy fails", async () => {
    const vm = await h.vmm.start({ image: "img", labels: {} });
    rmSync(join(h.dataDir, "vms", vm.id, "rootfs.ext4"));
    h.api.length = 0;
    await expect(h.vmm.snapshot(vm.id, "x")).rejects.toThrow();
    expect(h.api.map((c) => (c.body as { state: string }).state)).toEqual(["Paused", "Resumed"]);
    expect(readdirSync(join(h.dataDir, "snapshots"))).toEqual([]);
  });
});

describe("FirecrackerVmm with the jailer", () => {
  const jailer = { bin: "/usr/local/bin/jailer", uidBase: 200_000 };
  let h: ReturnType<typeof harness>;
  beforeEach(() => void (h = harness({ firecracker: "/usr/local/bin/firecracker", jailer })));
  afterEach(() => h.close());

  it("starts each microVM through the jailer, in its own chroot and as its own user", async () => {
    await h.vmm.start({ image: "img", labels: {} });
    h.commands.length = 0;
    h.api.length = 0;
    h.launched.length = 0;
    const vm = await h.vmm.start({ image: "img", labels: { run: "run-1" } });
    const tap = `hfc${vm.id.slice(0, 11)}`;
    const root = `$DATA/jail/firecracker/${vm.id}/root`;
    // The second address in the subnet, so the second uid.
    expect(vm.agent.host).toBe("172.30.0.3");
    expect(h.commands).toEqual([
      "docker image inspect img",
      `chown 200001:200001 ${root}/run`,
      `ln /boot/vmlinux ${root}/vmlinux`,
      `cp --reflink=auto --sparse=always $DATA/images/abc123.ext4 ${root}/rootfs.ext4`,
      `chown 200001:200001 ${root}/rootfs.ext4`,
      `ip tuntap add dev ${tap} mode tap user 200001 group 200001`,
      `ip link set dev ${tap} master gustwork-fc0`,
      `bridge link set dev ${tap} isolated on`,
      `ip link set dev ${tap} up`,
    ]);
    expect(h.launched).toEqual([
      `/usr/local/bin/jailer --id ${vm.id} --exec-file /usr/local/bin/firecracker --uid 200001 --gid 200001 --chroot-base-dir $DATA/jail --cgroup-version 2 -- --api-sock /run/firecracker.socket`,
    ]);
    // What Firecracker is told is relative to its chroot: it cannot name a path outside it.
    const body = (path: string) => h.api.find((c) => c.vm === vm.id && c.path === path)!.body;
    expect(body("/boot-source")).toMatchObject({ kernel_image_path: "/vmlinux" });
    expect(body("/drives/rootfs")).toMatchObject({ path_on_host: "/rootfs.ext4" });
    expect(body("/network-interfaces/eth0")).toMatchObject({ host_dev_name: tap });
    const meta = JSON.parse(readFileSync(join(h.dataDir, "vms", vm.id, "meta.json"), "utf8"));
    expect(meta).toMatchObject({ uid: 200_001, jail: join(h.dataDir, "jail/firecracker", vm.id), labels: { run: "run-1" } });
    // The disk is in the jail only, never beside meta.json where an unjailed VM keeps it.
    expect(existsSync(join(h.dataDir, "vms", vm.id, "rootfs.ext4"))).toBe(false);
    expect(existsSync(join(h.dataDir, "jail/firecracker", vm.id, "root/rootfs.ext4"))).toBe(true);
  });

  it("gives every live microVM another user, and passes on the cgroup version", async () => {
    const v1 = harness({ firecracker: "/opt/fc/firecracker-v1", jailer: { ...jailer, uidBase: 300_000, cgroupVersion: 1 } });
    try {
      await v1.vmm.start({ image: "img", labels: {} });
      expect(v1.launched[0]).toMatch(/--exec-file \/opt\/fc\/firecracker-v1 --uid 300000 --gid 300000 --chroot-base-dir \$DATA\/jail --cgroup-version 1 -- /);
      expect(v1.commands.find((c) => c.startsWith("cp --reflink"))).toMatch(/\$DATA\/jail\/firecracker-v1\/[0-9a-f]{16}\/root\/rootfs\.ext4$/);
    } finally {
      await v1.close();
    }
    const vms = await Promise.all(Array.from({ length: 3 }, () => h.vmm.start({ image: "img", labels: {} })));
    const uids = h.launched.map((l) => /--uid (\d+)/.exec(l)![1]).sort();
    expect(uids).toEqual(["200000", "200001", "200002"]);
    // A stopped VM's user is free again, with its address.
    await h.vmm.stop(vms[0]!.id);
    await h.vmm.start({ image: "img", labels: {} });
    expect(new Set(h.launched.slice(1).map((l) => /--uid (\d+)/.exec(l)![1])).size).toBe(3);
  });

  it("removes the jail with the microVM, also from another worker and when meta.json is gone", async () => {
    const a = await h.vmm.start({ image: "img", labels: {} });
    const b = await h.vmm.start({ image: "img", labels: {} });
    const jail = (id: string) => join(h.dataDir, "jail/firecracker", id);
    expect([existsSync(jail(a.id)), existsSync(jail(b.id))]).toEqual([true, true]);
    h.commands.length = 0;
    await new FirecrackerVmm(h.options).stop(a.id);
    expect(h.commands).toEqual([`ip link del dev hfc${a.id.slice(0, 11)}`]);
    expect([existsSync(jail(a.id)), existsSync(join(h.dataDir, "vms", a.id)), existsSync(jail(b.id))]).toEqual([false, false, true]);
    rmSync(join(h.dataDir, "vms", b.id, "meta.json"));
    await h.vmm.stop(b.id);
    expect(existsSync(jail(b.id))).toBe(false);
    expect(readdirSync(join(h.dataDir, "jail/firecracker"))).toEqual([]);
  });

  it("cleans up the jail when the jailer cannot start", async () => {
    const broken = harness({ firecracker: "/usr/local/bin/firecracker", jailer, launch: () => { throw new Error("jailer: not found"); } });
    try {
      await expect(broken.vmm.start({ image: "img", labels: {} })).rejects.toThrow(/not found/);
      expect(readdirSync(join(broken.dataDir, "vms"))).toEqual([]);
      expect(readdirSync(join(broken.dataDir, "jail/firecracker"))).toEqual([]);
    } finally {
      await broken.close();
    }
  });

  it("snapshots a jailed microVM's disk, as the host's file, and boots a jailed one from it", async () => {
    const vm = await h.vmm.start({ image: "img", labels: {} });
    const disk = join(h.dataDir, "jail/firecracker", vm.id, "root/rootfs.ext4");
    writeFileSync(disk, "jailed disk");
    h.api.length = 0;
    h.commands.length = 0;
    const ref = await h.vmm.snapshot(vm.id, "org/default-owner-repo-main");
    const file = ref.slice("snapshot:".length);
    expect(h.api.map((c) => [c.vm, c.method, c.path, c.body])).toEqual([[vm.id, "PATCH", "/vm", { state: "Paused" }], [vm.id, "PATCH", "/vm", { state: "Resumed" }]]);
    expect(h.commands).toEqual([
      `cp --reflink=auto --sparse=always $DATA/jail/firecracker/${vm.id}/root/rootfs.ext4 $DATA/snapshots/${file}.tmp`,
      `chown 0:0 $DATA/snapshots/${file}.tmp`,
    ]);
    const restored = await h.vmm.start({ image: ref, labels: {} });
    expect(readFileSync(join(h.dataDir, "jail/firecracker", restored.id, "root/rootfs.ext4"), "utf8")).toBe("jailed disk");
  });
});

describe("snapshots on the host", () => {
  let h: ReturnType<typeof harness>;
  beforeEach(() => void (h = harness()));
  afterEach(() => h.close());

  it("tells snapshot references from container images", () => {
    expect(h.vmm.isSnapshot("snapshot:default-o-r-main-abc.ext4")).toBe(true);
    expect(h.vmm.isSnapshot("ghcr.io/acme/snapshot:latest")).toBe(false);
    expect(h.vmm.isSnapshot("gustwork-sandbox:local")).toBe(false);
  });

  it("lists every snapshot with the name it was taken under, whichever worker took it", async () => {
    expect(await h.vmm.listSnapshots()).toEqual([]);
    const vm = await h.vmm.start({ image: "img", labels: {} });
    const one = await h.vmm.snapshot(vm.id, "Org-1/Default Owner-Repo@main");
    const two = await h.vmm.snapshot(vm.id, "org-2/default-owner-repo-main");
    // A copy that a crash cut off takes as much disk. One that another worker is still making is told apart by its name.
    writeFileSync(join(h.dataDir, "snapshots", "org-3-x-abc123.ext4.tmp"), "");
    writeFileSync(join(h.dataDir, "snapshots", "notes.txt"), "");
    const listed = await new FirecrackerVmm(h.options).listSnapshots();
    expect(listed.sort((a, b) => a.name.localeCompare(b.name))).toEqual([
      { image: one, name: snapshotName("Org-1/Default Owner-Repo@main") },
      { image: two, name: "org-2-default-owner-repo-main" },
      { image: "snapshot:org-3-x-abc123.ext4.tmp", name: "org-3-x" },
    ]);
    expect(listed[0]!.name).toBe("org-1-default-owner-repo-main");
    expect(await h.vmm.removeSnapshot(one)).toBe(true);
    expect(await h.vmm.removeSnapshot("snapshot:org-3-x-abc123.ext4.tmp")).toBe(true);
    expect((await h.vmm.listSnapshots()).map((s) => s.image)).toEqual([two]);
    expect(readdirSync(join(h.dataDir, "snapshots")).sort()).toEqual(["notes.txt", two.slice("snapshot:".length)]);
  });
});

describe("files of an unpacked image", () => {
  let dir: string;
  beforeEach(() => {
    dir = mkdtempSync("/tmp/hfc-tree-");
    mkdirSync(join(dir, "host"));
    mkdirSync(join(dir, "tree"));
  });
  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  it("replaces a /gustwork that links out of the tree instead of writing through it", () => {
    const host = join(dir, "host");
    const tree = join(dir, "tree");
    symlinkSync(host, join(tree, "gustwork"));
    const gustwork = ownDirectory(tree, "gustwork");
    writeFileSync(join(gustwork, "init"), "x");
    expect(lstatSync(join(tree, "gustwork")).isDirectory()).toBe(true);
    expect(readdirSync(host)).toEqual([]);
  });

  it("empties a /gustwork the image filled with links", () => {
    const host = join(dir, "host");
    const tree = join(dir, "tree");
    writeFileSync(join(host, "target"), "host file");
    mkdirSync(join(tree, "gustwork"));
    symlinkSync(join(host, "target"), join(tree, "gustwork/config.json"));
    writeFileSync(join(ownDirectory(tree, "gustwork"), "config.json"), "{}");
    expect(readFileSync(join(host, "target"), "utf8")).toBe("host file");
  });

  it("does not read through links", () => {
    const host = join(dir, "host");
    const tree = join(dir, "tree");
    writeFileSync(join(host, "passwd"), "host:x:0:0::/:/bin/sh\n");
    mkdirSync(join(tree, "etc"));
    writeFileSync(join(tree, "etc/group"), "root:x:0:\n");
    symlinkSync(join(host, "passwd"), join(tree, "etc/passwd"));
    symlinkSync(host, join(tree, "linked"));
    expect(readTreeFile(tree, "etc/group")).toBe("root:x:0:\n");
    expect(readTreeFile(tree, "etc/passwd")).toBe("");
    expect(readTreeFile(tree, "linked/passwd")).toBe("");
    expect(readTreeFile(tree, "etc/missing")).toBe("");
  });
});

describe("resolveUser", () => {
  const passwd = "root:x:0:0:root:/root:/bin/sh\nagent:x:1001:1002::/home/agent:/bin/bash\n";
  const group = "root:x:0:\nstaff:x:50:\n";

  it("reads the image's user as Docker does", () => {
    expect(resolveUser("", passwd, group)).toEqual({ uid: 0, gid: 0, user: "root", home: "/root" });
    expect(resolveUser("agent", passwd, group)).toEqual({ uid: 1001, gid: 1002, user: "agent", home: "/home/agent" });
    expect(resolveUser("1001", passwd, group)).toEqual({ uid: 1001, gid: 1002, user: "agent", home: "/home/agent" });
    expect(resolveUser("agent:staff", passwd, group)).toMatchObject({ uid: 1001, gid: 50 });
    expect(resolveUser("4242:7", passwd, group)).toEqual({ uid: 4242, gid: 7, user: undefined, home: "/" });
    expect(() => resolveUser("nobody", passwd, group)).toThrow(/does not have/);
    expect(() => resolveUser("agent:wheel", passwd, group)).toThrow(/does not have/);
  });
});

describe("startFirecrackerBackend", () => {
  it("says what is wrong with a host that cannot run microVMs", async () => {
    expect(() => checkHost({ kernel: "/k", firecracker: "firecracker" }, { platform: "darwin", uid: 0 })).toThrow(/needs a Linux host with KVM/);
    expect(() => checkHost({ kernel: "/k", firecracker: "firecracker" }, { platform: "linux", uid: 1000 })).toThrow(/run as root/);
    if (process.platform !== "linux") await expect(startFirecrackerBackend({ image: "img", proxyPort: 3128, kernel: "/k" })).rejects.toThrow(/Linux host with KVM/);
  });

  it("needs the jailer binary when the jailer is on, and says the microVMs are jailed", async () => {
    const h = harness();
    try {
      const backend = await startFirecrackerBackend({ image: "img", proxyPort: 3128, kernel: "/boot/vmlinux", dataDir: h.dataDir, jailer: { bin: "/opt/fc/jailer", uidBase: 200_000 }, firecracker: "/opt/fc/firecracker", run: h.options.run, launch: h.options.launch, skipHostChecks: true });
      expect(backend.provider.capabilities!().isolationDetail).toBe("Firecracker microVMs (KVM), one guest kernel per sandbox; each VMM jailed in a chroot as its own unprivileged user");
      expect(backend.provider.isSnapshot!("snapshot:x-abc.ext4")).toBe(true);
      expect(await backend.provider.listSnapshots!()).toEqual([]);
    } finally {
      await h.close();
    }
  });

  it("starts a backend whose proxy address is the bridge's", async () => {
    const h = harness();
    try {
      const backend = await startFirecrackerBackend({ image: "img", proxyPort: 3128, kernel: "/boot/vmlinux", dataDir: h.dataDir, memoryMb: 1024, maxVms: 3, run: h.options.run, launch: h.options.launch, skipHostChecks: true });
      expect(backend.proxyHost).toBe("172.30.0.1");
      expect(backend.provider.capabilities!()).toEqual({
        provider: "firecracker", isolation: "vm", isolationDetail: "Firecracker microVMs (KVM), one guest kernel per sandbox",
        snapshots: true, terminal: true, capacity: "This host's memory: 1024 MiB per microVM", maxSandboxes: 3,
      });
      expect(await backend.list()).toEqual([]);
      await backend.close();
    } finally {
      await h.close();
    }
  });
});
