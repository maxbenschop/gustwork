import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import {
  cloneKey,
  cloneScript,
  cloneTag,
  finishCheckout,
  LFS_PULL_SCRIPT,
  LFS_SCRIPT,
  parseGitmodules,
  parseSubmoduleRepos,
  planSubmodules,
  REPO_DIR,
  safeSubmoduleRepos,
  STAGE_CHANGES_CMD,
  stripSubmoduleConfigScript,
  submoduleHostPrefixes,
  submoduleRepo,
} from "../src/index";

const origin = { url: "http://git.gustwork.internal/acme/api.git", insteadOf: submoduleHostPrefixes("github", "https://github.com") };

describe("a workspace's submodule repositories (gustwork#208)", () => {
  it("takes repository names, one per line or comma, without duplicates", () => {
    expect(parseSubmoduleRepos("acme/lib\n acme/Shared.git ,acme/lib\n\nACME/LIB", "github")).toEqual(["acme/lib", "acme/Shared"]);
    expect(parseSubmoduleRepos("", "github")).toEqual([]);
    expect(parseSubmoduleRepos("group/sub/lib", "gitlab")).toEqual(["group/sub/lib"]);
  });

  it("refuses an address, a path that climbs, and a name the host would not have", () => {
    expect(() => parseSubmoduleRepos("https://github.com/acme/lib", "github")).toThrow(/not its address: "owner\/name"/);
    expect(() => parseSubmoduleRepos("git@github.com:acme/lib.git", "github")).toThrow(/not its address/);
    expect(() => parseSubmoduleRepos("acme/../lib", "github")).toThrow(/is not a repository/);
    expect(() => parseSubmoduleRepos("lib", "github")).toThrow(/"owner\/name"/);
    expect(() => parseSubmoduleRepos("group/sub/lib", "github")).toThrow(/is not a repository/);
    expect(() => parseSubmoduleRepos(Array.from({ length: 21 }, (_, i) => `acme/lib-${i}`), "github")).toThrow(/at most 20/);
  });

  it("drops stored names that could not go in a URL", () => {
    expect(safeSubmoduleRepos(["acme/lib", "acme/../x", "a b/c", "ok/one"])).toEqual(["acme/lib", "ok/one"]);
    expect(safeSubmoduleRepos(null)).toEqual([]);
  });

  it("keys pools and snapshots by the list, and leaves the default key alone", () => {
    expect(cloneKey({})).toBe("");
    expect(cloneKey({ submodules: [] })).toBe("");
    expect(cloneKey({ submodules: ["acme/Lib", "acme/a"] })).toBe("submodules=acme/a,acme/lib");
    expect(cloneKey({ partial: false, paths: ["a"], submodules: ["acme/lib"] })).toBe("full|paths=a|submodules=acme/lib");
    expect(cloneTag({ submodules: ["acme/lib"] })).toMatch(/^s[0-9a-f]{10}$/);
    expect(cloneTag({ paths: ["a"], submodules: ["acme/lib"] })).toMatch(/^p[0-9a-f]{10}-s[0-9a-f]{10}$/);
    expect(cloneTag({ paths: ["a"] })).toMatch(/^p[0-9a-f]{10}$/);
  });

  it("knows which addresses of each host name a repository on it", () => {
    expect(submoduleHostPrefixes("github", "https://github.com")).toEqual(["https://github.com/", "git@github.com:", "ssh://git@github.com/"]);
    expect(submoduleHostPrefixes("gitlab", "https://gitlab.example.com/gitlab/")).toEqual(["https://gitlab.example.com/gitlab/", "git@gitlab.example.com:", "ssh://git@gitlab.example.com/"]);
    // Their clone addresses are not the repository's name: only relative submodule addresses resolve there.
    expect(submoduleHostPrefixes("azure-devops", "https://dev.azure.com")).toEqual([]);
    expect(submoduleHostPrefixes("bitbucket-dc", "https://bitbucket.example.com")).toEqual([]);
  });

  it("resolves a submodule's address to a repository, as git would", () => {
    expect(submoduleRepo("https://github.com/acme/lib.git", origin, "acme/api")).toBe("acme/lib");
    expect(submoduleRepo("https://GitHub.com/acme/lib", origin, "acme/api")).toBe("acme/lib");
    expect(submoduleRepo("git@github.com:acme/lib.git", origin, "acme/api")).toBe("acme/lib");
    expect(submoduleRepo("ssh://git@github.com/acme/lib.git", origin, "acme/api")).toBe("acme/lib");
    expect(submoduleRepo("../lib.git", origin, "acme/api")).toBe("acme/lib");
    expect(submoduleRepo("../../other/lib", origin, "acme/api")).toBe("other/lib");
    expect(submoduleRepo("http://git.gustwork.internal/acme/lib.git", origin, "acme/api")).toBe("acme/lib");
    expect(submoduleRepo("https://gitlab.com/acme/lib.git", origin, "acme/api")).toBeUndefined();
    expect(submoduleRepo("https://github.com.evil.example/acme/lib.git", origin, "acme/api")).toBeUndefined();
    expect(submoduleRepo("../../../../etc", origin, "acme/api")).toBeUndefined();
    expect(submoduleRepo("https://github.com/acme/../secret/lib", origin, "acme/api")).toBeUndefined();
  });

  it("reads .gitmodules and plans: the workspace's own repository and its list, nothing else", () => {
    const listed = parseGitmodules(
      ["submodule.lib.path\nvendor/lib", "submodule.lib.url\nhttps://github.com/acme/lib.git", "submodule.self.path\nself", "submodule.self.url\n../api.git", "submodule.x.path\nvendor/x", "submodule.x.url\ngit@github.com:acme/secrets.git", "submodule.far.path\nfar", "submodule.far.url\nhttps://user:pw@gitlab.com/o/r.git", "submodule.bad.path\n../out", "submodule.bad.url\n../lib.git", "submodule.half.path\nhalf", ""].join("\0"),
    );
    expect(listed.map((s) => s.name)).toEqual(["lib", "self", "x", "far", "bad"]);
    const plan = planSubmodules(listed, "acme/api", origin, ["Acme/Lib"]);
    expect(plan.fetch.map((s) => [s.path, s.repo])).toEqual([["vendor/lib", "acme/lib"], ["self", "acme/api"]]);
    expect(plan.refused.map((s) => [s.path, s.reason])).toEqual([
      ["vendor/x", "acme/secrets is not on this workspace's list of submodule repositories (workspace settings → Checkout)"],
      ["far", "it is on gitlab.com, and runs fetch only from this workspace's code host"],
      ["../out", "its path is not a plain directory in the repository"],
    ]);
    // A credential in a submodule's address never reaches the log.
    expect(JSON.stringify(plan.refused.map((s) => s.reason))).not.toContain("pw");
  });
});

/**
 * The real scripts against real repositories: the "code host" is a directory of bare repositories
 * reached over file://, and `insteadOf` maps a made-up host address onto it the way the gateway's
 * address is mapped in a sandbox.
 */
describe("finishCheckout with real git", () => {
  const git = (cwd: string, ...args: string[]) => execFileSync("git", args, { cwd, encoding: "utf8", env: gitEnv(cwd) }).trim();
  let home = "";
  // No developer or CI git config; file:// submodules are allowed, as http ones are in a sandbox.
  const gitEnv = (_cwd?: string) => ({ ...process.env, GIT_CONFIG_GLOBAL: join(home, "gitconfig"), GIT_CONFIG_NOSYSTEM: "1", GIT_ALLOW_PROTOCOL: "file", HOME: home });
  const commit = (cwd: string, message: string) => {
    git(cwd, "add", "-A");
    git(cwd, "-c", "user.name=t", "-c", "user.email=t@t", "commit", "-q", "-m", message);
  };
  const world = () => {
    const dir = mkdtempSync(join(tmpdir(), "gustwork-sub-"));
    home = dir;
    writeFileSync(join(dir, "gitconfig"), "");
    const host = join(dir, "host");
    for (const repo of ["acme/api", "acme/lib", "acme/secrets"]) {
      execFileSync("git", ["init", "-q", "--bare", "-b", "main", join(host, `${repo}.git`)]);
      git(join(host, `${repo}.git`), "config", "uploadpack.allowFilter", "true");
    }
    const lib = join(dir, "lib");
    execFileSync("git", ["init", "-q", "-b", "main", lib]);
    writeFileSync(join(lib, "lib.txt"), "shared code\n");
    commit(lib, "lib");
    git(lib, "push", "-q", join(host, "acme/lib.git"), "main");
    git(lib, "push", "-q", join(host, "acme/secrets.git"), "main");
    const head = git(lib, "rev-parse", "HEAD");

    const api = join(dir, "api");
    execFileSync("git", ["init", "-q", "-b", "main", api]);
    mkdirSync(join(api, "services/payments"), { recursive: true });
    writeFileSync(join(api, "services/payments/main.ts"), "export {};\n");
    writeFileSync(join(api, ".gitmodules"), `[submodule "lib"]\n\tpath = vendor/lib\n\turl = https://code.example/acme/lib.git\n[submodule "rel"]\n\tpath = services/payments/lib\n\turl = ../lib.git\n[submodule "secrets"]\n\tpath = vendor/secrets\n\turl = https://code.example/acme/secrets.git\n`);
    git(api, "add", "-A");
    for (const path of ["vendor/lib", "services/payments/lib", "vendor/secrets"]) git(api, "update-index", "--add", "--cacheinfo", `160000,${head},${path}`);
    git(api, "-c", "user.name=t", "-c", "user.email=t@t", "commit", "-q", "-m", "init");
    git(api, "push", "-q", join(host, "acme/api.git"), "main");
    const root = `file://${host}/`;
    const o = { url: `${root}acme/api.git`, gitConfig: { "core.abbrev": "12" }, insteadOf: ["https://code.example/"] };
    return { dir, host, api, origin: o };
  };
  /** Runs the scripts the way a sandbox does, with REPO_DIR pointed at a temp dir. */
  const runner = (repo: string) => async (cmd: string) => {
    try {
      return { exitCode: 0, stdout: execFileSync("sh", ["-c", cmd.replaceAll(REPO_DIR, repo)], { cwd: repo, encoding: "utf8", env: gitEnv(), stdio: ["ignore", "pipe", "pipe"] }), stderr: "" };
    } catch (e) {
      const err = e as { status?: number; stdout?: string; stderr?: string };
      return { exitCode: err.status ?? 1, stdout: err.stdout ?? "", stderr: err.stderr ?? "" };
    }
  };
  it("checks out the submodules the workspace allows, names the one it refuses, and leaves it empty", async () => {
    const w = world();
    const repo = join(w.dir, "repo");
    execFileSync("sh", ["-c", cloneScript(w.origin, "main").replaceAll(REPO_DIR, repo)], { env: gitEnv() });
    const logs: string[] = [];
    const exec = runner(repo);
    await finishCheckout(exec, "acme/api", w.origin, { submodules: ["acme/lib"] }, (m) => void logs.push(m));

    expect(readFileSync(join(repo, "vendor/lib/lib.txt"), "utf8")).toBe("shared code\n");
    expect(readFileSync(join(repo, "services/payments/lib/lib.txt"), "utf8")).toBe("shared code\n");
    expect(existsSync(join(repo, "vendor/secrets/lib.txt"))).toBe(false);
    expect(logs).toEqual([
      "Submodule vendor/secrets was not checked out: acme/secrets is not on this workspace's list of submodule repositories (workspace settings → Checkout). Its directory is empty.",
      "Downloading submodules vendor/lib (acme/lib), services/payments/lib (acme/lib)",
      "Checked out submodules vendor/lib (acme/lib), services/payments/lib (acme/lib) through the git gateway, read-only",
    ]);
    // Depth 1, and the run's git config is in the submodule for later fetches.
    expect(git(join(repo, "vendor/lib"), "rev-list", "--count", "HEAD")).toBe("1");
    expect(git(join(repo, "vendor/lib"), "config", "core.abbrev")).toBe("12");
    expect(git(join(repo, "vendor/lib"), "config", "--local", "http.lowSpeedTime")).toBe("1800");
    expect(git(repo, "status", "--porcelain")).toBe("");

    // A run never changes a submodule's pin: a checkout that moved (here by a commit inside it) is not staged with the rest.
    git(join(repo, "vendor/lib"), "-c", "user.name=t", "-c", "user.email=t@t", "commit", "-q", "--allow-empty", "-m", "local");
    writeFileSync(join(repo, "change.txt"), "the agent's change\n");
    expect(git(repo, "status", "--porcelain")).toContain("vendor/lib");
    execFileSync("sh", ["-c", STAGE_CHANGES_CMD], { cwd: repo, env: gitEnv() });
    expect(git(repo, "diff", "--cached", "--name-only")).toBe("change.txt");

    // Before a snapshot, the run's config leaves every submodule again.
    execFileSync("sh", ["-c", stripSubmoduleConfigScript(w.origin)], { cwd: repo, env: gitEnv() });
    expect(() => git(join(repo, "vendor/lib"), "config", "core.abbrev")).toThrow();
    expect(() => git(join(repo, "services/payments/lib"), "config", "core.abbrev")).toThrow();
  });

  it("skips a submodule outside the workspace's directories, and says when an allowed one cannot be fetched", async () => {
    const w = world();
    const repo = join(w.dir, "repo");
    execFileSync("sh", ["-c", cloneScript(w.origin, "main", undefined, { paths: ["services/payments"] }).replaceAll(REPO_DIR, repo)], { env: gitEnv() });
    const logs: string[] = [];
    const exec = runner(repo);
    const allowed = ["acme/lib", "acme/secrets"];
    // acme/secrets is on the list, but the host no longer has it.
    execFileSync("mv", [join(w.host, "acme/secrets.git"), join(w.host, "acme/gone.git")]);
    await finishCheckout(exec, "acme/api", w.origin, { paths: ["services/payments"], submodules: allowed }, (m) => void logs.push(m));
    expect(readFileSync(join(repo, "services/payments/lib/lib.txt"), "utf8")).toBe("shared code\n");
    expect(existsSync(join(repo, "vendor"))).toBe(false);
    expect(logs).toEqual(["Downloading submodule services/payments/lib (acme/lib)", "Checked out submodule services/payments/lib (acme/lib) through the git gateway, read-only"]);

    const full = join(w.dir, "full");
    execFileSync("sh", ["-c", cloneScript(w.origin, "main").replaceAll(REPO_DIR, full)], { env: gitEnv() });
    const again: string[] = [];
    const execFull = runner(full);
    await finishCheckout(execFull, "acme/api", w.origin, { submodules: allowed }, (m) => void again.push(m));
    expect(again[1]).toContain("Checked out submodules vendor/lib (acme/lib), services/payments/lib (acme/lib)");
    expect(again[2]).toMatch(/^Submodule vendor\/secrets could not be fetched from acme\/secrets, so its directory is empty: .*Check that Gustwork's code host connection can read acme\/secrets\.$/s);
  });

  it("does nothing, and logs nothing, in a repository without submodules or LFS", async () => {
    const w = world();
    const plain = join(w.dir, "plain");
    execFileSync("git", ["init", "-q", "-b", "main", plain], { env: gitEnv() });
    writeFileSync(join(plain, "a.txt"), "a\n");
    commit(plain, "a");
    const logs: string[] = [];
    await finishCheckout(runner(plain), "acme/api", w.origin, {}, (m) => void logs.push(m));
    expect(logs).toEqual([]);
    expect(git(plain, "status", "--porcelain")).toBe("");
  });

  const hasLfs = (() => {
    try {
      execFileSync("git", ["lfs", "version"], { stdio: "ignore" });
      return true;
    } catch {
      return false;
    }
  })();

  describe.skipIf(!hasLfs)("Git LFS", () => {
    const content = "a large texture\n".repeat(100);
    /** A repository with LFS files in two services and the root, served over file:// (git-lfs copies between local repositories). */
    const lfsWorld = () => {
      const dir = mkdtempSync(join(tmpdir(), "gustwork-lfs-"));
      home = dir;
      writeFileSync(join(dir, "gitconfig"), "");
      const upstream = join(dir, "upstream");
      execFileSync("git", ["init", "-q", "-b", "main", upstream], { env: gitEnv() });
      git(upstream, "config", "uploadpack.allowFilter", "true");
      git(upstream, "lfs", "install", "--local");
      writeFileSync(join(upstream, ".gitattributes"), "*.bin filter=lfs diff=lfs merge=lfs -text\n");
      for (const service of ["payments", "search"]) {
        mkdirSync(join(upstream, "services", service), { recursive: true });
        writeFileSync(join(upstream, "services", service, "data.bin"), `${service} ${content}`);
        writeFileSync(join(upstream, "services", service, "it's odd name.bin"), `odd ${service} ${content}`);
      }
      writeFileSync(join(upstream, "root.bin"), `root ${content}`);
      writeFileSync(join(upstream, "README.md"), "# lfs\n");
      commit(upstream, "init");
      return { dir, upstream, origin: { url: `file://${upstream}`, gitConfig: {} } };
    };
    const pointer = (file: string) => readFileSync(file, "utf8").startsWith("version https://git-lfs.github.com/spec/v1");

    it("turns the pointer files of a clone made without LFS filters into real contents, and commits new files as pointers", async () => {
      const w = lfsWorld();
      const repo = join(w.dir, "repo");
      execFileSync("sh", ["-c", cloneScript(w.origin, "main").replaceAll(REPO_DIR, repo)], { env: gitEnv() });
      expect(pointer(join(repo, "root.bin"))).toBe(true);
      // The download may take hours, so what it is about is said before it starts (gustwork#456).
      const logs: string[] = [];
      let saidBefore: string[] = [];
      const exec = runner(repo);
      await finishCheckout((cmd) => ((saidBefore = cmd === LFS_PULL_SCRIPT ? [...logs] : saidBefore), exec(cmd)), "acme/api", w.origin, {}, (m) => void logs.push(m));
      expect(saidBefore).toEqual(["Git LFS: downloading the contents of 5 files"]);
      expect(logs).toEqual([...saidBefore, "Git LFS: downloaded the contents of the checked-out LFS files through the git gateway"]);
      expect(readFileSync(join(repo, "root.bin"), "utf8")).toBe(`root ${content}`);
      expect(readFileSync(join(repo, "services/search/it's odd name.bin"), "utf8")).toBe(`odd search ${content}`);
      expect(git(repo, "status", "--porcelain")).toBe("");

      // What the agent adds is stored as a pointer, with the content in the clone's LFS store for the push.
      const model = "a new model\n".repeat(50);
      writeFileSync(join(repo, "model.bin"), model);
      commit(repo, "add a model");
      expect(git(repo, "cat-file", "-p", "HEAD:model.bin")).toContain(`oid sha256:${createHash("sha256").update(model).digest("hex")}`);
      expect(readFileSync(join(repo, ".git/hooks/pre-push"), "utf8")).toContain("git lfs pre-push");

      // A second time (a warm start from a snapshot of this clone) there is nothing to download.
      const again: string[] = [];
      await finishCheckout(runner(repo), "acme/api", w.origin, {}, (m) => void again.push(m));
      expect(again).toEqual(["Git LFS is set up: LFS files have their contents"]);
    });

    it("downloads only the LFS files of the workspace's directories, and writes nothing outside them", async () => {
      const w = lfsWorld();
      const repo = join(w.dir, "repo");
      const clone = { paths: ["services/payments"] };
      execFileSync("sh", ["-c", cloneScript(w.origin, "main", undefined, clone).replaceAll(REPO_DIR, repo)], { env: gitEnv() });
      const logs: string[] = [];
      await finishCheckout(runner(repo), "acme/api", w.origin, clone, (m) => void logs.push(m));
      expect(logs[0]).toBe("Git LFS: downloading the contents of 3 files");
      expect(readFileSync(join(repo, "services/payments/data.bin"), "utf8")).toBe(`payments ${content}`);
      expect(readFileSync(join(repo, "root.bin"), "utf8")).toBe(`root ${content}`);
      expect(existsSync(join(repo, "services/search"))).toBe(false);
      // Three objects came down: the two in payments and the root's, not the two in search.
      const objects = execFileSync("find", [join(repo, ".git/lfs/objects"), "-type", "f"], { encoding: "utf8" }).trim().split("\n");
      expect(objects).toHaveLength(3);
      expect(git(repo, "status", "--porcelain")).toBe("");
    });

    it("puts the pointers back and fails with git's words when an object cannot be downloaded", async () => {
      const w = lfsWorld();
      const repo = join(w.dir, "repo");
      execFileSync("sh", ["-c", cloneScript(w.origin, "main").replaceAll(REPO_DIR, repo)], { env: gitEnv() });
      // The host lost an object.
      const oid = createHash("sha256").update(`root ${content}`).digest("hex");
      execFileSync("rm", [join(w.upstream, ".git/lfs/objects", oid.slice(0, 2), oid.slice(2, 4), oid)]);
      await expect(finishCheckout(runner(repo), "acme/api", w.origin, {}, () => {})).rejects.toThrow(/Git LFS files could not be downloaded through the git gateway: [\s\S]*root\.bin/);
      expect(pointer(join(repo, "root.bin"))).toBe(true);
      expect(existsSync(join(repo, "services/payments/data.bin"))).toBe(true);
    });

    it("says so when the image has no git-lfs", async () => {
      const w = lfsWorld();
      const repo = join(w.dir, "repo");
      execFileSync("sh", ["-c", cloneScript(w.origin, "main").replaceAll(REPO_DIR, repo)], { env: gitEnv() });
      const logs: string[] = [];
      const exec = runner(repo);
      await finishCheckout((cmd) => exec(cmd === LFS_SCRIPT ? cmd.replace("command -v git-lfs", "command -v git-lfs-not-installed") : cmd), "acme/api", w.origin, {}, (m) => void logs.push(m));
      expect(logs).toEqual([expect.stringContaining("the sandbox image has no git-lfs")]);
      expect(pointer(join(repo, "root.bin"))).toBe(true);
    });
  });
});
