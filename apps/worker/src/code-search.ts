import {
  CODE_SEARCH_SERVER,
  reposLimited,
  usableRepos,
  type TeamAccess,
  CODE_TOOL_DEFINITIONS,
  MAX_REPO_BYTES,
  MAX_REPO_FILES,
  RepoUnreachable,
  callCodeTool,
  extractSymbols,
  indexablePath,
  languageOf,
  looksBinary,
  type CodeHit,
  type CodeHost,
  type CodeRepo,
  type CodeIndexJob,
  isBitbucket,
  type CodeSearchIndex,
  type CodeToolResult,
  type CodeHostKind,
  type CodeWebs,
  type InProcessMcpServer,
  type SymbolHit,
  type SymbolKind,
} from "@gustwork/core";
import { codeFiles, codeRepos, codeSymbols, loadRepoRules, type Db } from "@gustwork/db";
import { and, eq, isNotNull, isNull, notInArray, sql, type SQL } from "drizzle-orm";

/*
 * Code search (#71, docs/code-search.md). The index lives in Postgres: one row
 * per file with a trigram index for literal and regex search, and the
 * definitions extractSymbols finds for find_symbol. It holds the default
 * branch of every repository the GitHub App can read, and nothing else.
 */

/**
 * Re-reads which repositories the host lets Gustwork read. New ones are added,
 * ones it can no longer read are deleted with their index (unless an admin
 * excluded them, which is kept so they stay excluded), and every one that is
 * not excluded is queued: the indexer skips those whose branch has not moved.
 * Where the list says where each branch is, those are not queued at all.
 * Workspace repositories are queued first. `reachable` is what the host listed (null when it
 * can't list them), for ownership rules (ownership.ts) to look at without asking again.
 */
export async function discoverCodeRepos(
  db: Db,
  host: CodeHost,
  workspaceRepos: string[],
  enqueue: (job: CodeIndexJob) => Promise<void>,
  opts: { limit?: number | null; on?: IndexHost } = {},
): Promise<{ added: number; removed: number; reachable: CodeRepo[] | null }> {
  const reachable: CodeRepo[] = host.repos ? await host.repos() : workspaceRepos.map((repo) => ({ repo, defaultBranch: "main" }));
  const names = [...new Map(reachable.map((r) => [r.repo.toLowerCase(), r])).values()];
  const on = opts.on ?? DEFAULT_HOST;
  const mine = onIndexHost(on);
  const stored = on.isDefault ? null : on.kind;
  // The same path on two hosts is indexed once (gustwork#212): a host takes a row another host found
  // only for one of its own workspaces' repositories, and its index starts again from nothing.
  const claim = workspaceRepos.length ? sql`(${mine} or lower(${codeRepos.repo}) in (${sql.join(workspaceRepos.map((r) => sql`${r.toLowerCase()}`), sql`, `)}))` : mine;
  const moved = sql`${codeRepos.codeHost} is distinct from excluded.code_host`;
  const now = new Date();
  let added = 0;
  for (let i = 0; i < names.length; i += 500) {
    const batch = names.slice(i, i + 500);
    const inserted = await db
      .insert(codeRepos)
      .values(batch.map((r) => ({ repo: r.repo, codeHost: stored, defaultBranch: r.defaultBranch, seenAt: now, archivedAt: r.archived ? now : null })))
      // Archived: keeps the time it was first seen archived, for the "archived_code_index" retention. Unarchived: cleared.
      .onConflictDoUpdate({
        target: [codeRepos.organizationId, codeRepos.repo],
        set: {
          seenAt: now,
          defaultBranch: sql`excluded.default_branch`,
          archivedAt: sql`case when excluded.archived_at is null then null else coalesce(${codeRepos.archivedAt}, excluded.archived_at) end`,
          // Taken from another host: the commit it holds is that host's, so it is indexed again.
          commitSha: sql`case when ${moved} then null else ${codeRepos.commitSha} end`,
          codeHost: sql`excluded.code_host`,
        },
        setWhere: claim,
      })
      // xmax is 0 on rows this statement inserted, not on ones it updated.
      .returning({ inserted: sql<boolean>`(xmax = 0)` });
    added += inserted.filter((r) => r.inserted).length;
  }
  const keep = names.map((r) => r.repo);
  const removed = await db
    .delete(codeRepos)
    .where(and(eq(codeRepos.excluded, false), mine, keep.length ? notInArray(codeRepos.repo, keep) : undefined))
    .returning({ id: codeRepos.id });
  // Archived repositories don't change: they keep their index until retention deletes it, and aren't re-indexed.
  const rows = await db.select({ repo: codeRepos.repo, status: codeRepos.status, commitSha: codeRepos.commitSha }).from(codeRepos).where(and(eq(codeRepos.excluded, false), isNull(codeRepos.archivedAt), mine));
  const first = new Set(workspaceRepos.map((r) => r.toLowerCase()));
  const ordered = rows.map((r) => r.repo).sort((a, b) => Number(first.has(b.toLowerCase())) - Number(first.has(a.toLowerCase())));
  // Hosted: the plan's limit on repositories indexed for code search (docs/hosted.md section 4); workspace repositories first.
  const limit = opts.limit ?? null;
  const newest = new Map(names.map((r) => [r.repo.toLowerCase(), r.commit]));
  const upToDate = new Set(rows.filter((r) => r.status === "ready" && r.commitSha && r.commitSha === newest.get(r.repo.toLowerCase())).map((r) => r.repo));
  for (const repo of limit === null ? ordered : ordered.slice(0, limit)) if (!upToDate.has(repo)) await enqueue({ repo });
  return { added, removed: removed.length, reachable: host.repos ? reachable : null };
}

/**
 * Which code host a discovery pass is for (gustwork#212). The default host's rows store no host
 * (`code_repos.code_host` is null), so a single-host install's index is what it was.
 */
export interface IndexHost {
  kind: CodeHostKind;
  isDefault: boolean;
}
const DEFAULT_HOST: IndexHost = { kind: "github", isDefault: true };

/** Bitbucket Cloud and Data Center share one connection, so either names the other's rows. */
const family = (kind: CodeHostKind): CodeHostKind[] => (isBitbucket(kind) ? ["bitbucket", "bitbucket-dc"] : [kind]);

/** The index rows of one host: the ones that name it, and those that name none while it is the default. */
export function onIndexHost(on: IndexHost): SQL {
  const list = sql`${codeRepos.codeHost} in (${sql.join(family(on.kind).map((k) => sql`${k}`), sql`, `)})`;
  return on.isDefault ? sql`(${codeRepos.codeHost} is null or ${list})` : list;
}

/**
 * After every host's discovery: removes what hosts the install no longer reaches found, unless an
 * admin excluded it. Repositories on the default host store none and are never removed here.
 */
export async function forgetUnreachedHosts(db: Db, reached: readonly CodeHostKind[]): Promise<number> {
  const kinds = reached.flatMap(family);
  const gone = await db
    .delete(codeRepos)
    .where(and(eq(codeRepos.excluded, false), isNotNull(codeRepos.codeHost), kinds.length ? notInArray(codeRepos.codeHost, kinds) : undefined))
    .returning({ id: codeRepos.id });
  return gone.length;
}

const decoder = new TextDecoder("utf-8", { fatal: false });
/** Rows per insert; keeps statements well under Postgres' parameter limit and memory small. */
const BATCH_FILES = 200;
const BATCH_BYTES = 8 * 1024 * 1024;

/** Thrown inside the indexing transaction when the repository was excluded or removed meanwhile. */
class Gone extends Error {}

/**
 * Re-indexes one repository if its default branch moved (or always, with
 * `force`). Files and symbols are replaced in one transaction: searches see
 * the old index until the new one is complete, and a failure keeps the old one.
 * A repository the host can no longer read is deleted from the index at once.
 */
export async function indexCodeRepo(db: Db, host: CodeHost, repo: string, opts: { force?: boolean } = {}): Promise<"indexed" | "unchanged" | "removed" | "skipped" | "failed"> {
  const [row] = await db.select().from(codeRepos).where(eq(codeRepos.repo, repo));
  if (!row || row.excluded || row.archivedAt) return "skipped";
  let head: { defaultBranch: string; commit: string };
  try {
    head = await host.head(repo);
  } catch (err) {
    if (err instanceof RepoUnreachable) {
      await db.delete(codeRepos).where(and(eq(codeRepos.id, row.id), eq(codeRepos.excluded, false)));
      return "removed";
    }
    await db.update(codeRepos).set({ status: "failed", error: message(err) }).where(eq(codeRepos.id, row.id));
    return "failed";
  }
  if (!opts.force && row.status === "ready" && row.commitSha === head.commit) {
    await db.update(codeRepos).set({ defaultBranch: head.defaultBranch, seenAt: new Date() }).where(eq(codeRepos.id, row.id));
    return "unchanged";
  }
  await db.update(codeRepos).set({ status: "indexing", error: null }).where(eq(codeRepos.id, row.id));
  try {
    await db.transaction(async (tx) => {
      await tx.execute(sql`select pg_advisory_xact_lock(hashtext(${`gustwork-code:${row.id}`}))`);
      const [still] = await tx.select({ excluded: codeRepos.excluded }).from(codeRepos).where(eq(codeRepos.id, row.id)).for("update");
      if (!still || still.excluded) throw new Gone();
      await tx.delete(codeSymbols).where(eq(codeSymbols.repoId, row.id));
      await tx.delete(codeFiles).where(eq(codeFiles.repoId, row.id));
      const s = { files: 0, bytes: 0, symbols: 0, tooBig: 0, binary: 0, limited: false };
      let files: (typeof codeFiles.$inferInsert)[] = [];
      let symbols: (typeof codeSymbols.$inferInsert)[] = [];
      let pending = 0;
      const flush = async () => {
        if (files.length) await tx.insert(codeFiles).values(files);
        for (let i = 0; i < symbols.length; i += 1000) await tx.insert(codeSymbols).values(symbols.slice(i, i + 1000));
        files = [];
        symbols = [];
        pending = 0;
      };
      for await (const f of host.files(repo, head.commit)) {
        if (!indexablePath(f.path)) continue;
        if (f.skipped !== undefined) {
          s.tooBig++;
          continue;
        }
        if (looksBinary(f.bytes)) {
          s.binary++;
          continue;
        }
        if (s.files >= MAX_REPO_FILES || s.bytes + f.bytes.length > MAX_REPO_BYTES) {
          s.limited = true;
          break;
        }
        // Postgres text can't hold NUL; a file with one past the first 8000 bytes is binary after all.
        const content = decoder.decode(f.bytes);
        if (content.includes("\0")) {
          s.binary++;
          continue;
        }
        files.push({ repoId: row.id, path: f.path, lang: languageOf(f.path), size: f.bytes.length, content });
        for (const sym of extractSymbols(f.path, content)) symbols.push({ repoId: row.id, path: f.path, ...sym });
        s.files++;
        s.bytes += f.bytes.length;
        pending += f.bytes.length;
        if (files.length >= BATCH_FILES || pending >= BATCH_BYTES) {
          s.symbols += symbols.length;
          await flush();
        }
      }
      s.symbols += symbols.length;
      await flush();
      const notes = [
        s.limited && `Partly indexed: stopped at ${s.files.toLocaleString("en-US")} files / ${Math.round(s.bytes / 1048576)} MB (the limit is ${MAX_REPO_FILES.toLocaleString("en-US")} files or ${MAX_REPO_BYTES / 1048576} MB).`,
        s.tooBig && `Skipped ${s.tooBig} ${s.tooBig === 1 ? "file" : "files"} over 512 KB.`,
        s.binary && `Skipped ${s.binary} binary ${s.binary === 1 ? "file" : "files"}.`,
      ].filter((x): x is string => !!x);
      await tx
        .update(codeRepos)
        .set({
          status: "ready",
          error: null,
          defaultBranch: head.defaultBranch,
          commitSha: head.commit,
          indexedAt: new Date(),
          seenAt: new Date(),
          fileCount: s.files,
          bytes: s.bytes,
          symbolCount: s.symbols,
          notes: notes.join(" "),
        })
        .where(eq(codeRepos.id, row.id));
    });
    return "indexed";
  } catch (err) {
    if (err instanceof Gone) return "skipped";
    if (err instanceof RepoUnreachable) {
      await db.delete(codeRepos).where(and(eq(codeRepos.id, row.id), eq(codeRepos.excluded, false)));
      return "removed";
    }
    // The old index (if any) is still there; say why it is stale. A no-op when the row was deleted meanwhile.
    await db.update(codeRepos).set({ status: "failed", error: message(err) }).where(eq(codeRepos.id, row.id));
    return "failed";
  }
}

const message = (err: unknown) => (err instanceof Error ? err.message : String(err)).slice(0, 2000);

/* ---------- Search ---------- */

/** Longest a search may take before Postgres stops it. */
const SEARCH_TIMEOUT_MS = 15_000;
/** Matching lines shown per file. */
const LINES_PER_FILE = 5;

const likeEscape = (s: string) => s.replace(/[\\%_]/g, (c) => `\\${c}`);

/** "owner/name" exactly, or a bare "name" of any owner. Case doesn't matter. */
function repoFilter(repo: string | undefined): SQL | undefined {
  if (!repo) return undefined;
  const r = repo.trim().replace(/^https?:\/\/[^/]+\//, "").replace(/\.git$/, "").toLowerCase();
  return r.includes("/") ? sql`lower(${codeRepos.repo}) = ${r}` : sql`lower(${codeRepos.repo}) like ${`%/${likeEscape(r)}`}`;
}

/**
 * Like grep, a pattern applies to lines: newline-sensitive mode makes ^ and $
 * match at line ends and keeps . from crossing lines. Postgres takes embedded
 * options only as one group at the very start, so ours join the agent's.
 */
export function lineRegex(pattern: string): string {
  const m = /^\(\?([a-z]+)\)/.exec(pattern);
  return m ? `(?n${m[1]})${pattern.slice(m[0].length)}` : `(?n)${pattern}`;
}

/**
 * The indexed repositories a run may search (gustwork#186): those the run's teams may use, by
 * the same `canUse` rule as everything else a business unit owns. Null when nothing limits
 * repositories (no owner rules, no unit's Sharing lists them): search the whole index, as before.
 */
export async function codeSearchRepos(db: Db, teams: readonly TeamAccess[], subject: readonly string[]): Promise<string[] | null> {
  const rules = await loadRepoRules(db);
  if (!reposLimited(teams, rules)) return null;
  const rows = await db.select({ repo: codeRepos.repo }).from(codeRepos);
  return usableRepos(rows.map((r) => r.repo), teams, subject, rules);
}

/** Only the repositories in `repos` (null: every one). */
function scopeFilter(repos: readonly string[] | null | undefined): SQL | undefined {
  if (repos == null) return undefined;
  if (repos.length === 0) return sql`false`;
  return sql`lower(${codeRepos.repo}) in (${sql.join(
    repos.map((r) => sql`${r.toLowerCase()}`),
    sql`, `,
  )})`;
}

/**
 * Search over the whole index, or only `opts.repos` (`codeSearchRepos`): a business unit's run
 * finds nothing in repositories its teams may not use. Only repositories that are indexed (and so
 * readable by the GitHub App and not excluded) have rows to find.
 * Regular expressions run in Postgres, under a statement timeout: an agent's
 * pattern never runs in the worker's own process.
 */
export function pgCodeSearch(db: Db, opts: { repos?: readonly string[] | null; hosts?: { default: CodeHostKind } } = {}): CodeSearchIndex {
  const scope = () => scopeFilter(opts.repos);
  // With several hosts (gustwork#212) every result names its own; with one, none does.
  const hostOf = (stored: string | null | undefined): CodeHostKind | undefined => (opts.hosts ? ((stored as CodeHostKind | null) ?? opts.hosts.default) : undefined);
  const withHost = <T extends object>(r: T, stored: string | null | undefined): T & { host?: CodeHostKind } => {
    const host = hostOf(stored);
    return host ? { ...r, host } : r;
  };
  return {
    async search(q) {
      const limit = Math.max(1, Math.min(50, q.limit ?? 20));
      const pattern = q.regex ? lineRegex(q.query) : `%${likeEscape(q.query)}%`;
      const matches = (col: SQL) => (q.regex ? (q.caseSensitive ? sql`${col} ~ ${pattern}` : sql`${col} ~* ${pattern}`) : q.caseSensitive ? sql`${col} like ${pattern}` : sql`${col} ilike ${pattern}`);
      const filters = [
        repoFilter(q.repo),
        scope(),
        q.path ? sql`${codeFiles.path} ilike ${`%${likeEscape(q.path)}%`}` : undefined,
        q.lang ? sql`${codeFiles.lang} = ${q.lang}` : undefined,
      ].filter((f): f is SQL => !!f);
      const where = sql.join([matches(sql`${codeFiles.content}`), ...filters, sql`${codeRepos.excluded} = false`], sql` and `);
      // Files whose path matches first, then source over tests, then shorter paths.
      const pathHit = q.regex ? sql`(${codeFiles.path} ~* ${pattern})` : sql`(${codeFiles.path} ilike ${pattern})`;
      const rank = sql`(case when ${pathHit} then 0 else 1 end) * 4 + (case when ${codeFiles.path} ~* '(^|/)(tests?|__tests__|spec|testdata|fixtures?)/|[._-](test|spec)\\.' then 1 else 0 end) * 2`;
      const rows = await db.transaction(async (tx) => {
        await tx.execute(sql.raw(`set local statement_timeout = ${SEARCH_TIMEOUT_MS}`));
        const r = await tx.execute<{ repo: string; code_host: string | null; commit: string; path: string; n: number | null; line: string | null }>(sql`
          with matched as (
            select ${codeFiles.repoId} as repo_id, ${codeFiles.path} as path, ${codeFiles.content} as content, ${rank} as file_rank
            from ${codeFiles} join ${codeRepos} on ${codeRepos.id} = ${codeFiles.repoId}
            where ${where}
            order by file_rank, length(${codeFiles.path}), ${codeFiles.path}
            limit ${limit + 1}
          ),
          lines as (
            select m.repo_id, m.path, l.n, l.line, row_number() over (partition by m.repo_id, m.path order by l.n) as k
            from matched m, regexp_split_to_table(m.content, E'\\n') with ordinality as l(line, n)
            where ${matches(sql`l.line`)}
          )
          select r.repo, r.code_host, r.commit_sha as commit, m.path, l.n::int as n, l.line
          from matched m
          join ${codeRepos} r on r.id = m.repo_id
          left join lines l on l.repo_id = m.repo_id and l.path = m.path and l.k <= ${LINES_PER_FILE}
          order by m.file_rank, length(m.path), m.path, l.n`);
        return r.rows;
      });
      const byFile = new Map<string, CodeHit>();
      for (const r of rows) {
        const key = `${r.repo}\0${r.path}`;
        let hit = byFile.get(key);
        if (!hit) {
          // The extra file only tells us there are more.
          if (byFile.size === limit) continue;
          hit = withHost({ repo: r.repo, path: r.path, commit: r.commit, lines: [] as CodeHit["lines"] }, r.code_host);
          byFile.set(key, hit);
        }
        // A match that spans lines (a regex with \n) has no single line to show.
        if (r.n !== null && r.line !== null) hit.lines.push({ line: Number(r.n), text: r.line });
      }
      const files = new Set(rows.map((r) => `${r.repo}\0${r.path}`));
      return { hits: [...byFile.values()], truncated: files.size > limit };
    },

    async readFile({ repo, path }) {
      const [row] = await db
        .select({ repo: codeRepos.repo, codeHost: codeRepos.codeHost, commit: codeRepos.commitSha, branch: codeRepos.defaultBranch, path: codeFiles.path, content: codeFiles.content })
        .from(codeFiles)
        .innerJoin(codeRepos, eq(codeRepos.id, codeFiles.repoId))
        .where(and(repoFilter(repo), scope(), eq(codeFiles.path, path), eq(codeRepos.excluded, false)))
        .limit(1);
      if (!row?.commit) return undefined;
      const { codeHost, ...file } = row;
      return withHost({ ...file, commit: row.commit }, codeHost);
    },

    async findSymbol({ name, kind, repo, limit = 30 }) {
      const select = (match: SQL) =>
        db
          .select({ repo: codeRepos.repo, codeHost: codeRepos.codeHost, commit: codeRepos.commitSha, path: codeSymbols.path, name: codeSymbols.name, kind: codeSymbols.kind, line: codeSymbols.line })
          .from(codeSymbols)
          .innerJoin(codeRepos, eq(codeRepos.id, codeSymbols.repoId))
          .where(and(match, kind ? eq(codeSymbols.kind, kind) : undefined, repoFilter(repo), scope(), eq(codeRepos.excluded, false), isNotNull(codeRepos.commitSha)))
          // Exact-case matches first, then source over tests, then shorter paths.
          .orderBy(sql`(${codeSymbols.name} = ${name}) desc`, sql`(${codeSymbols.path} ~* '(^|/)(tests?|__tests__|spec)/|[._-](test|spec)\\.') asc`, sql`length(${codeSymbols.path})`, codeRepos.repo, codeSymbols.path, codeSymbols.line)
          .limit(limit);
      let rows = await select(sql`lower(${codeSymbols.name}) = ${name.toLowerCase()}`);
      if (!rows.length) rows = await select(sql`lower(${codeSymbols.name}) like ${`${likeEscape(name.toLowerCase())}%`}`);
      return rows.map(({ codeHost, ...r }) => withHost({ ...r, commit: r.commit!, kind: r.kind as SymbolKind }, codeHost)) satisfies SymbolHit[];
    },

    async repos() {
      const rows = await db
        .select({ repo: codeRepos.repo })
        .from(codeRepos)
        .where(and(eq(codeRepos.excluded, false), isNotNull(codeRepos.commitSha), scope()))
        .orderBy(codeRepos.repo);
      return rows.map((r) => r.repo);
    },
  };
}

/** The built-in `code_search` MCP server, reporting each call's result for the activity trail. */
export function codeSearchServer(index: CodeSearchIndex, web: CodeWebs, report: (tool: string, r: CodeToolResult) => void): InProcessMcpServer {
  return {
    name: CODE_SEARCH_SERVER,
    tools: CODE_TOOL_DEFINITIONS,
    async call(tool, args) {
      const r = await callCodeTool(index, web, tool, args);
      report(tool, r);
      return r;
    },
  };
}
