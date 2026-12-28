import { spawnSync } from "node:child_process";
import { mkdtempSync, readdirSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { WHOLE_OUTPUT_BYTES } from "@gustwork/core";
import { describe, expect, it, vi } from "vitest";
import { isolationOf, KubernetesSandboxProvider, labelValue, memoryQuantity, NETWORK_POLICY, networkPolicy, startKubernetesBackend, type Kube } from "../src/index";
import type { KubeExec } from "../src/kube";

/** A promise that is settled from outside. */
function later<T>() {
  let reject!: (err: Error) => void;
  const promise = new Promise<T>((_, no) => (reject = no));
  return { promise, reject };
}

/** An in-memory API: pods become Running on the second look, like a real start. */
function fakeKube(opts: { waiting?: { reason: string; message?: string }; execOut?: (command: string[]) => string } = {}) {
  const pods = new Map<string, any>();
  const policies = new Map<string, any>();
  const namespaces = new Set<string>(["sandboxes"]);
  const calls: { method: string; path: string; body?: any }[] = [];
  const execs: string[][] = [];
  /** What each exec was sent on stdin, by index in `execs`. */
  const inputs: Buffer[] = [];
  const kube: Kube = {
    connection: { server: "http://fake", source: "test" },
    async request(method, path, body: any, o) {
      calls.push({ method, path, body });
      const reply = (status: number, b?: unknown) => {
        if (status >= 300 && !o?.allow?.includes(status)) throw new Error(`${method} ${path}: ${status}`);
        return { status, body: b as never };
      };
      const [base] = path.split("?");
      const ns = /^\/api\/v1\/namespaces\/([^/]+)$/.exec(base!);
      if (ns) return reply(namespaces.has(ns[1]!) ? 200 : 404);
      if (base === "/api/v1/namespaces" && method === "POST") return namespaces.add(body.metadata.name), reply(201);
      const policy = /networkpolicies(?:\/(.+))?$/.exec(base!);
      if (policy) {
        if (method === "GET") return reply(policies.has(policy[1]!) ? 200 : 404, policies.get(policy[1]!));
        if (method === "PUT" && !policies.has(policy[1]!)) return reply(404);
        policies.set(body.metadata.name, body);
        return reply(200);
      }
      const pod = /\/pods(?:\/(.+))?$/.exec(base!)!;
      if (method === "POST") return pods.set(body.metadata.name, { ...body, looks: 0 }), reply(201);
      if (method === "DELETE") return reply(pods.delete(pod[1]!) ? 200 : 404);
      if (method === "PATCH") {
        const p = pods.get(pod[1]!);
        for (const kind of ["labels", "annotations"]) {
          for (const [k, v] of Object.entries(body.metadata[kind] as Record<string, string | null>)) {
            if (v === null) delete p.metadata[kind][k];
            else p.metadata[kind][k] = v;
          }
        }
        return reply(200);
      }
      if (!pod[1]) return reply(200, { items: [...pods.values()] });
      const p = pods.get(pod[1]);
      if (!p) return reply(404);
      p.looks++;
      const state = opts.waiting ? { waiting: opts.waiting } : p.looks > 1 ? { running: {} } : { waiting: { reason: "ContainerCreating" } };
      return reply(200, { ...p, status: { phase: state.running ? "Running" : "Pending", podIP: "10.0.0.9", containerStatuses: [{ name: "sandbox", state }] } });
    },
    exec(_ns, _pod, command, o): KubeExec {
      const i = execs.push(command) - 1;
      inputs[i] = Buffer.alloc(0);
      const out = opts.execOut?.(command) ?? "";
      const done = Promise.resolve().then(() => (out && o?.onStdout?.(Buffer.from(out)), 0));
      return { done, write: (d) => void (inputs[i] = Buffer.concat([inputs[i]!, Buffer.from(d)])), end() {}, resize() {}, pause() {}, resume() {}, close() {} };
    },
  };
  return { kube, pods, policies, namespaces, calls, execs, inputs };
}

describe("helpers", () => {
  it("writes Docker memory sizes as Kubernetes quantities", () => {
    // Lower case is Docker's spelling (binary units); upper case is already a Kubernetes quantity.
    expect(["8g", "512m", "2gb", "8Gi", "1500M", "64k"].map(memoryQuantity)).toEqual(["8Gi", "512Mi", "2Gi", "8Gi", "1500M", "64Ki"]);
  });

  it("keeps valid label values and makes the rest valid without merging different ones", () => {
    expect(labelValue("0b9c7f8e-1f0a-4a55-9a3b-0d6f6c1f2a11")).toBe("0b9c7f8e-1f0a-4a55-9a3b-0d6f6c1f2a11");
    const a = labelValue("default|owner/repo|main");
    const b = labelValue("default|owner/repo|main2");
    expect(a).toMatch(/^default_owner_repo_main-[0-9a-f]{8}$/);
    expect(a).not.toBe(b);
    for (const v of [a, labelValue("x".repeat(200)), labelValue("///"), labelValue("-edge-")]) expect(v).toMatch(/^[A-Za-z0-9]([A-Za-z0-9_.-]{0,61}[A-Za-z0-9])?$/);
  });

  it("reads the boundary from the RuntimeClass", () => {
    expect([undefined, "gvisor", "runsc", "kata-qemu", "kata-fc", "custom"].map(isolationOf)).toEqual(["container", "sandboxed-container", "sandboxed-container", "vm", "vm", "sandboxed-container"]);
  });
});

describe("KubernetesSandboxProvider", () => {
  it("starts a locked-down Pod and waits until it runs", async () => {
    const { kube, pods } = fakeKube();
    const provider = new KubernetesSandboxProvider({ kube, namespace: "sandboxes", image: "img:1", cpus: 4, memory: "8g", runtimeClass: "gvisor", imagePullSecret: "regcred", podSpec: { nodeSelector: { pool: "sandboxes" } } });
    const sandbox = await provider.create({ labels: { run: "0b9c7f8e-1f0a-4a55-9a3b-0d6f6c1f2a11", pool: "default|o/r|main" } });
    expect(sandbox.id).toMatch(/^sb-[0-9a-f]{16}$/);
    const pod = pods.get(sandbox.id);
    expect(pod.metadata.labels).toMatchObject({ gustwork: "sandbox", "gustwork/run": "0b9c7f8e-1f0a-4a55-9a3b-0d6f6c1f2a11" });
    expect(pod.metadata.annotations["gustwork/pool"]).toBe("default|o/r|main");
    expect(pod.spec).toMatchObject({
      restartPolicy: "Never",
      automountServiceAccountToken: false,
      enableServiceLinks: false,
      runtimeClassName: "gvisor",
      imagePullSecrets: [{ name: "regcred" }],
      dnsPolicy: "None",
      nodeSelector: { pool: "sandboxes" },
    });
    expect(pod.spec.containers[0]).toMatchObject({
      image: "img:1",
      command: ["sleep", "infinity"],
      resources: { requests: { cpu: "250m", memory: "512Mi" }, limits: { cpu: "4", memory: "8Gi" } },
      securityContext: { allowPrivilegeEscalation: false, capabilities: { drop: ["ALL"] } },
    });
    expect(provider.capabilities()).toMatchObject({ provider: "kubernetes", isolation: "sandboxed-container", snapshots: false, terminal: true });
    expect(provider.snapshot).toBeUndefined();
  });

  it("keeps cluster DNS when egress is open", () => {
    const { kube } = fakeKube();
    const spec = new KubernetesSandboxProvider({ kube, namespace: "sandboxes", image: "img:1", open: true }).manifest("sb-1").spec as Record<string, unknown>;
    expect(spec.dnsPolicy).toBeUndefined();
  });

  it("fails fast, and removes the Pod, when the image cannot be pulled", async () => {
    const { kube, pods } = fakeKube({ waiting: { reason: "ImagePullBackOff", message: "pull access denied" } });
    const provider = new KubernetesSandboxProvider({ kube, namespace: "sandboxes", image: "nope:1" });
    await expect(provider.create({})).rejects.toThrow(/ImagePullBackOff: pull access denied/);
    expect(pods.size).toBe(0);
  });

  it("lists sandboxes by run and idle age, and adopts a pooled one", async () => {
    const { kube } = fakeKube();
    const provider = new KubernetesSandboxProvider({ kube, namespace: "sandboxes", image: "img:1" });
    const pooled = await provider.create({ labels: { pooled: "1700000000000", worker: "0a1b2c3d" } });
    expect(await provider.list()).toEqual([{ id: pooled.id, runId: undefined, idleSince: 1700000000000, worker: "0a1b2c3d" }]);
    await pooled.adopt!("run-1");
    expect(await provider.list()).toEqual([{ id: pooled.id, runId: "run-1", idleSince: undefined, worker: "0a1b2c3d" }]);
    await pooled.destroy();
    await pooled.destroy();
    expect(await provider.list()).toEqual([]);
  });

  /** Runs what an exec would run in the Pod, here: the same argv, the same bytes on stdin. */
  const runHere = (argv: string[], input: Buffer) => spawnSync(argv[0]!, argv.slice(1), { input, encoding: "utf8" });
  const secret = "http://run-1:s3cr3t-lease@10.1.2.3:3128";

  it("keeps the environment out of the command line: it travels on stdin", async () => {
    const { kube, execs, inputs } = fakeKube();
    const sandbox = await new KubernetesSandboxProvider({ kube, namespace: "sandboxes", image: "img:1" }).create({});
    const cwd = realpathSync(mkdtempSync(join(tmpdir(), "gustwork k8s-")));
    try {
      const env = { HTTP_PROXY: secret, QUOTED: "it's \"a\" $HOME `x`\ntwo lines", "odd.name": "kept" };
      await sandbox.exec('printf "%s|" "$HTTP_PROXY" "$QUOTED" "$(pwd)"; cat', { cwd, env, stdin: "héllo" });
      const argv = execs.at(-1)!;
      // The command line is the request URL on the wire, which audit logs keep.
      expect(argv.join(" ")).not.toContain("s3cr3t");
      expect(argv.join(" ")).not.toContain(cwd);
      expect(argv.slice(0, 2)).toEqual(["sh", "-c"]);
      expect(argv.slice(-5)).toEqual(["sh", "-c", 'head -c "$0" | sh -lc "$1"', "6", argv.at(-1)]);
      expect(inputs.at(-1)!.toString()).toContain(`export HTTP_PROXY='${secret}'`);
      // A name no shell can export still reaches the command through env(1), as it did on the command line.
      expect(inputs.at(-1)!.toString()).toContain(`set -- env 'odd.name=kept' "$@"`);
      expect(inputs.at(-1)!.toString()).toMatch(/export GUSTWORK_EXEC_ID='[0-9a-f-]{36}'/);
      const ran = runHere(argv, inputs.at(-1)!);
      expect(ran.stdout).toContain(`${secret}|${env.QUOTED}|${cwd}|héllo`);
      expect(ran.status).toBe(0);

      // Without input the command sees the end of stdin at once, whatever the protocol can close.
      await sandbox.exec("cat; echo done");
      const quiet = runHere(execs.at(-1)!, Buffer.concat([inputs.at(-1)!, Buffer.from("never read")]));
      expect(quiet.stdout).toContain("done");
      expect(quiet.stdout).not.toContain("never read");

      await sandbox.exec("true", { cwd: join(cwd, "missing") });
      expect(runHere(execs.at(-1)!, inputs.at(-1)!).status).toBe(1);
    } finally {
      rmSync(cwd, { recursive: true, force: true });
    }
    await sandbox.writeFile("/a/b.txt", "xyz");
    expect(execs.at(-1)).toEqual(["sh", "-c", 'mkdir -p "$0" && head -c "$2" > "$1"', "/a", "/a/b.txt", "3"]);
  });

  it("keeps the end of an output longer than asked for, and reads no file that is too large", async () => {
    let out = "a lot of output\n";
    const { kube } = fakeKube({ execOut: () => out });
    const sandbox = await new KubernetesSandboxProvider({ kube, namespace: "sandboxes", image: "img:1" }).create({});
    expect(await sandbox.exec("x", { maxOutput: 7 })).toEqual({ exitCode: 0, stdout: "output\n", stderr: "", truncated: true });
    expect(await sandbox.readFile("/x")).toBe(out);
    out = "x".repeat(WHOLE_OUTPUT_BYTES + 1);
    await expect(sandbox.readFile("/x")).rejects.toThrow("readFile /x: over 64 MB, too large to read");
  });

  it("gives a spawned command its environment on stdin, ahead of its own input", async () => {
    const { kube, execs, inputs } = fakeKube();
    const sandbox = await new KubernetesSandboxProvider({ kube, namespace: "sandboxes", image: "img:1" }).create({});
    const proc = await sandbox.spawn!(["sh", "-c", 'echo "$HTTP_PROXY"; cat'], { env: { HTTP_PROXY: secret } });
    proc.write(Buffer.from("typed later"));
    expect(execs.at(-1)!.join(" ")).not.toContain("s3cr3t");
    expect(runHere(execs.at(-1)!, inputs.at(-1)!).stdout).toBe(`${secret}\ntyped later`);
  });

  it("stops reading a process's output while it is paused, and reads on to stop it", async () => {
    const { kube } = fakeKube();
    const calls: string[] = [];
    const watched: Kube = { ...kube, exec: (...args) => ({ ...kube.exec(...args), pause: () => void calls.push("pause"), resume: () => void calls.push("resume") }) };
    const sandbox = await new KubernetesSandboxProvider({ kube: watched, namespace: "sandboxes", image: "img:1" }).create({});
    const proc = await sandbox.spawn!(["yes"]);
    proc.pause!();
    proc.resume!();
    proc.pause!();
    proc.kill();
    expect(calls).toEqual(["pause", "resume", "pause", "resume"]);
  });

  it("stops a snapshot it can't write to disk, and says why", async () => {
    const { kube } = fakeKube();
    let closed = false;
    // A tar that never ends by itself.
    const endless: Kube = {
      ...kube,
      exec: (_ns, _pod, _command, o) => {
        const timer = setInterval(() => o?.onStdout?.(Buffer.alloc(64 * 1024)), 1);
        const { promise, reject } = later<number>();
        const close = () => (clearInterval(timer), (closed = true), reject(new Error("closed")));
        return { done: promise, write() {}, end() {}, resize() {}, pause() {}, resume() {}, close };
      },
    };
    const sandbox = await new KubernetesSandboxProvider({ kube: endless, namespace: "sandboxes", image: "img:1" }).create({});
    const archive = (sandbox as unknown as { archive(paths: string[], file: string): Promise<unknown> }).archive.bind(sandbox);
    await expect(archive(["~"], join(tmpdir(), "gustwork-no-such-directory", "layer.tar.gz"))).rejects.toThrow("ENOENT");
    expect(closed).toBe(true);
  });

  it("gives a terminal its environment in a file that is removed once read", async () => {
    const dir = mkdtempSync(join(tmpdir(), "gustwork-k8s-"));
    // The first exec saves the file; here its path is played back as that exec's output.
    const { kube, execs, inputs } = fakeKube({ execOut: (c) => (c.some((a) => a.includes(".gustwork-env-")) ? `${dir}/.gustwork-env-test\n` : "") });
    try {
      const sandbox = await new KubernetesSandboxProvider({ kube, namespace: "sandboxes", image: "img:1" }).create({});
      await sandbox.spawn!(["sh", "-c", 'echo "$TERM $HTTP_PROXY"'], { env: { HTTP_PROXY: secret }, pty: { cols: 80, rows: 24 } });
      const [save, run] = execs.slice(-2) as [string[], string[]];
      expect([...save, ...run].join(" ")).not.toContain("s3cr3t");
      expect(inputs.at(-1)!.length).toBe(0);
      // Save for real (into `dir` instead of /dev/shm), then run the terminal's command line.
      const saved = runHere(["sh", "-c", save[2]!.replace("/dev/shm /tmp", dir), ...save.slice(3)], inputs.at(-2)!);
      expect(saved.stdout.trim()).toMatch(/\.gustwork-env-[0-9a-f-]{36}$/);
      expect(runHere([...run.slice(0, 3), saved.stdout.trim(), ...run.slice(4)], Buffer.alloc(0)).stdout).toBe(`xterm-256color ${secret}\n`);
      expect(readdirSync(dir)).toEqual([]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("startKubernetesBackend", () => {
  const base = { namespace: "sandboxes", image: "img:1", proxyPort: 3128, proxyHost: "10.1.2.3" };

  it("allows sandboxes the proxy port and nothing else", () => {
    expect(networkPolicy(base).spec).toEqual({
      podSelector: { matchLabels: { gustwork: "sandbox" } },
      policyTypes: ["Ingress", "Egress"],
      ingress: [],
      egress: [{ to: [{ ipBlock: { cidr: "10.1.2.3/32" } }], ports: [{ protocol: "TCP", port: 3128 }] }],
    });
    expect(networkPolicy({ ...base, workers: { namespace: "gustwork", labels: { app: "worker" } } }).spec.egress[0]!.to).toEqual([
      { namespaceSelector: { matchLabels: { "kubernetes.io/metadata.name": "gustwork" } }, podSelector: { matchLabels: { app: "worker" } } },
    ]);
  });

  /**
   * A cluster where one sandbox's tries to reach another go as `tries` says, and the other one's
   * tries to reach itself as `own` says. The last of each repeats.
   */
  const reach = (tries: string[], own = ["open"]) => {
    const next = (results: string[]) => (results.length > 1 ? results.shift()! : results[0]!);
    const answers = { "command -v node": () => "/usr/bin/node", "10.0.0.9": () => next(tries), "127.0.0.1": () => next(own) };
    return fakeKube({ execOut: (c) => Object.entries(answers).find(([part]) => c.some((a) => a.includes(part)))?.[1]() ?? "" });
  };

  /** Starts the backend without waiting for real time to pass, and says how many seconds it would have taken. */
  async function start(cluster: ReturnType<typeof fakeKube>, namespace = "sandboxes") {
    const logs: string[] = [];
    vi.useFakeTimers();
    try {
      const from = Date.now();
      const result = startKubernetesBackend({ ...base, namespace, kube: cluster.kube, log: (m) => logs.push(m) }).then(
        (backend) => ({ backend, error: undefined, logs, seconds: (Date.now() - from) / 1000 }),
        (error: Error) => ({ backend: undefined, error: error.message, logs, seconds: (Date.now() - from) / 1000 }),
      );
      await vi.advanceTimersByTimeAsync(300_000);
      return await result;
    } finally {
      vi.useRealTimers();
    }
  }

  it("creates the namespace and the policy, then refuses to start when sandboxes can reach each other", async () => {
    const open = reach(["open"]);
    const refused = await start(open, "new-ns");
    expect(refused.error).toMatch(/NetworkPolicy gustwork-sandbox-egress is not enforced/);
    // Long enough for a slow plugin, and not for ever.
    expect(refused.seconds).toBeGreaterThan(20);
    expect(refused.seconds).toBeLessThan(60);
    expect(open.namespaces.has("new-ns")).toBe(true);
    expect(open.policies.has(NETWORK_POLICY)).toBe(true);
    expect(open.pods.size, "probe pods are removed").toBe(0);

    const blocked = reach(["blocked"]);
    const { backend, logs, seconds } = await start(blocked);
    expect(backend?.proxyHost).toBe("10.1.2.3");
    expect(logs.join()).toMatch(/verified/);
    expect(seconds, "a policy that holds is not checked again").toBeLessThan(5);
    expect(blocked.pods.size).toBe(0);
  });

  it("waits for a policy that applies a moment after the Pods start (gustwork#432)", async () => {
    const late = reach(["open", "open", "open", "blocked"]);
    const { error, logs } = await start(late);
    expect(error).toBeUndefined();
    expect(logs).toEqual([expect.stringMatching(/can still reach each other/), expect.stringMatching(/verified/)]);
    expect(late.pods.size).toBe(0);
  });

  it("doesn't take a failed connection for a policy once sandboxes could reach each other", async () => {
    // One hiccup between connections that work.
    expect((await start(reach(["open", "blocked", "open"]))).error).toMatch(/is not enforced/);
    // Nobody is listening any more, so every connection fails.
    expect((await start(reach(["open", "blocked"], ["open", "blocked"]))).error).toMatch(/is not enforced/);
    // The sandbox that tries is gone, so its commands say nothing.
    expect((await start(reach(["open", ""]))).error).toMatch(/is not enforced/);
  });

  it("leaves a chart-installed policy alone, and insists that it exists", async () => {
    const { kube, calls } = fakeKube();
    await expect(startKubernetesBackend({ ...base, kube, networkPolicy: "external", verifyEgress: false })).rejects.toThrow(/NetworkPolicy gustwork-sandbox-egress is missing/);
    expect(calls.some((c) => c.method !== "GET")).toBe(false);
  });

  it("applies no policy with open egress, and needs a proxy address", async () => {
    const { kube, policies } = fakeKube();
    await startKubernetesBackend({ ...base, kube, open: true });
    expect(policies.size).toBe(0);
    await expect(startKubernetesBackend({ ...base, kube, proxyHost: "" })).rejects.toThrow(/GUSTWORK_K8S_PROXY_HOST/);
  });

  describe("snapshot references", () => {
    it("treats anything in the snapshot repository as a snapshot, and nothing else", () => {
      const { kube } = fakeKube();
      const provider = new KubernetesSandboxProvider({ kube, namespace: "sandboxes", image: "img:1", snapshots: { repository: "registry.internal/gustwork/snapshots" } });
      expect(provider.isSnapshot("registry.internal/gustwork/snapshots@sha256:abc")).toBe(true);
      expect(provider.isSnapshot("registry.internal/gustwork/snapshots:o-1-default-acme-api-main")).toBe(true);
      expect(provider.isSnapshot("Registry.Internal/gustwork/snapshots")).toBe(true);
      expect(provider.isSnapshot("registry.internal/gustwork/other:1")).toBe(false);
      expect(provider.isSnapshot("ghcr.io/gustwork/snapshots:1")).toBe(false);
      expect(new KubernetesSandboxProvider({ kube, namespace: "sandboxes", image: "img:1" }).isSnapshot("registry.internal/gustwork/snapshots:1")).toBe(false);
    });

    it("lists the snapshot repository's tags by digest, under the names they were taken with", async () => {
      const { kube } = fakeKube();
      const calls: string[] = [];
      let refuse = false;
      const tags: Record<string, string> = { "o-11111111-1111-4111-8111-111111111111-default-acme-api-main": "sha256:aaa", "o-22222222-2222-4222-8222-222222222222-default-acme-api-main": "sha256:bbb" };
      const fake = (async (input: string | URL | Request, init?: RequestInit) => {
        const url = new URL(String(input));
        calls.push(`${init?.method ?? "GET"} ${url.pathname}${url.search}`);
        if (refuse) return new Response(null, { status: 405 });
        if (url.pathname === "/v2/gustwork/snapshots/tags/list") {
          const page2 = url.searchParams.get("last") === "x";
          const names = Object.keys(tags);
          return new Response(JSON.stringify({ tags: page2 ? [names[1]] : [names[0]] }), page2 ? {} : { headers: { link: '</v2/gustwork/snapshots/tags/list?n=1000&last=x>; rel="next"' } });
        }
        const tag = decodeURIComponent(url.pathname.split("/manifests/")[1] ?? "");
        return new Response(null, tags[tag] ? { headers: { "docker-content-digest": tags[tag] } } : { status: 404 });
      }) as typeof fetch;
      const provider = new KubernetesSandboxProvider({ kube, namespace: "sandboxes", image: "img:1", snapshots: { repository: "registry.internal/gustwork/snapshots", fetch: fake } });
      expect(await provider.listSnapshots!()).toEqual(
        Object.entries(tags).map(([name, digest]) => ({ image: `registry.internal/gustwork/snapshots:${name}@${digest}`, name })),
      );
      expect(calls.filter((c) => c.startsWith("HEAD"))).toHaveLength(2);
      for (const s of await provider.listSnapshots!()) expect(provider.isSnapshot(s.image)).toBe(true);

      // Asked for some names only, it resolves the digest of those and of no other tag.
      calls.length = 0;
      const [first] = Object.keys(tags);
      expect(await provider.listSnapshots!((name) => name === first)).toEqual([{ image: `registry.internal/gustwork/snapshots:${first}@${tags[first!]}`, name: first }]);
      expect(calls.filter((c) => c.startsWith("HEAD"))).toEqual([`HEAD /v2/gustwork/snapshots/manifests/${first}`]);
      expect(calls.filter((c) => c.startsWith("GET"))).toHaveLength(2);
      calls.length = 0;
      expect(await provider.listSnapshots!(() => false)).toEqual([]);
      expect(calls.filter((c) => c.startsWith("HEAD"))).toEqual([]);

      // A registry that deletes nothing would list the same leftovers for ever.
      calls.length = 0;
      refuse = true;
      expect(await provider.removeSnapshot!(`registry.internal/gustwork/snapshots:${first}@${tags[first!]}`)).toBe(true);
      expect(calls).toEqual([`DELETE /v2/gustwork/snapshots/manifests/${first}`, `DELETE /v2/gustwork/snapshots/manifests/${tags[first!]}`]);
      expect(await provider.listSnapshots!()).toEqual([]);
      expect(calls).toHaveLength(2);
    });
  });
});
