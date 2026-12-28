import { execFileSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { mkdirSync, mkdtempSync, readdirSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { buildSnapshot, cloneScript, EXCLUDE_SETUP_OUTPUT, LFS_SCRIPT, REPO_DIR, type CloneOptions, type Sandbox, type SandboxProvider } from "../src/index";

const origin = { url: "http://git.test/acme/api.git", gitConfig: { "http.proxy": "http://p:lease@proxy:3128" } };

describe("cloneScript", () => {
  // Runs the real script against a local repo, with REPO_DIR pointed at a temp dir.
  const git = (cwd: string, ...args: string[]) => execFileSync("git", args, { cwd, encoding: "utf8" }).trim();
  const setup = () => {
    const dir = mkdtempSync(join(tmpdir(), "gustwork-clone-"));
    const upstream = join(dir, "upstream");
    execFileSync("git", ["init", "-q", "-b", "main", upstream]);
    git(upstream, "-c", "user.name=t", "-c", "user.email=t@t", "commit", "-q", "--allow-empty", "-m", "one");
    const url = `file://${upstream}`;
    const run = (repoDir: string) =>
      execFileSync("sh", ["-c", cloneScript({ url, gitConfig: { "core.abbrev": "12" } }, "main").replaceAll(REPO_DIR, repoDir)], { encoding: "utf8" });
    return { dir, upstream, run };
  };

  it("clones when there is no snapshot, and only fetches the delta when there is", () => {
    const { dir, upstream, run } = setup();
    const repo = join(dir, "repo");
    expect(run(repo)).not.toContain("gustwork:warm-clone");
    // What a snapshot leaves behind: installed dependencies, a dirty tracked file, an unset credential.
    writeFileSync(join(repo, "node_modules.marker"), "deps");
    git(repo, "config", "--unset", "core.abbrev");
    // Every later fetch gives up on a connection that has gone silent (gustwork#373), also from a snapshot made before that.
    const idleLimit = () => ["http.lowSpeedLimit", "http.lowSpeedTime"].map((k) => git(repo, "config", "--local", k));
    expect(idleLimit()).toEqual(["1", "1800"]);
    git(repo, "config", "--unset", "http.lowSpeedLimit");
    git(repo, "config", "--unset", "http.lowSpeedTime");
    git(upstream, "-c", "user.name=t", "-c", "user.email=t@t", "commit", "-q", "--allow-empty", "-m", "two");

    expect(run(repo)).toContain("gustwork:warm-clone");
    expect(git(repo, "log", "-1", "--format=%s")).toBe("two");
    expect(git(repo, "rev-parse", "--abbrev-ref", "HEAD")).toBe("main");
    expect(git(repo, "config", "core.abbrev")).toBe("12");
    expect(idleLimit()).toEqual(["1", "1800"]);
    expect(git(repo, "config", "user.name")).toBe("gustwork[bot]");
    expect(git(dir, "-C", repo, "status", "--porcelain")).toContain("node_modules.marker");
  });

  it("hides what setup.sh left behind from git on a warm start, but keeps it", () => {
    const { dir, upstream, run } = setup();
    const repo = join(dir, "repo");
    run(repo);
    // What a setup script might leave that the repo does not ignore.
    mkdirSync(join(repo, ".venv", "bin"), { recursive: true });
    writeFileSync(join(repo, ".venv", "bin", "python"), "");
    writeFileSync(join(repo, "schema.d.ts"), "export {}");
    writeFileSync(join(repo, "odd[1]*.txt"), "");
    execFileSync("sh", ["-c", EXCLUDE_SETUP_OUTPUT], { cwd: repo });
    git(upstream, "-c", "user.name=t", "-c", "user.email=t@t", "commit", "-q", "--allow-empty", "-m", "two");

    expect(run(repo)).toContain("gustwork:warm-clone");
    expect(git(repo, "status", "--porcelain")).toBe("");
    expect(git(repo, "ls-files", "--others", "--exclude-standard")).toBe("");
    // Only those exact paths are hidden: a same-named file elsewhere, made by the agent, still shows.
    mkdirSync(join(repo, "src"));
    writeFileSync(join(repo, "src", "schema.d.ts"), "");
    expect(git(repo, "status", "--porcelain")).toBe("?? src/");
  });

  describe("partial and sparse clones (gustwork#206)", () => {
    const commit = (cwd: string, message: string) => {
      git(cwd, "add", "-A");
      git(cwd, "-c", "user.name=t", "-c", "user.email=t@t", "commit", "-q", "-m", message);
    };
    // A monorepo with two large services, served by a git that allows filters, as the code hosts do.
    const monorepo = () => {
      const dir = mkdtempSync(join(tmpdir(), "gustwork-mono-"));
      const upstream = join(dir, "upstream");
      execFileSync("git", ["init", "-q", "-b", "main", upstream]);
      git(upstream, "config", "uploadpack.allowFilter", "true");
      for (const service of ["payments", "search"]) {
        mkdirSync(join(upstream, "services", service), { recursive: true });
        for (let i = 0; i < 20; i++) writeFileSync(join(upstream, "services", service, `data-${i}.bin`), randomBytes(50_000));
      }
      mkdirSync(join(upstream, ".gustwork"));
      writeFileSync(join(upstream, ".gustwork", "config.yml"), "checks: []\n");
      writeFileSync(join(upstream, "README.md"), "# mono\n");
      commit(upstream, "one");
      const url = `file://${upstream}`;
      const run = (repoDir: string, clone?: CloneOptions) => execFileSync("sh", ["-c", cloneScript({ url }, "main", undefined, clone).replaceAll(REPO_DIR, repoDir)], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] });
      const packed = (repo: string) => Number(/size-pack: (\d+)/.exec(git(repo, "count-objects", "-v"))![1]);
      const tracked = (repo: string) => readdirSync(repo, { recursive: true, encoding: "utf8" }).filter((f) => !f.startsWith(".git/") && f !== ".git" && statSync(join(repo, f)).isFile()).sort();
      return { dir, upstream, run, packed, tracked, commit };
    };

    it("downloads far less for a workspace's directories than a full clone", () => {
      const { dir, run, packed } = monorepo();
      run(join(dir, "full"), { partial: false });
      run(join(dir, "blobless"));
      run(join(dir, "sparse"), { paths: ["services/payments"] });
      const [full, blobless, sparse] = ["full", "blobless", "sparse"].map((d) => packed(join(dir, d)));
      // 2 MB of files: all of it, all of it once checked out, and half of it.
      expect(full).toBeGreaterThan(1900);
      expect(blobless).toBeGreaterThan(1900);
      expect(sparse).toBeLessThan(full! * 0.6);
      expect(git(join(dir, "blobless"), "config", "remote.origin.partialclonefilter")).toBe("blob:none");
      expect(git(join(dir, "full"), "config", "--default", "", "remote.origin.partialclonefilter")).toBe("");
    });

    it("checks out only the workspace's directories, the root's files and .gustwork", () => {
      const { dir, run, tracked } = monorepo();
      const repo = join(dir, "repo");
      run(repo, { paths: ["services/payments"] });
      const files = tracked(repo);
      expect(files).toContain("README.md");
      expect(files).toContain(".gustwork/config.yml");
      expect(files).toContain("services/payments/data-0.bin");
      expect(files.filter((f) => f.startsWith("services/search/"))).toEqual([]);
      // Files elsewhere are still one command away.
      expect(git(repo, "ls-tree", "--name-only", "origin/main", "services/")).toBe("services/payments\nservices/search");
    });

    it("keeps both options on a warm start, and fetches only the new commit's files in its directories", () => {
      const { dir, upstream, run, packed, tracked, commit } = monorepo();
      const repo = join(dir, "repo");
      run(repo, { paths: ["services/payments"] });
      const before = packed(repo);
      writeFileSync(join(upstream, "services", "search", "big.bin"), randomBytes(400_000));
      writeFileSync(join(upstream, "services", "payments", "new.txt"), "new\n");
      commit(upstream, "two");

      expect(run(repo, { paths: ["services/payments"] })).toContain("gustwork:warm-clone");
      expect(git(repo, "log", "-1", "--format=%s")).toBe("two");
      expect(tracked(repo)).toContain("services/payments/new.txt");
      expect(tracked(repo).filter((f) => f.startsWith("services/search/"))).toEqual([]);
      // The other service's 400 kB never came down.
      expect(packed(repo) - before).toBeLessThan(100);
    });

    it("follows the workspace when its directories change under a warm sandbox", () => {
      const { dir, run, tracked } = monorepo();
      const repo = join(dir, "repo");
      run(repo, { paths: ["services/payments"] });
      expect(run(repo, { paths: ["services/search"] })).toContain("gustwork:warm-clone");
      expect(tracked(repo).some((f) => f.startsWith("services/payments/"))).toBe(false);
      expect(tracked(repo)).toContain("services/search/data-0.bin");
      expect(run(repo)).toContain("gustwork:warm-clone");
      expect(tracked(repo)).toContain("services/payments/data-0.bin");
    });

    it("never puts a stored path that is not a plain directory into the script", () => {
      const script = cloneScript(origin, "main", undefined, { paths: ["services/payments", "../etc", "a'; rm -rf /; '", "-x"] });
      expect(script).toContain("sparse-checkout set --cone 'services/payments' '.gustwork'");
      expect(script).not.toContain("rm -rf /;");
      expect(script).not.toContain("../etc");
    });
  });

  it("re-clones over a snapshot of another repo", () => {
    const { dir, run } = setup();
    const repo = join(dir, "repo");
    execFileSync("git", ["init", "-q", repo]);
    git(repo, "remote", "add", "origin", "file:///somewhere/else");
    expect(run(repo)).not.toContain("gustwork:warm-clone");
    expect(git(repo, "log", "-1", "--format=%s")).toBe("one");
  });
});

describe("buildSnapshot", () => {
  function fake(opts: { setup?: boolean; setupFails?: boolean } = {}) {
    const commands: { cmd: string; env?: Record<string, string>; timeoutMs?: number }[] = [];
    let destroyed = false;
    const sandbox: Sandbox = {
      id: "sb-snap",
      async exec(cmd, o) {
        commands.push({ cmd, env: o?.env, timeoutMs: o?.timeoutMs });
        if (cmd === "git rev-parse HEAD") return { exitCode: 0, stdout: "abc123\n", stderr: "" };
        if (cmd.startsWith("test -f")) return { exitCode: opts.setup ? 0 : 1, stdout: "", stderr: "" };
        if (cmd.startsWith("sh .gustwork/setup.sh") && opts.setupFails) return { exitCode: 1, stdout: "", stderr: "npm ERR!" };
        return { exitCode: 0, stdout: "", stderr: "" };
      },
      readFile: async () => "",
      writeFile: async () => {},
      destroy: async () => void (destroyed = true),
    };
    const snapshots: string[] = [];
    const created: Record<string, string>[] = [];
    const provider: SandboxProvider = {
      create: async (o) => {
        created.push(o.labels ?? {});
        return sandbox;
      },
      snapshot: async (sb, name) => {
        snapshots.push(`${sb.id}:${name}`);
        return "sha256:snap";
      },
    };
    return { provider, commands, snapshots, created, isDestroyed: () => destroyed };
  }
  const input = (provider: SandboxProvider) => ({ provider, image: "base:1", origin, base: "main", name: "default-acme-api", env: { HTTPS_PROXY: "http://lease@p" } });

  it("clones, runs the repo's setup script, removes the run credential, then snapshots", async () => {
    const f = fake({ setup: true });
    const snap = await buildSnapshot(input(f.provider), () => 42);
    expect(snap).toEqual({ image: "sha256:snap", commit: "abc123", builtAt: 42 });
    const cmds = f.commands.map((c) => c.cmd);
    expect(cmds[0]).toContain("git clone");
    expect(cmds).toContain("sh .gustwork/setup.sh");
    expect(cmds[cmds.indexOf("sh .gustwork/setup.sh") + 1]).toContain(EXCLUDE_SETUP_OUTPUT);
    // The lease goes from the clone's config and from each submodule's, last of all.
    expect(cmds.at(-2)).toBe(`git -C ${REPO_DIR} config --unset-all 'http.proxy'`);
    expect(cmds.at(-1)).toContain("git submodule foreach");
    expect(cmds.at(-1)).toContain("--unset-all '\\''http.proxy'\\''");
    // Submodules and Git LFS come before the setup script, which builds against them (gustwork#208).
    expect(cmds.indexOf(LFS_SCRIPT)).toBeGreaterThan(0);
    expect(cmds.indexOf(LFS_SCRIPT)).toBeLessThan(cmds.indexOf("sh .gustwork/setup.sh"));
    // Only the repository's own script has a time limit: a large download takes as long as it needs (gustwork#456).
    expect(f.commands.filter((c) => c.timeoutMs !== undefined).map((c) => c.cmd)).toEqual(["sh .gustwork/setup.sh"]);
    expect(f.commands.find((c) => c.cmd === "sh .gustwork/setup.sh")?.env).toEqual({ HTTPS_PROXY: "http://lease@p" });
    expect(f.snapshots).toEqual(["sb-snap:default-acme-api"]);
    expect(f.isDestroyed()).toBe(true);
    // Labelled with its start time, so the reaper removes it if the worker dies mid-build.
    expect(f.created).toEqual([{ snapshot: "default-acme-api", pooled: "42" }]);
  });

  it("has the environment's config files in place for the setup script, and takes them out before the snapshot", async () => {
    const f = fake({ setup: true });
    await buildSnapshot({ ...input(f.provider), files: [{ path: "~/.npmrc", content: "registry=https://npm.internal/\n" }] });
    const cmds = f.commands.map((c) => c.cmd);
    const at = cmds.indexOf("sh .gustwork/setup.sh");
    expect(cmds[at - 1]).toMatch(/cat > "\$f"' gustwork-file '~\/\.npmrc'$/);
    expect(cmds[at + 1]).toMatch(/rm -f "\$f"' gustwork-file '~\/\.npmrc'$/);
    expect(JSON.stringify(cmds)).not.toContain("npm.internal");
  });

  it("readies the sandbox between the config files and the setup script, which alone gets the variables that gives (gustwork#401)", async () => {
    const f = fake({ setup: true });
    const lines: string[] = [];
    await buildSnapshot({
      ...input(f.provider),
      files: [{ path: "~/.config/go/env", content: "GOPRIVATE=git.internal\n" }],
      prepare: async (sandbox, env, log) => {
        await sandbox.exec("get ready", { env });
        log("no Java");
        return { ...env, JAVA_TOOL_OPTIONS: "-Dx=y" };
      },
      log: (m) => lines.push(m),
    });
    const at = f.commands.findIndex((c) => c.cmd === "get ready");
    expect(f.commands[at - 1]!.cmd).toMatch(/cat > "\$f"' gustwork-file '~\/\.config\/go\/env'$/);
    expect(f.commands[at]!.env).toEqual({ HTTPS_PROXY: "http://lease@p" });
    expect(f.commands[at + 1]!.cmd).toBe("sh .gustwork/setup.sh");
    expect(f.commands[at + 1]!.env).toEqual({ HTTPS_PROXY: "http://lease@p", JAVA_TOOL_OPTIONS: "-Dx=y" });
    expect(f.commands.filter((c) => c.env && "JAVA_TOOL_OPTIONS" in c.env)).toHaveLength(1);
    expect(lines).toContain("snapshot default-acme-api: no Java");
  });

  it("skips setup when the repo has no setup script", async () => {
    const f = fake();
    await buildSnapshot({ ...input(f.provider), prepare: () => Promise.reject(new Error("nothing to get ready for")) });
    expect(f.commands.map((c) => c.cmd)).not.toContain("sh .gustwork/setup.sh");
    expect(f.snapshots).toHaveLength(1);
  });

  it("takes no snapshot when setup fails, and still destroys the sandbox", async () => {
    const f = fake({ setup: true, setupFails: true });
    await expect(buildSnapshot(input(f.provider))).rejects.toThrow("npm ERR!");
    expect(f.snapshots).toEqual([]);
    expect(f.isDestroyed()).toBe(true);
  });
});
