import { cleanText, DocsSourceError, docsErrorKind, isPageLevelError, MAX_INDEXED_CHARS, type DocsCredentials, searchTerms, type DocHit, type DocsConnector, type DocsSearch, type DocStub } from "@gustwork/core";
import { oauthDocsConnector, type OAuthSourceDeps } from "@gustwork/docs-connectors";
import { docPages, docSearchText, docSources, openSecret, sealSecret, type Db } from "@gustwork/db";
import { and, count, eq, inArray, sql } from "drizzle-orm";

type Source = typeof docSources.$inferSelect;
type PageRow = typeof docPages.$inferInsert;

/** Pages read at once, and written per transaction. */
const READ_PARALLEL = 6;
const WRITE_BATCH = 50;

/**
 * Syncs one docs source incrementally: lists every page the connector can read (metadata
 * only), reads the ones that are new or whose version changed, and removes the ones it no
 * longer lists, so deleted and unshared pages leave the index. Changed pages are written in
 * batches as they're read: a sync that fails halfway (an expired token, a rate limit) keeps
 * its progress, and the next one picks up where it stopped. Removals wait until the listing
 * finished, so a failed listing never empties the index.
 *
 * Two syncs of the same source take turns on a per-source lock for each write. If the source
 * is disconnected meanwhile, its pages' foreign key fails the next insert and nothing is left
 * behind: a disconnected source never comes back.
 */
export async function syncDocsSource(db: Db, sourceId: string, connectorFor: (source: Source) => DocsConnector | Promise<DocsConnector>): Promise<void> {
  const [source] = await db.select().from(docSources).where(eq(docSources.id, sourceId));
  if (!source) return;
  await db.update(docSources).set({ status: "syncing", error: null, errorKind: null }).where(eq(docSources.id, sourceId));
  const write = (fn: (tx: Parameters<Parameters<Db["transaction"]>[0]>[0]) => Promise<void>) =>
    db.transaction(async (tx) => {
      await tx.execute(sql`select pg_advisory_xact_lock(hashtext(${`gustwork-docs:${sourceId}`}))`);
      await fn(tx);
    });
  try {
    const connector = await connectorFor(source);
    const known = new Map((await db.select({ uri: docPages.uri, version: docPages.version }).from(docPages).where(eq(docPages.sourceId, sourceId))).map((p) => [p.uri, p.version]));
    const listed = new Set<string>();
    let changed: DocStub[] = [];
    let ready: PageRow[] = [];
    /** Pages listed but not indexable any more (read returned nothing, or failed for that page only): removed with the rest. */
    const unreadable = new Set<string>();
    /** Pages whose read failed for that page only, for the scope. */
    const skipped: { title: string; reason: string }[] = [];

    const flush = async () => {
      const rows = ready;
      ready = [];
      if (rows.length)
        await write(async (tx) => {
          await tx
            .insert(docPages)
            .values(rows)
            .onConflictDoUpdate({
              target: [docPages.sourceId, docPages.uri],
              // created_at is when this copy was read: the "doc_pages" retention counts from it (docs/data.md).
              set: { title: sql`excluded.title`, url: sql`excluded.url`, content: sql`excluded.content`, version: sql`excluded.version`, createdAt: sql`now()` },
            });
        });
    };
    const readChanged = async () => {
      const stubs = changed;
      changed = [];
      const results = await Promise.allSettled(stubs.map((stub) => connector.read(stub)));
      // One page Gustwork may not export must not stop the source: skip it. A sign-in or rate limit problem stops the sync.
      const fatal = results.find((r): r is PromiseRejectedResult => r.status === "rejected" && !isPageLevelError(r.reason));
      for (const [i, stub] of stubs.entries()) {
        const r = results[i]!;
        if (r.status === "rejected") {
          if (fatal) continue;
          unreadable.add(stub.uri);
          skipped.push({ title: stub.title, reason: r.reason instanceof Error ? r.reason.message : String(r.reason) });
          continue;
        }
        const body = r.value;
        if (!body) unreadable.add(stub.uri);
        else ready.push({ sourceId, uri: stub.uri, title: cleanText(body.title || stub.title).slice(0, 500), url: stub.url, version: stub.version, content: cleanText(body.content).slice(0, MAX_INDEXED_CHARS) });
      }
      if (fatal) {
        // Write what was read, so the next sync doesn't read it again (unless it was read with a replaced sign-in).
        if (!(fatal.reason instanceof SourceReconnectedError)) await flush();
        throw fatal.reason;
      }
      if (ready.length >= WRITE_BATCH) await flush();
    };

    try {
      for await (const stub of connector.list()) {
        if (listed.has(stub.uri)) continue;
        listed.add(stub.uri);
        if (known.get(stub.uri) === stub.version) continue;
        changed.push(stub);
        if (changed.length >= READ_PARALLEL) await readChanged();
      }
      await readChanged();
      await flush();
    } catch (err) {
      if (err instanceof SourceReconnectedError) throw err;
      // Keep what was listed before the failure, if it can still be read: the next sync starts from there.
      await readChanged()
        .then(flush)
        .catch(() => flush().catch(() => {}));
      throw err;
    }

    const gone = [...known.keys()].filter((uri) => !listed.has(uri) || unreadable.has(uri));
    await write(async (tx) => {
      // Reconnected meanwhile: the new sign-in's own sync records the scope and removals.
      const [row] = await tx.select({ credentialsEnc: docSources.credentialsEnc }).from(docSources).where(eq(docSources.id, sourceId));
      if (row && !signedInAs(connector, row.credentialsEnc)) throw new SourceReconnectedError();
      for (let i = 0; i < gone.length; i += 1000) await tx.delete(docPages).where(and(eq(docPages.sourceId, sourceId), inArray(docPages.uri, gone.slice(i, i + 1000))));
      const [{ n } = { n: 0 }] = await tx.select({ n: count() }).from(docPages).where(eq(docPages.sourceId, sourceId));
      await tx.update(docSources).set({ status: "ready", error: null, errorKind: null, scope: withSkipped(connector.scope, skipped), pageCount: n, lastSyncedAt: new Date() }).where(eq(docSources.id, sourceId));
    });
  } catch (err) {
    if (err instanceof SourceReconnectedError) return;
    const message = err instanceof Error ? err.message : String(err);
    const [{ n } = { n: 0 }] = await db.select({ n: count() }).from(docPages).where(eq(docPages.sourceId, sourceId));
    // A no-op when the source was disconnected while we read it.
    await db.update(docSources).set({ status: "failed", error: message.slice(0, 2000), errorKind: docsErrorKind(err), pageCount: n }).where(eq(docSources.id, sourceId));
  }
}

/**
 * The source was reconnected or disconnected while a sync held its old tokens. That sync stops
 * without recording a failure: the reconnect queued a fresh sync with the new sign-in.
 */
export class SourceReconnectedError extends DocsSourceError {
  constructor() {
    super("other", "This source was signed in again while syncing; the next sync reads with the new sign-in.");
  }
}

/** For OAuth connectors: the stored credentials they currently read with. */
const heldCredentials = new WeakMap<DocsConnector, () => string>();
const signedInAs = (connector: DocsConnector, stored: string | null) => {
  const held = heldCredentials.get(connector);
  return !held || held() === stored;
};

/** The connector's scope, plus the pages it couldn't read and why (the first one). */
function withSkipped(scope: string, skipped: { title: string; reason: string }[]): string {
  if (!skipped.length) return scope;
  const first = skipped[0]!;
  const n = skipped.length === 1 ? "1 page" : `${skipped.length} pages`;
  return `${scope} Skipped ${n} Gustwork couldn't read, such as "${first.title.slice(0, 120)}": ${first.reason.slice(0, 300)}`;
}

/**
 * The connector for a Notion, Confluence or Google Drive source, with its decrypted tokens.
 * Renewed tokens are saved back encrypted (Atlassian rotates refresh tokens, so losing one
 * would disconnect the source). A no-op save when the source was disconnected meanwhile.
 */
export async function oauthConnectorFor(db: Db, source: Source, deps: Omit<OAuthSourceDeps, "credentials" | "saveCredentials"> = {}): Promise<DocsConnector> {
  if (!source.credentialsEnc) throw new DocsSourceError("auth", "This source has no saved sign-in. Reconnect it.");
  let current = source.credentialsEnc;
  let credentials: DocsCredentials;
  try {
    credentials = JSON.parse(await openSecret(db, source.organizationId, current)) as DocsCredentials;
  } catch {
    throw new DocsSourceError("auth", "Gustwork can't read this source's saved sign-in (was GUSTWORK_SECRET_KEY or the organization's key changed?). Reconnect it.");
  }
  const connector = oauthDocsConnector(source, {
    ...deps,
    credentials,
    // Only over the tokens this sync started with: if someone reconnected meanwhile (maybe as
    // another account), the old refresh token must not overwrite the new sign-in.
    saveCredentials: async (c) => {
      const next = await sealSecret(db, source.organizationId, JSON.stringify(c));
      const saved = await db
        .update(docSources)
        .set({ credentialsEnc: next })
        .where(and(eq(docSources.id, source.id), eq(docSources.credentialsEnc, current)))
        .returning({ id: docSources.id });
      if (!saved.length) throw new SourceReconnectedError();
      current = next;
    },
  });
  heldCredentials.set(connector, () => current);
  return connector;
}

/**
 * Full-text search over one workspace's indexed docs, best matches first. Any query word may match.
 * `opts.sources` keeps it to those source ids (`docsSearchSources`); null or left out: every source.
 */
export function pgDocsSearch(db: Db, workspaceId: string, opts: { sources?: readonly string[] | null } = {}): DocsSearch {
  return {
    async search(query: string, limit: number): Promise<DocHit[]> {
      const terms = searchTerms(query);
      if (!terms.length) return [];
      if (opts.sources && !opts.sources.length) return [];
      const q = sql`to_tsquery('english', ${terms.join(" | ")})`;
      return db
        .select({ uri: docPages.uri, title: docPages.title, url: docPages.url, content: docPages.content, source: docSources.name, kind: docSources.kind })
        .from(docPages)
        .innerJoin(docSources, eq(docPages.sourceId, docSources.id))
        .where(and(eq(docSources.workspaceId, workspaceId), opts.sources ? inArray(docSources.id, [...opts.sources]) : undefined, sql`${docSearchText} @@ ${q}`))
        .orderBy(sql`ts_rank_cd(${docSearchText}, ${q}) desc`)
        .limit(limit);
    },
  };
}
