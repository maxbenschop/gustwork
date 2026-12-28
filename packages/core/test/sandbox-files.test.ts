import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { MAX_SANDBOX_FILE_BYTES, MAX_SANDBOX_FILES, normalizeSandboxFiles, removeSandboxFiles, sandboxFilePathError, writeSandboxFiles, type Sandbox } from "../src/index";

describe("sandboxFilePathError", () => {
  it.each(["~/.npmrc", "~/.config/pip/pip.conf", "~/.m2/settings.xml", "/etc/pip.conf", "~/.config/go/env"])("accepts %s", (p) => {
    expect(sandboxFilePathError(p)).toBeUndefined();
  });

  it.each([
    ["", "needs a path"],
    [".npmrc", "start the path"],
    ["~", "start the path"],
    ["~/", "name one file"],
    ["~/../etc/passwd", "name one file"],
    ["/etc/./pip.conf", "name one file"],
    ["~/a//b", "name one file"],
    ["~/.npmrc; rm -rf /", "letters, numbers"],
    ["~/$(id)", "letters, numbers"],
    ["~/a\nb", "letters, numbers"],
    [`~/${"a".repeat(300)}`, "too long"],
  ])("rejects %j", (p, why) => {
    expect(sandboxFilePathError(p)).toContain(why);
  });
});

describe("normalizeSandboxFiles", () => {
  it("trims paths, drops empty rows, uses LF and ends files with a newline", () => {
    expect(
      normalizeSandboxFiles([
        { path: " ~/.npmrc ", content: "registry=https://npm.internal/\r\nalways-auth=true" },
        { path: "", content: "  " },
        { path: "~/.empty", content: "" },
      ]),
    ).toEqual([
      { path: "~/.npmrc", content: "registry=https://npm.internal/\nalways-auth=true\n" },
      { path: "~/.empty", content: "" },
    ]);
  });

  it("rejects content without a path, duplicates, large files and long lists", () => {
    expect(() => normalizeSandboxFiles([{ path: "", content: "x" }])).toThrow("needs a path");
    expect(() => normalizeSandboxFiles([{ path: "~/a", content: "" }, { path: "~/a", content: "" }])).toThrow("listed twice");
    expect(() => normalizeSandboxFiles([{ path: "~/a", content: "x".repeat(MAX_SANDBOX_FILE_BYTES + 1) }])).toThrow("larger than");
    const many = Array.from({ length: MAX_SANDBOX_FILES + 1 }, (_, i) => ({ path: `~/f${i}`, content: "" }));
    expect(() => normalizeSandboxFiles(many)).toThrow("at most");
  });
});

describe("writeSandboxFiles", () => {
  function fake(fail?: (cmd: string) => boolean) {
    const execs: { cmd: string; stdin?: string }[] = [];
    const sandbox: Sandbox = {
      id: "sb",
      async exec(cmd, o) {
        execs.push({ cmd, stdin: o?.stdin });
        return fail?.(cmd) ? { exitCode: 1, stdout: "", stderr: "mkdir: cannot create directory '/etc/x': Permission denied" } : { exitCode: 0, stdout: "", stderr: "" };
      },
      readFile: async () => "",
      writeFile: async () => {},
      destroy: async () => {},
    };
    return { sandbox, execs };
  }
  const TOKEN = "//npm.internal/:_authToken=s3cr3t-registry-token\n";

  it("sends the content on stdin and the path as an argument, never as part of the script", async () => {
    const { sandbox, execs } = fake();
    await writeSandboxFiles(sandbox, [
      { path: "~/.npmrc", content: TOKEN },
      { path: "/etc/pip.conf", content: "[global]\n" },
    ]);
    expect(execs.map((e) => e.stdin)).toEqual([TOKEN, "[global]\n"]);
    for (const [i, path] of ["~/.npmrc", "/etc/pip.conf"].entries()) {
      const { cmd } = execs[i]!;
      // sh -c '<script>' gustwork-file '<path>': the script is the same for every file and reads the path as $1.
      const m = /^sh -c '([^']+)' gustwork-file '([^']+)'$/.exec(cmd);
      expect(m?.[2]).toBe(path);
      expect(m?.[1]).not.toContain(path);
      expect(m?.[1]).toContain("$1");
      expect(cmd).not.toContain("s3cr3t");
    }
    expect(execs[0]!.cmd.replace("'~/.npmrc'", "")).toBe(execs[1]!.cmd.replace("'/etc/pip.conf'", ""));
  });

  it("fails naming the path, not the content, and stops there", async () => {
    const { sandbox, execs } = fake((cmd) => cmd.includes("/etc/x/pip.conf"));
    const files = [
      { path: "/etc/x/pip.conf", content: TOKEN },
      { path: "~/.npmrc", content: "" },
    ];
    const error = await writeSandboxFiles(sandbox, files).catch((e: Error) => e);
    expect((error as Error).message).toContain("Could not write the config file /etc/x/pip.conf into the sandbox");
    expect((error as Error).message).toContain("Permission denied");
    expect((error as Error).message).not.toContain("s3cr3t");
    expect(execs).toHaveLength(1);
  });

  it("refuses a path that was never validated, before anything runs", async () => {
    const { sandbox, execs } = fake();
    await expect(writeSandboxFiles(sandbox, [{ path: "~/x'; rm -rf /; '", content: "" }])).rejects.toThrow("letters, numbers");
    expect(execs).toEqual([]);
  });

  it("writes under $HOME for ~/ and at the path otherwise, for the user alone, and removes them again", async () => {
    const home = mkdtempSync(join(tmpdir(), "gustwork-files-"));
    const other = mkdtempSync(join(tmpdir(), "gustwork-files-abs-"));
    // The real script, run by a local sh with HOME pointed at a temp dir.
    const sandbox: Sandbox = {
      id: "local",
      async exec(cmd, o) {
        try {
          return { exitCode: 0, stdout: execFileSync("sh", ["-c", cmd], { input: o?.stdin ?? "", env: { PATH: process.env.PATH, HOME: home }, encoding: "utf8", stdio: ["pipe", "pipe", "pipe"] }), stderr: "" };
        } catch (e) {
          const err = e as { status?: number; stderr?: string };
          return { exitCode: err.status ?? 1, stdout: "", stderr: err.stderr ?? "" };
        }
      },
      readFile: async () => "",
      writeFile: async () => {},
      destroy: async () => {},
    };
    const files = [
      { path: "~/.config/pip/pip.conf", content: "[global]\nindex-url = https://mirror.internal/simple\n" },
      { path: `${other}/settings.xml`, content: "" },
    ];
    await writeSandboxFiles(sandbox, files);
    expect(readFileSync(join(home, ".config/pip/pip.conf"), "utf8")).toBe(files[0]!.content);
    expect(statSync(join(home, ".config/pip/pip.conf")).mode & 0o777).toBe(0o600);
    expect(statSync(join(home, ".config/pip")).mode & 0o777).toBe(0o700);
    expect(readFileSync(join(other, "settings.xml"), "utf8")).toBe("");
    // Writing again replaces the file.
    await writeSandboxFiles(sandbox, [{ path: "~/.config/pip/pip.conf", content: "new\n" }]);
    expect(readFileSync(join(home, ".config/pip/pip.conf"), "utf8")).toBe("new\n");

    await removeSandboxFiles(sandbox, files);
    expect(() => statSync(join(home, ".config/pip/pip.conf"))).toThrow();
    expect(() => statSync(join(other, "settings.xml"))).toThrow();
    // Removing what is not there is fine.
    await removeSandboxFiles(sandbox, files);
  });
});
