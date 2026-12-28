import { readdir, readFile, stat } from "node:fs/promises";
import { join } from "node:path";
import { existsSync } from "node:fs";
import { checkBlueprintFiles, isBlueprintFile, REPO_BLUEPRINTS_DIR, type BlueprintFile } from "@gustwork/core";

export interface Io {
  env: Record<string, string | undefined>;
  out: (s: string) => void;
  err: (s: string) => void;
}

const USAGE = `Usage: gustwork blueprint check [--server] [path ...]

Checks blueprint files and prints every problem as file:line:column: message.
Paths are files or directories; the default is ${REPO_BLUEPRINTS_DIR}.
--server  check server blueprints (the blueprints/ directory of a Gustwork
          install), which may also choose a sandbox image.
Exits 1 if any blueprint is invalid.
`;

/** `gustwork <args>`; returns the exit code. */
export async function main(args: string[], io: Io): Promise<number> {
  const [group, command, ...rest] = args;
  if (group !== "blueprint" || command !== "check") {
    (group === "help" || group === "--help" || group === "-h" ? io.out : io.err)(USAGE);
    return group === "help" || group === "--help" || group === "-h" ? 0 : 2;
  }
  const server = rest.includes("--server");
  const paths = rest.filter((a) => a !== "--server");
  return checkCommand(paths.length ? paths : [REPO_BLUEPRINTS_DIR], { origin: server ? "server" : "repo" }, io);
}

export async function checkCommand(paths: string[], opts: { origin: "server" | "repo" }, io: Io): Promise<number> {
  const files: BlueprintFile[] = [];
  for (const p of paths) {
    const info = await stat(p).catch(() => null);
    if (!info) {
      io.err(`${p}: no such file or directory\n`);
      return 1;
    }
    const names = info.isDirectory() ? (await readdir(p)).filter(isBlueprintFile).sort().map((n) => join(p, n)) : [p];
    for (const f of names) files.push({ path: f, source: await readFile(f, "utf8") });
  }
  if (files.length === 0) {
    io.out(`No blueprint files (*.yaml, *.yml) in ${paths.join(", ")}\n`);
    return 0;
  }
  // GitHub Actions turns these into annotations on the pull request's diff.
  const annotate = io.env.GITHUB_ACTIONS === "true";
  let bad = 0;
  for (const c of checkBlueprintFiles(files, opts)) {
    if (c.problems.length === 0) {
      io.out(`ok  ${c.path} (${c.name})\n`);
      continue;
    }
    bad++;
    for (const p of c.problems) {
      io.out(`${c.path}:${p.line}:${p.column}: ${p.message}\n`);
      if (annotate) io.out(`::error file=${c.path},line=${p.line},col=${p.column}::${p.message.replace(/%/g, "%25").replace(/\r/g, "%0D").replace(/\n/g, "%0A")}\n`);
    }
  }
  io.out(bad ? `\n${bad} of ${files.length} blueprints invalid\n` : `\nAll ${files.length} blueprints valid\n`);
  return bad ? 1 : 0;
}
