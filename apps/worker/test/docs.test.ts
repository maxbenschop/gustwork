import { DocsSourceError, type DocPage, type DocsConnector } from "@gustwork/core";
import { decryptSecret, docPages, docSources, encryptSecret, workspaces } from "@gustwork/db";
import { eq } from "drizzle-orm";
import { afterAll, beforeEach, describe, expect, it } from "vitest";
import { oauthConnectorFor, pgDocsSearch, syncDocsSource } from "../src/docs";
import { testDb } from "./db";

/* Indexing and searching docs sources against a real Postgres (PGlite by default, see ./db.ts). */

const db = await testDb();
afterAll(async () => {
  await (db.$client as { end?: () => Promise<void>; close?: () => Promise<void> }).end?.();
});

const page = (uri: string, title: string, content: string): DocPage => ({ uri, title, url: `https://github.com/acme/handbook/blob/main/${uri}`, content });
const RUNBOOK = page("runbooks/payouts.md", "Payouts runbook", "Retry failed payouts with the backfill job.");
const ADR = page("adr/0001-queues.md", "Use pg-boss for queues", "We chose pg-boss because it runs on the Postgres we already have.");

process.env.GUSTWORK_SECRET_KEY ??= Buffer.alloc(32, 7).toString("base64");

type Versioned = DocPage & { version?: string };
/** Pages read by the last `serve` connector, by uri. */
let reads: string[] = [];
/**
 * A connector that serves fixed pages, versioned by their content unless given one; `before` runs
 * before the first page, to stage races; `failAfter` fails the listing after that many pages.
 */
const serve =
  (pages: Versioned[], before?: () => Promise<void>, opts: { failAfter?: number; error?: Error; unreadable?: string[]; throwOn?: Record<string, Error> } = {}): (() => DocsConnector) =>
  () => {
    reads = [];
    return {
      scope: "Test pages",
      async *list() {
        await before?.();
        for (const [i, p] of pages.entries()) {
          if (opts.failAfter !== undefined && i >= opts.failAfter) throw opts.error ?? new Error("listing failed");
          yield { uri: p.uri, title: p.title, url: p.url, version: p.version ?? p.content };
        }
        if (opts.failAfter !== undefined && opts.failAfter >= pages.length) throw opts.error ?? new Error("listing failed");
      },
      async read(stub) {
        reads.push(stub.uri);
        if (opts.unreadable?.includes(stub.uri)) return undefined;
        if (opts.throwOn?.[stub.uri]) throw opts.throwOn[stub.uri];
        return { content: pages.find((p) => p.uri === stub.uri)!.content };
      },
    };
  };

let workspaceId: string;
let otherWorkspaceId: string;
beforeEach(async () => {
  await db.reset();
  const [ws, other] = await db.insert(workspaces).values([{ name: "Payments", repo: "acme/payments" }, { name: "Search", repo: "acme/search" }]).returning();
  workspaceId = ws!.id;
  otherWorkspaceId = other!.id;
});

async function connect(ws = workspaceId, name = "Handbook") {
  const [s] = await db.insert(docSources).values({ workspaceId: ws, kind: "github", name, config: { repo: "acme/handbook", path: "", ref: "main" } }).returning();
  return s!;
}
const pagesOf = async (sourceId: string) => (await db.select({ uri: docPages.uri }).from(docPages).where(eq(docPages.sourceId, sourceId))).map((p) => p.uri).sort();
const sourceRow = async (id: string) => (await db.select().from(docSources).where(eq(docSources.id, id)))[0];

describe("syncDocsSource", () => {
  it("indexes every page and marks the source ready with its scope and page count", async () => {
    const s = await connect();
    await syncDocsSource(db, s.id, serve([RUNBOOK, ADR]));
    expect(await pagesOf(s.id)).toEqual(["adr/0001-queues.md", "runbooks/payouts.md"]);
    expect(await sourceRow(s.id)).toMatchObject({ status: "ready", error: null, scope: "Test pages", pageCount: 2 });
  });

  it("replaces the old pages when re-indexed", async () => {
    const s = await connect();
    await syncDocsSource(db, s.id, serve([RUNBOOK, ADR]));
    await syncDocsSource(db, s.id, serve([ADR]));
    expect(await pagesOf(s.id)).toEqual(["adr/0001-queues.md"]);
    expect((await sourceRow(s.id))?.pageCount).toBe(1);
  });

  it("keeps the last good index when a re-index fails, and says why", async () => {
    const s = await connect();
    await syncDocsSource(db, s.id, serve([RUNBOOK]));
    await syncDocsSource(db, s.id, serve([], async () => {
      throw new Error("GitHub can't find acme/handbook at main");
    }));
    expect(await pagesOf(s.id)).toEqual(["runbooks/payouts.md"]);
    expect(await sourceRow(s.id)).toMatchObject({ status: "failed", error: "GitHub can't find acme/handbook at main" });
  });

  // Only meaningful with WORKER_TEST_DATABASE_URL set: PGlite runs one query at a time, so there the
  // two transactions never overlap and this passes even without the advisory lock. On a real server
  // it failed every time without the lock.
  it("lets two syncs of the same source run at once without failing either", async () => {
    const s = await connect();
    await syncDocsSource(db, s.id, serve([RUNBOOK]));
    // Both finish reading before either writes, so their transactions overlap.
    let arrived = 0;
    let release!: () => void;
    const together = new Promise<void>((r) => (release = r));
    const barrier = async () => {
      if (++arrived === 2) release();
      await together;
    };
    await Promise.all([syncDocsSource(db, s.id, serve([RUNBOOK, ADR], barrier)), syncDocsSource(db, s.id, serve([RUNBOOK, ADR], barrier))]);
    expect(await pagesOf(s.id)).toEqual(["adr/0001-queues.md", "runbooks/payouts.md"]);
    expect(await sourceRow(s.id)).toMatchObject({ status: "ready", error: null });
  });

  it("leaves nothing behind when the source is disconnected during a sync", async () => {
    const s = await connect();
    await syncDocsSource(db, s.id, serve([RUNBOOK], async () => void (await db.delete(docSources).where(eq(docSources.id, s.id)))));
    expect(await sourceRow(s.id)).toBeUndefined();
    expect(await db.select().from(docPages)).toEqual([]);
  });

  it("does nothing for a source that no longer exists", async () => {
    await syncDocsSource(db, "00000000-0000-4000-8000-000000000000", serve([RUNBOOK]));
    expect(await db.select().from(docPages)).toEqual([]);
  });
});

describe("incremental syncs", () => {
  it("reads only pages that are new or changed since the last sync", async () => {
    const s = await connect();
    await syncDocsSource(db, s.id, serve([RUNBOOK, ADR]));
    expect(reads.sort()).toEqual(["adr/0001-queues.md", "runbooks/payouts.md"]);
    await syncDocsSource(db, s.id, serve([RUNBOOK, ADR]));
    expect(reads).toEqual([]);
    const edited = { ...RUNBOOK, content: "Retry failed payouts with the v2 backfill job." };
    await syncDocsSource(db, s.id, serve([edited, ADR]));
    expect(reads).toEqual(["runbooks/payouts.md"]);
    expect((await pgDocsSearch(db, workspaceId).search("v2 backfill", 5))[0]?.content).toBe(edited.content);
  });

  it("removes pages that were deleted or unshared, and pages that can't be read any more", async () => {
    const s = await connect();
    const notes = page("notes.md", "Notes", "Some notes.");
    await syncDocsSource(db, s.id, serve([RUNBOOK, ADR, notes]));
    await syncDocsSource(db, s.id, serve([RUNBOOK, { ...notes, version: "2" }], undefined, { unreadable: ["notes.md"] }));
    expect(await pagesOf(s.id)).toEqual(["runbooks/payouts.md"]);
    expect((await sourceRow(s.id))?.pageCount).toBe(1);
  });

  it("keeps what it read before failing, removes nothing, and records why", async () => {
    const s = await connect();
    const old = page("old.md", "Old", "Gone upstream.");
    await syncDocsSource(db, s.id, serve([old]));
    const limited = new DocsSourceError("rate_limit", "Notion is rate limiting Gustwork.");
    await syncDocsSource(db, s.id, serve([RUNBOOK, ADR], undefined, { failAfter: 2, error: limited }));
    // Both pages were read and written before the listing failed; "old.md" stays until a listing finishes.
    expect(await pagesOf(s.id)).toEqual(["adr/0001-queues.md", "old.md", "runbooks/payouts.md"]);
    expect(await sourceRow(s.id)).toMatchObject({ status: "failed", errorKind: "rate_limit", error: "Notion is rate limiting Gustwork.", pageCount: 3 });
    // The next sync picks up where it stopped: nothing is read twice.
    await syncDocsSource(db, s.id, serve([RUNBOOK, ADR]));
    expect(reads).toEqual([]);
    expect(await pagesOf(s.id)).toEqual(["adr/0001-queues.md", "runbooks/payouts.md"]);
    expect(await sourceRow(s.id)).toMatchObject({ status: "ready", error: null, errorKind: null });
  });
});

describe("pages that can't be read", () => {
  const pages = Array.from({ length: 8 }, (_, i) => page(`p${i}.md`, `Page ${i}`, `Content of page ${i}`));

  it("skips a page Gustwork may not read, indexes the rest, still removes deleted pages, and says so in the scope", async () => {
    const s = await connect();
    const old = page("old.md", "Old", "Deleted upstream.");
    await syncDocsSource(db, s.id, serve([old, pages[1]!]));
    const locked = new DocsSourceError("permission", "Google Drive refused access: the account that connected it can't read this (This file cannot be exported by the user).", 403);
    await syncDocsSource(db, s.id, serve(pages.map((p, i) => (i === 1 ? { ...p, version: "v2" } : p)), undefined, { throwOn: { "p1.md": locked } }));
    expect(await pagesOf(s.id)).toEqual(pages.map((p) => p.uri).filter((u) => u !== "p1.md"));
    expect(await sourceRow(s.id)).toMatchObject({ status: "ready", errorKind: null, pageCount: 7, scope: expect.stringContaining('Skipped 1 page Gustwork couldn\'t read, such as "Page 1": Google Drive refused access') });
  });

  it("treats other 4xx answers for one page the same way, but stops on a rate limit, an expired sign-in or a server error", async () => {
    const s = await connect();
    await syncDocsSource(db, s.id, serve(pages, undefined, { throwOn: { "p2.md": new DocsSourceError("other", "Notion answered 400.", 400) } }));
    expect(await sourceRow(s.id)).toMatchObject({ status: "ready", pageCount: 7 });

    for (const err of [new DocsSourceError("rate_limit", "Slow down.", 429), new DocsSourceError("auth", "Expired.", 401), new DocsSourceError("other", "Notion answered 502.", 502), new Error("socket hang up")]) {
      const t = await connect(workspaceId, `S ${err.message}`);
      await syncDocsSource(db, t.id, serve(pages, undefined, { throwOn: { "p3.md": err } }));
      expect(await sourceRow(t.id)).toMatchObject({ status: "failed", error: err.message });
      // The pages read alongside it were kept.
      expect((await pagesOf(t.id)).length).toBe(5);
    }
  });

  it("indexes a Drive folder with one document its owner locked against downloading", async () => {
    const API = "https://www.googleapis.com/drive/v3";
    const files = Array.from({ length: 8 }, (_, i) => ({ id: `doc${i}`, name: `Doc ${i}`, mimeType: "application/vnd.google-apps.document", modifiedTime: "2026-11-01T00:00:00Z" }));
    const fetchImpl = (async (url: string) => {
      const json = (data: unknown, status = 200) => new Response(JSON.stringify(data), { status });
      if (url.startsWith(`${API}/files/root1?`)) return json({ name: "Eng", mimeType: "application/vnd.google-apps.folder" });
      if (url.startsWith(`${API}/files?`)) return json({ files: url.includes("root1") ? files : [] });
      const exp = /\/files\/(doc\d)\/export/.exec(url);
      if (exp?.[1] === "doc1") return json({ error: { code: 403, message: "This file cannot be exported by the user.", errors: [{ reason: "cannotExportFile" }] } }, 403);
      if (exp) return new Response(`# ${exp[1]}`);
      return json({}, 404);
    }) as typeof fetch;
    const [src] = await db.insert(docSources).values({ workspaceId, kind: "gdrive", name: "Drive", config: { folders: ["root1"], connectedAs: "Jane" }, credentialsEnc: encryptSecret(JSON.stringify({ accessToken: "ya29" })) }).returning();
    for (let i = 0; i < 2; i++) await syncDocsSource(db, src!.id, (s) => oauthConnectorFor(db, s, { fetch: fetchImpl }));
    expect(await sourceRow(src!.id)).toMatchObject({ status: "ready", pageCount: 7, scope: expect.stringContaining('"Eng / Doc 1"') });
  });
});

describe("OAuth sources", () => {
  const notionFetch = (calls: string[]) =>
    (async (url: string, init: RequestInit = {}) => {
      calls.push(`${init.method ?? "GET"} ${url}`);
      const json = (data: unknown, status = 200) => new Response(JSON.stringify(data), { status });
      if (url === "https://api.notion.com/v1/oauth/token") {
        const body = JSON.parse(String(init.body)) as { refresh_token?: string };
        return body.refresh_token === "refresh-1" ? json({ access_token: "access-2", refresh_token: "refresh-2", expires_in: 3600 }) : json({ error: "invalid_grant" }, 400);
      }
      const auth = (init.headers as Record<string, string>).authorization;
      if (auth !== "Bearer access-2") return json({ message: "expired" }, 401);
      if (url.endsWith("/v1/search"))
        return json({ results: [{ object: "page", id: "p1", url: "https://www.notion.so/Payouts-p1", last_edited_time: "2026-11-01T10:00:00.000Z", properties: { Name: { type: "title", title: [{ plain_text: "Payouts" }] } } }], has_more: false, next_cursor: null });
      if (url.endsWith("/v1/pages/p1")) return json({ object: "page", id: "p1", properties: {} });
      if (url.includes("/v1/blocks/p1/children")) return json({ results: [{ id: "b1", type: "paragraph", paragraph: { rich_text: [{ plain_text: "Retry failed payouts." }] } }], has_more: false, next_cursor: null });
      return json({}, 404);
    }) as typeof fetch;

  async function connectNotion(credentials: object | null) {
    const [s] = await db
      .insert(docSources)
      .values({ workspaceId, kind: "notion", name: "Acme Notion", config: { workspaceId: "w1", workspaceName: "Acme", connectedAs: "Jane (jane@acme.com)" }, credentialsEnc: credentials ? encryptSecret(JSON.stringify(credentials)) : null })
      .returning();
    return s!;
  }

  it("renews an expired token, saves the new one encrypted, and indexes the pages it can read", async () => {
    const s = await connectNotion({ accessToken: "access-1", refreshToken: "refresh-1", expiresAt: Date.now() - 1000 });
    const calls: string[] = [];
    const apps = { notion: { clientId: "id", clientSecret: "secret" } };
    await syncDocsSource(db, s.id, (src) => oauthConnectorFor(db, src, { apps, fetch: notionFetch(calls) }));
    expect(await sourceRow(s.id)).toMatchObject({ status: "ready", pageCount: 1, scope: expect.stringContaining("Notion workspace Acme, read as Jane (jane@acme.com)") });
    expect(JSON.parse(decryptSecret((await sourceRow(s.id))!.credentialsEnc!))).toMatchObject({ accessToken: "access-2", refreshToken: "refresh-2" });
    expect((await pgDocsSearch(db, workspaceId).search("retry payouts", 5)).map((h) => [h.title, h.kind, h.url])).toEqual([["Payouts", "notion", "https://www.notion.so/Payouts-p1"]]);
    expect(calls.filter((c) => c.includes("oauth/token"))).toHaveLength(1);
  });

  it("never lets a running sync's old refresh token overwrite a sign-in made meanwhile", async () => {
    const s = await connectNotion({ accessToken: "access-1", refreshToken: "refresh-1", expiresAt: Date.now() - 1000 });
    const reconnected = encryptSecret(JSON.stringify({ accessToken: "new-account", refreshToken: "new-refresh" }));
    const inner = notionFetch([]);
    // Someone clicks Reconnect just as the old sync renews its token.
    const racing = (async (url: string, init?: RequestInit) => {
      if (url === "https://api.notion.com/v1/oauth/token") await db.update(docSources).set({ credentialsEnc: reconnected, status: "syncing" }).where(eq(docSources.id, s.id));
      return inner(url, init);
    }) as typeof fetch;
    await syncDocsSource(db, s.id, (src) => oauthConnectorFor(db, src, { apps: { notion: { clientId: "id", clientSecret: "secret" } }, fetch: racing }));
    const row = await sourceRow(s.id);
    expect(row?.credentialsEnc).toBe(reconnected);
    // Not marked failed: the reconnect queued a sync of its own.
    expect(row).toMatchObject({ status: "syncing", error: null, pageCount: 0 });
  });

  it("doesn't record its scope when the source was reconnected before it finished", async () => {
    const s = await connectNotion({ accessToken: "access-2" });
    const reconnected = encryptSecret(JSON.stringify({ accessToken: "new-account" }));
    const inner = notionFetch([]);
    const racing = (async (url: string, init?: RequestInit) => {
      if (url.includes("/v1/blocks/")) await db.update(docSources).set({ credentialsEnc: reconnected }).where(eq(docSources.id, s.id));
      return inner(url, init);
    }) as typeof fetch;
    await syncDocsSource(db, s.id, (src) => oauthConnectorFor(db, src, { fetch: racing }));
    expect(await sourceRow(s.id)).toMatchObject({ status: "syncing", scope: "" });
  });

  it("asks to reconnect when the token can't be renewed", async () => {
    const s = await connectNotion({ accessToken: "access-1", refreshToken: "revoked", expiresAt: Date.now() - 1000 });
    await syncDocsSource(db, s.id, (src) => oauthConnectorFor(db, src, { apps: { notion: { clientId: "id", clientSecret: "secret" } }, fetch: notionFetch([]) }));
    expect(await sourceRow(s.id)).toMatchObject({ status: "failed", errorKind: "auth", error: expect.stringContaining("Notion refused to renew Gustwork's access") });
  });

  it("asks to reconnect when the saved sign-in is missing", async () => {
    const s = await connectNotion(null);
    await syncDocsSource(db, s.id, (src) => oauthConnectorFor(db, src));
    expect(await sourceRow(s.id)).toMatchObject({ status: "failed", errorKind: "auth" });
  });
});

describe("disconnecting a source", () => {
  it("deletes its index and nothing else", async () => {
    const handbook = await connect();
    const wiki = await connect(workspaceId, "Wiki");
    await syncDocsSource(db, handbook.id, serve([RUNBOOK]));
    await syncDocsSource(db, wiki.id, serve([ADR]));
    await db.delete(docSources).where(eq(docSources.id, handbook.id));
    expect(await pagesOf(handbook.id)).toEqual([]);
    expect(await pagesOf(wiki.id)).toEqual(["adr/0001-queues.md"]);
    expect((await pgDocsSearch(db, workspaceId).search("retry failed payouts", 5)).map((h) => h.title)).toEqual([]);
  });
});

describe("pgDocsSearch", () => {
  it("finds pages by any word of the question, with their source and URL", async () => {
    const s = await connect();
    await syncDocsSource(db, s.id, serve([RUNBOOK, ADR]));
    const hits = await pgDocsSearch(db, workspaceId).search("How do we retry a failed payout?", 5);
    expect(hits.map((h) => [h.title, h.source, h.url])).toEqual([["Payouts runbook", "Handbook", "https://github.com/acme/handbook/blob/main/runbooks/payouts.md"]]);
    expect(hits[0]?.content).toBe(RUNBOOK.content);
  });

  it("only returns pages from its own workspace", async () => {
    const mine = await connect();
    const theirs = await connect(otherWorkspaceId, "Search handbook");
    await syncDocsSource(db, mine.id, serve([ADR]));
    await syncDocsSource(db, theirs.id, serve([RUNBOOK]));
    expect(await pgDocsSearch(db, workspaceId).search("payouts", 5)).toEqual([]);
    expect((await pgDocsSearch(db, otherWorkspaceId).search("payouts", 5)).map((h) => h.source)).toEqual(["Search handbook"]);
  });

  it("ranks the better match first and respects the limit", async () => {
    const s = await connect();
    const passing = page("notes.md", "Notes", "Payouts are mentioned once here.");
    await syncDocsSource(db, s.id, serve([passing, RUNBOOK]));
    const search = pgDocsSearch(db, workspaceId);
    expect((await search.search("retry failed payouts", 5)).map((h) => h.title)).toEqual(["Payouts runbook", "Notes"]);
    expect(await search.search("retry failed payouts", 1)).toHaveLength(1);
  });

  it("returns nothing for a question with no searchable words, or full of tsquery syntax", async () => {
    const s = await connect();
    await syncDocsSource(db, s.id, serve([RUNBOOK]));
    const search = pgDocsSearch(db, workspaceId);
    expect(await search.search("what is it?", 5)).toEqual([]);
    expect((await search.search("payouts & | ! :* ( ' \\", 5)).map((h) => h.title)).toEqual(["Payouts runbook"]);
  });
});
