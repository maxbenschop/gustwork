import { z } from "zod";
import { codeHostLinks, codeHostTerms, type CodeHostKind } from "./code-host";
import { SERVER_NAME } from "./tools";

/**
 * Gustwork's code search (#71): an index of the default branch of every
 * repository the GitHub App can read, served to agents as an MCP server named
 * `code_search` through the tool gateway. Blueprints opt in with
 * `tools: [code_search]`, and the per-step tool rules apply to it like to any
 * other server. An admin can point `code_search` at a registered Sourcegraph
 * MCP server instead (Admin → Code search); the tool names stay the same.
 */

/** The tool server name blueprints use. Reserved: no registered MCP server may take it. */
export const CODE_SEARCH_SERVER = "code_search";
export const CODE_TOOLS = ["code_search", "read_file", "find_symbol"] as const;
export type CodeTool = (typeof CODE_TOOLS)[number];

/**
 * pg-boss queue for the indexer. `{ repo }` re-indexes one repository if its default
 * branch moved (or always, with `force`); `{ discover: true }` re-reads which
 * repositories the GitHub App can reach, drops the rest and queues the new ones.
 */
export const CODE_INDEX_QUEUE = "gustwork-code-index";
export type CodeIndexJob = { repo: string; force?: boolean } | { discover: true };
/** With `singletonKey` (the repo, or "discover"): at most one queued and one running per key. */
export const CODE_INDEX_QUEUE_OPTIONS = { policy: "stately" } as const;
export const codeIndexJobKey = (job: CodeIndexJob) => ("discover" in job ? "discover" : `repo:${job.repo.toLowerCase()}`);
/** How often every repository is checked for new commits, in case a push webhook was missed. */
export const CODE_INDEX_SWEEP_MINUTES = 10;

/** Which backend serves `code_search`. Stored on the organization. */
export const codeSearchConfigSchema = z.discriminatedUnion("backend", [
  z.object({ backend: z.literal("builtin") }),
  z.object({
    backend: z.literal("mcp"),
    /** A server registered on Admin → Tools. */
    server: z.string().regex(SERVER_NAME),
    /** Our tool name → the tool on that server. Tools left out are not offered. */
    tools: z.object({ code_search: z.string().min(1), read_file: z.string().min(1).optional(), find_symbol: z.string().min(1).optional() }),
  }),
]);
export type CodeSearchConfig = z.infer<typeof codeSearchConfigSchema>;
export const DEFAULT_CODE_SEARCH: CodeSearchConfig = { backend: "builtin" };

export function codeSearchConfig(raw: unknown): CodeSearchConfig {
  const parsed = codeSearchConfigSchema.safeParse(raw);
  return parsed.success ? parsed.data : DEFAULT_CODE_SEARCH;
}

/* ---------- What gets indexed ---------- */

/** Bigger files are skipped: they are almost always generated or data. */
export const MAX_CODE_FILE_BYTES = 512 * 1024;
/** Per repository. Past either limit the rest of the repository is left out, and its status says so. */
export const MAX_REPO_FILES = 40_000;
export const MAX_REPO_BYTES = 256 * 1024 * 1024;

const SKIP_DIRS = new Set([
  ".git",
  "node_modules",
  "vendor",
  "third_party",
  "dist",
  "build",
  "out",
  "target",
  ".next",
  ".turbo",
  ".cache",
  "coverage",
  "__pycache__",
  ".venv",
  "venv",
  "bower_components",
  "Pods",
]);
const SKIP_FILES = /(^|\/)(package-lock\.json|pnpm-lock\.yaml|yarn\.lock|Cargo\.lock|go\.sum|poetry\.lock|composer\.lock|Gemfile\.lock|bun\.lockb)$|\.min\.(js|css)$|\.map$/i;
const BINARY_EXT =
  /\.(png|jpe?g|gif|bmp|ico|webp|avif|tiff?|psd|pdf|zip|gz|tgz|bz2|xz|7z|rar|jar|war|class|so|dylib|dll|exe|bin|o|a|lib|wasm|woff2?|ttf|otf|eot|mp[34]|mov|avi|webm|wav|flac|ogg|sqlite|db|pyc|pyo|pkl|npy|npz|parquet|onnx|pt|ckpt|keystore|p12|pfx)$/i;

/** Whether a path is worth indexing, before reading it. */
export function indexablePath(path: string): boolean {
  if (!path || SKIP_FILES.test(path) || BINARY_EXT.test(path)) return false;
  return !path.split("/").slice(0, -1).some((d) => SKIP_DIRS.has(d));
}

/** Git's own test: a NUL byte in the first 8000 bytes. */
export function looksBinary(bytes: Uint8Array): boolean {
  const n = Math.min(bytes.length, 8000);
  for (let i = 0; i < n; i++) if (bytes[i] === 0) return true;
  return false;
}

const LANGS: [RegExp, string][] = [
  [/\.(ts|tsx|mts|cts)$/i, "typescript"],
  [/\.(js|jsx|mjs|cjs)$/i, "javascript"],
  [/\.py$/i, "python"],
  [/\.go$/i, "go"],
  [/\.rs$/i, "rust"],
  [/\.java$/i, "java"],
  [/\.(kt|kts)$/i, "kotlin"],
  [/\.scala$/i, "scala"],
  [/\.cs$/i, "csharp"],
  [/\.rb$/i, "ruby"],
  [/\.php$/i, "php"],
  [/\.swift$/i, "swift"],
  [/\.(c|h)$/i, "c"],
  [/\.(cc|cpp|cxx|hpp|hh|hxx)$/i, "cpp"],
  [/\.(sh|bash|zsh)$/i, "shell"],
  [/\.sql$/i, "sql"],
  [/\.proto$/i, "protobuf"],
  [/\.(graphql|gql)$/i, "graphql"],
  [/\.(md|mdx|markdown)$/i, "markdown"],
  [/\.(ya?ml)$/i, "yaml"],
  [/\.json$/i, "json"],
  [/\.toml$/i, "toml"],
  [/\.(html?|vue|svelte)$/i, "html"],
  [/\.(css|scss|sass|less)$/i, "css"],
  [/(^|\/)Dockerfile$/i, "dockerfile"],
  [/\.tf$/i, "terraform"],
];

/** A short language name from the file name, for the `lang` filter. */
export function languageOf(path: string): string | null {
  for (const [re, lang] of LANGS) if (re.test(path)) return lang;
  return null;
}

/** Accepts common spellings ("ts", "TypeScript", "golang", "py"). */
export function normalizeLanguage(lang: string): string {
  const l = lang.trim().toLowerCase();
  const alias: Record<string, string> = { ts: "typescript", tsx: "typescript", js: "javascript", jsx: "javascript", py: "python", golang: "go", rs: "rust", rb: "ruby", kt: "kotlin", "c#": "csharp", cs: "csharp", "c++": "cpp", sh: "shell", bash: "shell", yml: "yaml", md: "markdown" };
  return alias[l] ?? l;
}

/* ---------- Symbols ---------- */

export const SYMBOL_KINDS = ["function", "method", "class", "interface", "type", "enum", "variable", "module"] as const;
export type SymbolKind = (typeof SYMBOL_KINDS)[number];
export interface CodeSymbol {
  name: string;
  kind: SymbolKind;
  /** 1-based. */
  line: number;
}

type Rule = { re: RegExp; kind: SymbolKind | ((m: RegExpExecArray) => SymbolKind); name: number };
const JS_KIND: Record<string, SymbolKind> = { function: "function", "function*": "function", class: "class", interface: "interface", type: "type", enum: "enum", const: "variable", let: "variable", var: "variable", namespace: "module" };
const RULES: Record<string, Rule[]> = {
  typescript: [
    { re: /^\s*(?:export\s+)?(?:default\s+)?(?:declare\s+)?(?:abstract\s+)?(?:async\s+)?(function\*?|class|interface|type|enum|namespace)\s+([A-Za-z_$][\w$]*)/, kind: (m) => JS_KIND[m[1]!]!, name: 2 },
    // Top-level bindings only: indented ones are locals.
    { re: /^(?:export\s+)?(?:declare\s+)?(const|let|var)\s+([A-Za-z_$][\w$]*)/, kind: (m) => JS_KIND[m[1]!]!, name: 2 },
  ],
  python: [
    { re: /^(\s*)(?:async\s+)?def\s+([A-Za-z_]\w*)/, kind: (m) => (m[1] ? "method" : "function"), name: 2 },
    { re: /^\s*class\s+([A-Za-z_]\w*)/, kind: "class", name: 1 },
  ],
  go: [
    { re: /^func\s+\([^)]*\)\s*([A-Za-z_]\w*)/, kind: "method", name: 1 },
    { re: /^func\s+([A-Za-z_]\w*)/, kind: "function", name: 1 },
    { re: /^type\s+([A-Za-z_]\w*)\s+interface\b/, kind: "interface", name: 1 },
    { re: /^type\s+([A-Za-z_]\w*)\s+struct\b/, kind: "class", name: 1 },
    { re: /^type\s+([A-Za-z_]\w*)\b/, kind: "type", name: 1 },
  ],
  rust: [
    { re: /^\s*(?:pub(?:\([^)]*\))?\s+)?(?:async\s+)?(?:unsafe\s+)?(?:const\s+)?fn\s+([A-Za-z_]\w*)/, kind: "function", name: 1 },
    { re: /^\s*(?:pub(?:\([^)]*\))?\s+)?(struct|enum|trait|type|mod)\s+([A-Za-z_]\w*)/, kind: (m) => ({ struct: "class", enum: "enum", trait: "interface", type: "type", mod: "module" })[m[1]!] as SymbolKind, name: 2 },
  ],
  jvm: [
    { re: /^\s*(?:(?:public|private|protected|internal|abstract|final|sealed|static|open|data|partial|export)\s+)*(class|interface|enum|record|object|trait|struct)\s+([A-Za-z_]\w*)/, kind: (m) => (m[1] === "interface" || m[1] === "trait" ? "interface" : m[1] === "enum" ? "enum" : "class"), name: 2 },
    { re: /^\s*(?:(?:public|private|protected|internal|override|suspend|inline|static)\s+)*fun\s+(?:<[^>]*>\s*)?(?:[\w.]+\.)?([A-Za-z_]\w*)/, kind: "function", name: 1 },
  ],
  ruby: [
    { re: /^\s*def\s+(?:self\.)?([A-Za-z_][\w?!=]*)/, kind: "method", name: 1 },
    { re: /^\s*(class|module)\s+([A-Z][\w:]*)/, kind: (m) => (m[1] === "module" ? "module" : "class"), name: 2 },
  ],
  php: [
    { re: /^\s*(?:(?:public|private|protected|static|abstract|final)\s+)*function\s+([A-Za-z_]\w*)/, kind: "function", name: 1 },
    { re: /^\s*(?:abstract\s+|final\s+)?(class|interface|trait|enum)\s+([A-Za-z_]\w*)/, kind: (m) => (m[1] === "interface" || m[1] === "trait" ? "interface" : m[1] === "enum" ? "enum" : "class"), name: 2 },
  ],
  swift: [{ re: /^\s*(?:(?:public|private|internal|open|final|fileprivate)\s+)*(class|struct|protocol|enum|func)\s+([A-Za-z_]\w*)/, kind: (m) => ({ class: "class", struct: "class", protocol: "interface", enum: "enum", func: "function" })[m[1]!] as SymbolKind, name: 2 }],
  c: [{ re: /^(?:typedef\s+)?(struct|enum|class|union)\s+([A-Za-z_]\w*)\s*[{:]/, kind: (m) => (m[1] === "enum" ? "enum" : "class"), name: 2 }],
  protobuf: [{ re: /^\s*(message|service|enum)\s+([A-Za-z_]\w*)/, kind: (m) => (m[1] === "enum" ? "enum" : m[1] === "service" ? "interface" : "type"), name: 2 }],
  graphql: [{ re: /^\s*(?:extend\s+)?(type|interface|enum|input|union|scalar)\s+([A-Za-z_]\w*)/, kind: (m) => (m[1] === "interface" ? "interface" : m[1] === "enum" ? "enum" : "type"), name: 2 }],
};
const RULES_FOR: Record<string, string> = { typescript: "typescript", javascript: "typescript", python: "python", go: "go", rust: "rust", java: "jvm", kotlin: "jvm", scala: "jvm", csharp: "jvm", ruby: "ruby", php: "php", swift: "swift", c: "c", cpp: "c", protobuf: "protobuf", graphql: "graphql" };
/** Per file: past this, the file is likely generated. */
const MAX_SYMBOLS_PER_FILE = 500;

/**
 * Definitions in one file, found line by line. Not a parser: it finds the
 * usual top-level declarations of common languages, which is what
 * `find_symbol` needs to point an agent at the right file.
 */
export function extractSymbols(path: string, text: string): CodeSymbol[] {
  const lang = languageOf(path);
  const rules = lang ? RULES[RULES_FOR[lang] ?? ""] : undefined;
  if (!rules) return [];
  const out: CodeSymbol[] = [];
  const lines = text.split("\n");
  for (let i = 0; i < lines.length && out.length < MAX_SYMBOLS_PER_FILE; i++) {
    const line = lines[i]!;
    if (line.length > 500) continue;
    for (const r of rules) {
      const m = r.re.exec(line);
      if (!m?.[r.name]) continue;
      out.push({ name: m[r.name]!, kind: typeof r.kind === "function" ? r.kind(m) : r.kind, line: i + 1 });
      break;
    }
  }
  return out;
}

/* ---------- Results ---------- */

export interface CodeHit {
  repo: string;
  /** The code host the repository is on, when the index holds more than one (gustwork#212). */
  host?: CodeHostKind;
  path: string;
  /** The indexed commit, so links keep pointing at what was searched. */
  commit: string;
  /** Matching lines (1-based) with their text, at most a few per file. */
  lines: { line: number; text: string }[];
}

export interface CodeSearchResult {
  hits: CodeHit[];
  /** More files matched than were returned. */
  truncated: boolean;
}

export interface CodeFile {
  repo: string;
  /** The code host the repository is on, when the index holds more than one (gustwork#212). */
  host?: CodeHostKind;
  path: string;
  commit: string;
  branch: string;
  content: string;
}

export interface SymbolHit extends CodeSymbol {
  repo: string;
  /** The code host the repository is on, when the index holds more than one (gustwork#212). */
  host?: CodeHostKind;
  path: string;
  commit: string;
}

export interface CodeSearchQuery {
  query: string;
  /** Treat `query` as a POSIX regular expression (Postgres flavour). */
  regex?: boolean;
  caseSensitive?: boolean;
  /** "owner/name", or just "name". */
  repo?: string;
  /** Part of the path, e.g. "src/payouts/" or ".proto". */
  path?: string;
  lang?: string;
  limit?: number;
}

/** Search over the index. Only ever sees repositories the indexer was allowed to read. */
export interface CodeSearchIndex {
  search(q: CodeSearchQuery): Promise<CodeSearchResult>;
  readFile(input: { repo: string; path: string }): Promise<CodeFile | undefined>;
  findSymbol(input: { name: string; kind?: SymbolKind; repo?: string; limit?: number }): Promise<SymbolHit[]>;
  /** Indexed repositories, for "repo not found" answers. */
  repos(): Promise<string[]>;
}

/** Where links to code go: the host's web address (GitHub's link shape), or the address with which host it is. */
export type CodeWeb = string | { kind: CodeHostKind; web: string };
/**
 * Where links go when the index holds several code hosts (gustwork#212): each result's host (its
 * `host`, absent for the default) names where it lives.
 */
export type CodeWebs = CodeWeb | ((host: CodeHostKind | undefined) => CodeWeb);

/** A link to a file (and line) on the forge, at the commit that was indexed. */
export function blobUrl(web: CodeWebs, repo: string, commit: string, path: string, line?: { start: number; end?: number }, on?: CodeHostKind): string {
  const w = typeof web === "function" ? web(on) : web;
  const host = typeof w === "string" ? { kind: "github" as const, web: w } : w;
  return codeHostLinks(host.kind, host.web).file(repo, commit, path, line?.start, line?.end);
}

/** " (GitLab)" after a link's label when the index holds more than one host. */
const hostSuffix = (r: { host?: CodeHostKind }) => (r.host ? ` (${codeHostTerms(r.host).name})` : "");
/** A result's repository, with its host's name when the index holds more than one: "acme/api (GitLab)". */
const repoName = (r: { repo: string; host?: CodeHostKind }) => (r.host ? `${r.repo} (${codeHostTerms(r.host).name})` : r.repo);

/* ---------- The tools, as MCP sees them ---------- */

export interface McpToolDefinition {
  name: string;
  description: string;
  inputSchema: Record<string, unknown>;
  annotations?: { readOnlyHint?: boolean; destructiveHint?: boolean; idempotentHint?: boolean; openWorldHint?: boolean };
}

const READ_ONLY = { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false };

export const CODE_TOOL_DEFINITIONS: McpToolDefinition[] = [
  {
    name: "code_search",
    description:
      "Search the code of every repository Gustwork has indexed (the default branch of each repository the organization lets Gustwork read), not just the one you have cloned. Returns matching files with line numbers, the matching lines and a link for each. Use it to find how something is used elsewhere, which service is on the other end of an API, or where a shared library is defined.",
    inputSchema: {
      type: "object",
      properties: {
        query: { type: "string", description: "Text to find. Plain text matches literally, ignoring case." },
        regex: { type: "boolean", description: "Treat query as a regular expression (POSIX, like grep -E)." },
        case_sensitive: { type: "boolean" },
        repo: { type: "string", description: "Only this repository: owner/name, or just name." },
        path: { type: "string", description: "Only paths containing this text, e.g. src/payouts/ or .proto" },
        lang: { type: "string", description: "Only this language, e.g. typescript, go, python." },
        limit: { type: "integer", minimum: 1, maximum: 50, description: "Files to return (default 20)." },
      },
      required: ["query"],
      additionalProperties: false,
    },
    annotations: READ_ONLY,
  },
  {
    name: "read_file",
    description: "Read a file from any indexed repository (default branch, as last indexed), with line numbers. No clone needed. Read long files a range at a time.",
    inputSchema: {
      type: "object",
      properties: {
        repo: { type: "string", description: "owner/name" },
        path: { type: "string", description: "Path from the repository root." },
        ref: { type: "string", description: "Branch or commit. Only the indexed default branch is available." },
        startLine: { type: "integer", minimum: 1 },
        endLine: { type: "integer", minimum: 1 },
      },
      required: ["repo", "path"],
      additionalProperties: false,
    },
    annotations: READ_ONLY,
  },
  {
    name: "find_symbol",
    description: "Find where a function, class, type, interface or other top-level symbol is defined, across all indexed repositories.",
    inputSchema: {
      type: "object",
      properties: {
        name: { type: "string", description: "The symbol's name. Exact match, ignoring case; falls back to names starting with it." },
        kind: { type: "string", enum: [...SYMBOL_KINDS] },
        repo: { type: "string", description: "Only this repository: owner/name, or just name." },
      },
      required: ["name"],
      additionalProperties: false,
    },
    annotations: READ_ONLY,
  },
];

/** What a tool call returns to the agent, and how it reads in the activity trail. */
export interface CodeToolResult {
  text: string;
  isError?: boolean;
  /** "Searched code: `PayoutIntent` in 4 repos" */
  summary: string;
  links: { label: string; url: string }[];
}

const MAX_READ_LINES = 1000;
const MAX_READ_CHARS = 100_000;
const MAX_LINE_CHARS = 300;
const plural = (n: number, one: string, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;
const str = (v: unknown) => (typeof v === "string" && v.trim() ? v.trim() : undefined);
const int = (v: unknown) => (typeof v === "number" && Number.isInteger(v) && v > 0 ? v : typeof v === "string" && /^\d+$/.test(v) ? Number(v) : undefined);
const clip = (s: string) => (s.length > MAX_LINE_CHARS ? `${s.slice(0, MAX_LINE_CHARS)}…` : s);

function failure(text: string, summary: string): CodeToolResult {
  return { text, isError: true, summary, links: [] };
}

/** Runs one of the three tools against the index. `web` is the forge's web address, for links. */
export async function callCodeTool(index: CodeSearchIndex, web: CodeWebs, name: string, args: Record<string, unknown>): Promise<CodeToolResult> {
  if (name === "code_search") {
    const query = typeof args.query === "string" ? args.query : "";
    if (!query.trim()) return failure("query is required.", "Searched code: empty query");
    if (query.length > 500) return failure("query is too long (500 characters at most).", "Searched code: query too long");
    const limit = Math.min(50, int(args.limit) ?? 20);
    let result: CodeSearchResult;
    try {
      result = await index.search({
        query,
        regex: args.regex === true,
        caseSensitive: args.case_sensitive === true,
        repo: str(args.repo),
        path: str(args.path),
        lang: str(args.lang) && normalizeLanguage(str(args.lang)!),
        limit,
      });
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      return failure(`Search failed: ${message}`, `Searched code: \`${query}\` (failed)`);
    }
    const repos = new Set(result.hits.map((h) => h.repo));
    const summary = `Searched code: \`${query}\`${result.hits.length ? ` in ${plural(repos.size, "repo")}` : ", no matches"}`;
    if (!result.hits.length) {
      const indexed = await index.repos();
      const scope = indexed.length ? `${plural(indexed.length, "indexed repository", "indexed repositories")}` : "the index (no repositories are indexed yet)";
      return { text: `No matches for ${JSON.stringify(query)} in ${scope}.`, summary, links: [] };
    }
    const blocks = result.hits.map((h) => {
      const first = h.lines[0]?.line;
      const url = blobUrl(web, h.repo, h.commit, h.path, first ? { start: first } : undefined, h.host);
      const lines = h.lines.map((l) => `  ${l.line}: ${clip(l.text)}`).join("\n");
      return `${repoName(h)} ${h.path}\n${url}\n${lines}`;
    });
    const more = result.truncated ? `\n\nMore files matched. Narrow the search with repo, path or lang.` : "";
    return {
      text: `${plural(result.hits.length, "file")} in ${plural(repos.size, "repository", "repositories")}:\n\n${blocks.join("\n\n")}${more}`,
      summary,
      links: result.hits.map((h) => ({ label: `${h.repo}/${h.path}${h.lines[0] ? `:${h.lines[0].line}` : ""}${hostSuffix(h)}`, url: blobUrl(web, h.repo, h.commit, h.path, h.lines[0] ? { start: h.lines[0].line } : undefined, h.host) })),
    };
  }

  if (name === "read_file") {
    const repo = str(args.repo);
    const path = str(args.path)?.replace(/^\/+/, "");
    if (!repo || !path) return failure("repo and path are required.", "Read a file: missing repo or path");
    const file = await index.readFile({ repo, path });
    if (!file) {
      const indexed = await index.repos();
      const known = indexed.some((r) => r.toLowerCase() === repo.toLowerCase());
      return failure(
        known ? `${path} is not in the index of ${repo}. Search for it with code_search.` : `${repo} is not indexed. Indexed repositories: ${indexed.slice(0, 50).join(", ") || "none yet"}.`,
        `Read ${repo}/${path} (not found)`,
      );
    }
    const ref = str(args.ref);
    const refNote = ref && ref !== file.branch && !file.commit.startsWith(ref) ? `Note: only ${file.branch} is indexed; this is ${file.branch} at ${file.commit.slice(0, 12)}, not ${ref}.\n` : "";
    const all = file.content.split("\n");
    const start = Math.min(Math.max(1, int(args.startLine) ?? 1), Math.max(1, all.length));
    let end = Math.min(all.length, Math.max(start, int(args.endLine) ?? start + MAX_READ_LINES - 1), start + MAX_READ_LINES - 1);
    const out: string[] = [];
    let chars = 0;
    for (let n = start; n <= end; n++) {
      const line = `${n}\t${all[n - 1]}`;
      if (chars + line.length > MAX_READ_CHARS) {
        end = n - 1;
        break;
      }
      out.push(line);
      chars += line.length + 1;
    }
    const url = blobUrl(web, file.repo, file.commit, file.path, { start, end: end < all.length || start > 1 ? end : undefined }, file.host);
    const rest = end < all.length ? `\n\n(${plural(all.length - end, "more line")}: read on with startLine ${end + 1}.)` : "";
    return {
      text: `${refNote}${repoName(file)} ${file.path} @ ${file.commit.slice(0, 12)} (lines ${start}-${end} of ${all.length})\n${url}\n\n${out.join("\n")}${rest}`,
      summary: `Read ${file.repo}/${file.path}`,
      links: [{ label: `${file.repo}/${file.path}${hostSuffix(file)}`, url }],
    };
  }

  if (name === "find_symbol") {
    const symbol = str(args.name);
    if (!symbol) return failure("name is required.", "Looked up a symbol: missing name");
    const kind = SYMBOL_KINDS.find((k) => k === args.kind);
    const hits = await index.findSymbol({ name: symbol, kind, repo: str(args.repo), limit: 30 });
    const repos = new Set(hits.map((h) => h.repo));
    const summary = `Found symbol: \`${symbol}\`${hits.length ? ` in ${plural(repos.size, "repo")}` : ", no definitions"}`;
    if (!hits.length) return { text: `No definitions of ${JSON.stringify(symbol)} found. Try code_search for it.`, summary, links: [] };
    const lines = hits.map((h) => `${h.kind} ${h.name}  ${repoName(h)} ${h.path}:${h.line}\n${blobUrl(web, h.repo, h.commit, h.path, { start: h.line }, h.host)}`);
    return {
      text: lines.join("\n\n"),
      summary,
      links: hits.map((h) => ({ label: `${h.repo}/${h.path}:${h.line}${hostSuffix(h)}`, url: blobUrl(web, h.repo, h.commit, h.path, { start: h.line }, h.host) })),
    };
  }

  return failure(`Unknown tool ${name}.`, `Unknown tool ${name}`);
}
