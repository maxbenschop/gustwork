import type { Sandbox } from "./ports";
import { sh } from "./snapshot";

/**
 * Config files an environment writes into every sandbox before the agent
 * starts: `~/.npmrc`, `~/.config/pip/pip.conf`, `~/.m2/settings.xml`,
 * `~/.config/go/env`... They point package managers at internal mirrors
 * (Artifactory, Nexus) on installs without internet access (docs/air-gapped.md).
 */
export interface SandboxFile {
  /** `~/…` (the sandbox user's home) or an absolute path the sandbox user can write. */
  path: string;
  content: string;
}

export const MAX_SANDBOX_FILES = 20;
export const MAX_SANDBOX_FILE_BYTES = 64 * 1024;

/** Returns what is wrong with `path`, or undefined when it is usable. */
export function sandboxFilePathError(path: string): string | undefined {
  if (!path) return "a config file needs a path";
  if (path.length > 255) return `"${path.slice(0, 40)}…": path is too long`;
  if (!path.startsWith("~/") && !path.startsWith("/")) return `"${path}": start the path with ~/ or /`;
  // Shell metacharacters never reach a shell unquoted, but nothing a config file is called needs them either.
  if (!/^~?[A-Za-z0-9_@%+=:,./-]+$/.test(path)) return `"${path}": use letters, numbers and . _ - / only`;
  const parts = path.replace(/^~/, "").split("/").slice(1);
  if (parts.some((p) => p === "" || p === "." || p === "..")) return `"${path}": name one file, without "..", "." or empty parts`;
  return undefined;
}

/** Validates a list of files for storage: trimmed paths, no duplicates, within the size limits. Throws on the first problem. */
export function normalizeSandboxFiles(files: SandboxFile[]): SandboxFile[] {
  const out: SandboxFile[] = [];
  const seen = new Set<string>();
  for (const f of files) {
    const path = f.path.trim();
    // Rows left empty in a form are not files.
    if (!path && !f.content.trim()) continue;
    const error = sandboxFilePathError(path);
    if (error) throw new Error(error);
    if (seen.has(path)) throw new Error(`"${path}" is listed twice`);
    seen.add(path);
    if (Buffer.byteLength(f.content) > MAX_SANDBOX_FILE_BYTES) throw new Error(`"${path}" is larger than ${MAX_SANDBOX_FILE_BYTES / 1024} KB`);
    // Browsers submit CRLF; config files in a Linux sandbox want LF and a final newline.
    const content = f.content.replace(/\r\n/g, "\n");
    out.push({ path, content: content.endsWith("\n") || !content ? content : `${content}\n` });
  }
  if (out.length > MAX_SANDBOX_FILES) throw new Error(`an environment can have at most ${MAX_SANDBOX_FILES} config files`);
  return out;
}

/**
 * Run as `sh -c SCRIPT gustwork-file <path>` with the content on stdin. The path only ever arrives
 * as `$1`, so nothing in it is read as shell. `~/` is the home of whoever the sandbox runs commands
 * as; the file and any directory made for it are readable by that user alone.
 */
const WRITE_SCRIPT = 'set -e; umask 077; f=$1; case "$f" in "~/"*) f="${HOME:?HOME is not set}/${f#??}";; esac; mkdir -p "$(dirname "$f")"; cat > "$f"';
const REMOVE_SCRIPT = 'f=$1; case "$f" in "~/"*) f="${HOME:?HOME is not set}/${f#??}";; esac; rm -f "$f"';

const run = (script: string, path: string) => `sh -c ${sh(script)} gustwork-file ${sh(path)}`;

/**
 * Writes an environment's config files into a sandbox, through the Sandbox port so it works the
 * same on every provider and for sandboxes from a warm pool or a snapshot. Throws on the first
 * file that can't be written, naming its path (never its content).
 */
export async function writeSandboxFiles(sandbox: Sandbox, files: readonly SandboxFile[]): Promise<void> {
  for (const file of files) {
    const problem = sandboxFilePathError(file.path);
    if (problem) throw new Error(`Could not write the config file: ${problem}`);
    const r = await sandbox.exec(run(WRITE_SCRIPT, file.path), { stdin: file.content, timeoutMs: 30_000 });
    if (r.exitCode !== 0) throw new Error(`Could not write the config file ${file.path} into the sandbox (${r.exitCode}): ${(r.stderr || r.stdout).trim().slice(-300)}`);
  }
}

/** Removes the files again, before a snapshot is taken: their contents may hold a token, and each run writes its own. */
export async function removeSandboxFiles(sandbox: Sandbox, files: readonly SandboxFile[]): Promise<void> {
  for (const file of files) {
    const r = await sandbox.exec(run(REMOVE_SCRIPT, file.path), { timeoutMs: 30_000 });
    if (r.exitCode !== 0) throw new Error(`Could not remove the config file ${file.path} from the sandbox (${r.exitCode}): ${(r.stderr || r.stdout).trim().slice(-300)}`);
  }
}
