import { execFileSync, spawnSync } from "node:child_process";
import { chmodSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  addSignature,
  generateSigningKey,
  identityRefusal,
  settleCommit,
  signingKeyFingerprint,
  signingPublicKey,
  sshSign,
  withTrailers,
  type CommitSettings,
} from "../src/index";
import { cleanUpWorlds, RealGitWorld } from "./real-git-world";

afterEach(cleanUpWorlds);

const bot = { name: "acme-agent[bot]", email: "41+acme-agent[bot]@users.noreply.github.com" };
const sam = { name: "Sam Lee", email: "sam@example.com" };

describe("withTrailers", () => {
  it("adds a trailer block after a blank line", () => {
    expect(withTrailers("Fix it\n", ["Signed-off-by: A <a@x>"])).toBe("Fix it\n\nSigned-off-by: A <a@x>\n");
  });

  it("joins a trailer block the message already ends in", () => {
    expect(withTrailers("Fix it\n\nBody.\n\nRefs: #1\n", ["Signed-off-by: A <a@x>"])).toBe("Fix it\n\nBody.\n\nRefs: #1\nSigned-off-by: A <a@x>\n");
  });

  it("adds nothing twice", () => {
    const once = withTrailers("Fix it\n", ["Co-authored-by: Sam Lee <sam@example.com>"]);
    expect(withTrailers(once, ["co-authored-by: Sam Lee <sam@example.com>"])).toBe(once);
  });
});

describe("settleCommit", () => {
  const raw = (author: string) =>
    `tree 4b825dc642cb6eb9a060e54bf8d69288fbee4904\nparent ${"a".repeat(40)}\nauthor ${author} 1700000000 +0100\ncommitter gustwork[bot] <bot@gustwork.local> 1700000001 +0100\n\ngustwork: implement plan\n`;
  const settings: CommitSettings = { identity: bot, coAuthors: [sam], signOff: true };

  it("gives the agent's commit the configured author and committer, the co-author and the sign-off, and moves its parent", () => {
    const out = settleCommit(raw("gustwork[bot] <bot@gustwork.local>"), settings, new Map([["a".repeat(40), "b".repeat(40)]]));
    expect(out).toBe(
      `tree 4b825dc642cb6eb9a060e54bf8d69288fbee4904\nparent ${"b".repeat(40)}\n` +
        `author acme-agent[bot] <41+acme-agent[bot]@users.noreply.github.com> 1700000000 +0100\n` +
        `committer acme-agent[bot] <41+acme-agent[bot]@users.noreply.github.com> 1700000001 +0100\n\n` +
        `gustwork: implement plan\n\nCo-authored-by: Sam Lee <sam@example.com>\nSigned-off-by: acme-agent[bot] <41+acme-agent[bot]@users.noreply.github.com>\n`,
    );
    // Settling a settled commit changes nothing.
    expect(settleCommit(out, settings)).toBe(out);
  });

  it("keeps a person's own commit theirs, and names nobody as their own co-author", () => {
    const out = settleCommit(raw("Sam Lee <sam@example.com>"), settings);
    expect(out).toContain("\nauthor Sam Lee <sam@example.com> 1700000000 +0100\n");
    expect(out).not.toContain("Co-authored-by");
  });

  it("drops an old signature, so the new one covers what is pushed", () => {
    const signed = addSignature(raw("gustwork[bot] <bot@gustwork.local>"), "-----BEGIN SSH SIGNATURE-----\nabc\n-----END SSH SIGNATURE-----\n");
    expect(signed).toContain("gpgsig -----BEGIN SSH SIGNATURE-----\n abc\n -----END SSH SIGNATURE-----\n\n");
    expect(settleCommit(signed, settings)).not.toContain("gpgsig");
  });
});

describe("identityRefusal", () => {
  it("quotes the host's words for a signature or identity refusal", () => {
    const out = "remote: error: GH006: Protected branch update failed for refs/heads/main.\nremote: error: Commits must have verified signatures.\n ! [remote rejected] x -> x (protected branch hook declined)\nerror: failed to push some refs";
    expect(identityRefusal(out)).toContain("Commits must have verified signatures.");
    expect(identityRefusal("remote: You cannot push commits for 'bot@gustwork.local'. You can only push commits if the committer email is one of your own verified emails.")).toBeTruthy();
  });

  it("ignores other failures", () => {
    expect(identityRefusal(" ! [rejected] x -> x (fetch first)\nerror: failed to push some refs")).toBeUndefined();
    expect(identityRefusal("fatal: unable to access: Could not resolve host")).toBeUndefined();
  });
});

const hasSshKeygen = spawnSync("ssh-keygen", ["-?"]).error === undefined;

describe.skipIf(!hasSshKeygen)("SSH signatures", () => {
  it("are what ssh-keygen verifies for the git namespace", () => {
    const dir = mkdtempSync(join(tmpdir(), "gustwork-sshsig-"));
    const key = generateSigningKey();
    expect(signingPublicKey(key.privateKey)).toBe(key.publicKey);
    expect(signingKeyFingerprint(key.publicKey)).toMatch(/^SHA256:[A-Za-z0-9+/]{43}$/);
    writeFileSync(join(dir, "allowed"), `bot@example.com ${key.publicKey}\n`);
    writeFileSync(join(dir, "sig"), sshSign("hello\n", key.privateKey));
    const ok = spawnSync("ssh-keygen", ["-Y", "verify", "-f", join(dir, "allowed"), "-I", "bot@example.com", "-n", "git", "-s", join(dir, "sig")], { input: "hello\n", encoding: "utf8" });
    expect(ok.status, ok.stderr).toBe(0);
    const tampered = spawnSync("ssh-keygen", ["-Y", "verify", "-f", join(dir, "allowed"), "-I", "bot@example.com", "-n", "git", "-s", join(dir, "sig")], { input: "hullo\n", encoding: "utf8" });
    expect(tampered.status).not.toBe(0);
  });
});

describe("commit identity against real git", { timeout: 60_000 }, () => {
  const branch = "gustwork/my-plan-abc123";
  const inputs = { branch, plan: "# Plan\n\nAdd app.txt." };
  const commit: CommitSettings = { identity: bot, coAuthors: [sam], signOff: true };

  it("pushes commits from the configured identity, with the co-author and the sign-off", async () => {
    const w = new RealGitWorld();
    const { result } = await w.run("implement-plan", { ...inputs, commit }, (t) => t.write("app.txt", "one\n"));
    expect(result.error).toBeUndefined();
    expect(result.status).toBe("succeeded");
    const [author, committer, ...body] = w.git("log", "-1", "--format=%an <%ae>%n%cn <%ce>%n%B", branch).trim().split("\n");
    expect(author).toBe(`${bot.name} <${bot.email}>`);
    expect(committer).toBe(`${bot.name} <${bot.email}>`);
    expect(body.join("\n")).toContain(`Co-authored-by: Sam Lee <sam@example.com>\nSigned-off-by: ${bot.name} <${bot.email}>`);
  });

  it.skipIf(!hasSshKeygen)("signs every pushed commit with a key the sandbox never sees, and git verifies it", async () => {
    const w = new RealGitWorld();
    const key = generateSigningKey();
    const { result, repo } = await w.run("implement-plan", { ...inputs, commit }, (t) => t.write("app.txt", "one\n"), { signCommit: async (payload) => sshSign(payload, key.privateKey) });
    expect(result.error).toBeUndefined();
    expect(result.status).toBe("succeeded");
    const allowed = join(repo, "..", "allowed-signers");
    writeFileSync(allowed, `${bot.email} ${key.publicKey}\n`);
    const ok = spawnSync("git", ["-c", "gpg.format=ssh", "-c", `gpg.ssh.allowedSignersFile=${allowed}`, "verify-commit", branch], { cwd: w.remote, encoding: "utf8" });
    expect(ok.status, ok.stderr).toBe(0);
    expect(ok.stderr).toContain('Good "git" signature');
    // The key is nowhere in the clone the agent worked in.
    const grep = spawnSync("grep", ["-r", "-l", "PRIVATE KEY", repo], { encoding: "utf8" });
    expect(grep.stdout).toBe("");
  });

  it("leaves commits the branch already has alone on a continued run, a person's and earlier agent ones", async () => {
    const w = new RealGitWorld();
    // An earlier run, before commit settings existed: its commit carries the old bot identity.
    const first = await w.run("implement-plan", inputs, (t) => t.write("app.txt", "one\n"));
    expect(first.result.status).toBe("succeeded");
    const theirs = w.land(branch, { "fix.txt": "from Sam\n" }, "person's fix");
    const before = w.git("rev-list", branch).trim().split("\n");

    const second = await w.run("implement-plan", { ...inputs, commit, instructions: "Blue." }, (t) => t.write("colour.txt", "blue\n"));
    expect(second.result.error).toBeUndefined();
    expect(second.result.status).toBe("succeeded");
    expect(second.events.some((e) => e.type === "log" && e.message.includes("meanwhile"))).toBe(false);
    const after = w.git("rev-list", branch).trim().split("\n");
    // Everything that was on the branch keeps its id; only the new commit is settled.
    expect(after.slice(-before.length)).toEqual(before);
    expect(after).toContain(theirs);
    expect(w.git("log", "-1", "--format=%an <%ae>%n%B", branch)).toContain(`${bot.name} <${bot.email}>`);
    expect(w.git("log", "-1", "--format=%an <%ae>", theirs).trim()).not.toBe(`${bot.name} <${bot.email}>`);
  });

  it("stops on Needs you with the host's words when the host refuses unsigned commits", async () => {
    const w = new RealGitWorld();
    const hook = join(w.remote, "hooks", "pre-receive");
    writeFileSync(hook, `#!/bin/sh\necho "error: Commits must have verified signatures." >&2\nexit 1\n`);
    chmodSync(hook, 0o755);
    const { result } = await w.run("implement-plan", { ...inputs, commit: { ...commit, settingsUrl: "https://gustwork.example/w/1?tab=settings#ws-commits" } }, (t) => t.write("app.txt", "one\n"));
    expect(result.status).toBe("needs_human");
    expect(result.error).toContain("Commits must have verified signatures.");
    expect(result.error).toContain("https://gustwork.example/w/1?tab=settings#ws-commits");
    expect(execFileSync("git", ["branch", "--list", branch], { cwd: w.remote, encoding: "utf8" })).toBe("");
  });
  describe("restack-stack", () => {
    const stackPlan = "# Plan\n\n## PR stack\n\n### PR 1: Add file 1\n- file-1.txt\n\n### PR 2: Add file 2\n- file-2.txt\n";
    const build = async (w: RealGitWorld) => {
      const built = await w.run("implement-stack", { branch, plan: stackPlan, commit }, (t) => t.write(`file-${t.n}.txt`, `change ${t.n}\n`));
      expect(built.result.status).toBe("succeeded");
      w.squashMerge(1);
      return built.stack.map((x) => (x.position === 1 ? { ...x, state: "merged" as const } : x));
    };

    it.skipIf(!hasSshKeygen)("settles and signs the commits a restack rebased, and git verifies them", async () => {
      const w = new RealGitWorld();
      const stack = await build(w);
      const key = generateSigningKey();
      const { result, repo } = await w.run("restack-stack", { branch, stack, commit }, () => {}, { signCommit: async (payload) => sshSign(payload, key.privateKey) });
      expect(result.error).toBeUndefined();
      expect(result.status).toBe("succeeded");
      const top = `${branch}/pr-2`;
      expect(w.git("log", "-1", "--format=%cn <%ce>", top).trim()).toBe(`${bot.name} <${bot.email}>`);
      const allowed = join(repo, "..", "allowed-signers");
      writeFileSync(allowed, `${bot.email} ${key.publicKey}\n`);
      const ok = spawnSync("git", ["-c", "gpg.format=ssh", "-c", `gpg.ssh.allowedSignersFile=${allowed}`, "verify-commit", top], { cwd: w.remote, encoding: "utf8" });
      expect(ok.status, ok.stderr).toBe(0);
    });

    it.skipIf(!hasSshKeygen)("settles and signs the merge commit of a merge restack, keeping both parents", async () => {
      const w = new RealGitWorld();
      const stack = await build(w);
      const top = `${branch}/pr-2`;
      const before = w.git("rev-parse", top);
      const key = generateSigningKey();
      const { result, repo } = await w.run("restack-stack", { branch, stack, commit, restackMode: "merge" }, () => {}, { signCommit: async (payload) => sshSign(payload, key.privateKey) });
      expect(result.error).toBeUndefined();
      expect(result.status).toBe("succeeded");
      expect(w.git("log", "-1", "--format=%an <%ae> / %cn <%ce>", top).trim()).toBe(`${bot.name} <${bot.email}> / ${bot.name} <${bot.email}>`);
      expect(w.git("rev-parse", `${top}^1`)).toBe(before);
      expect(w.git("rev-parse", `${top}^2`)).toBe(w.git("rev-parse", "main"));
      const allowed = join(repo, "..", "allowed-signers");
      writeFileSync(allowed, `${bot.email} ${key.publicKey}\n`);
      const ok = spawnSync("git", ["-c", "gpg.format=ssh", "-c", `gpg.ssh.allowedSignersFile=${allowed}`, "verify-commit", top], { cwd: w.remote, encoding: "utf8" });
      expect(ok.status, ok.stderr).toBe(0);
    });

    it("stops on Needs you with the host's words when the host refuses the restacked commits", async () => {
      const w = new RealGitWorld();
      const stack = await build(w);
      const hook = join(w.remote, "hooks", "pre-receive");
      writeFileSync(hook, `#!/bin/sh\necho "error: Commits must have verified signatures." >&2\nexit 1\n`);
      chmodSync(hook, 0o755);
      const { result } = await w.run("restack-stack", { branch, stack, commit: { ...commit, settingsUrl: "https://gustwork.example/w/1?tab=settings#ws-commits" } });
      expect(result.status).toBe("needs_human");
      expect(result.error).toContain("Commits must have verified signatures.");
      expect(result.error).toContain("https://gustwork.example/w/1?tab=settings#ws-commits");
    });
  });
});
