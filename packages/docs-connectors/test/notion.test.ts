import { readAllDocs } from "@gustwork/core";
import { describe, expect, it } from "vitest";
import { notionBlocksToMarkdown, NotionConnector, notionProperties, staticToken, type NotionBlock } from "../src/index";
import { fakeApi, noSleep } from "./fake";

const rt = (plain_text: string, annotations = {}, href: string | null = null) => ({ plain_text, annotations, href });
const block = (type: string, data: object, children?: NotionBlock[]): NotionBlock => ({ id: Math.random().toString(36), type, [type]: data, has_children: !!children, children });

describe("notionBlocksToMarkdown", () => {
  it("turns headings, lists, to-dos, code, quotes, tables and links into Markdown", () => {
    const md = notionBlocksToMarkdown([
      block("heading_1", { rich_text: [rt("Payouts")] }),
      block("paragraph", { rich_text: [rt("Retry "), rt("failed", { bold: true }), rt(" payouts with "), rt("backfill", { code: true }), rt(" (see "), rt("runbook", {}, "https://x/rb"), rt(").")] }),
      block("bulleted_list_item", { rich_text: [rt("one")] }, [block("bulleted_list_item", { rich_text: [rt("nested")] })]),
      block("bulleted_list_item", { rich_text: [rt("two")] }),
      block("numbered_list_item", { rich_text: [rt("first")] }),
      block("numbered_list_item", { rich_text: [rt("second")] }),
      block("to_do", { rich_text: [rt("ship it")], checked: true }),
      block("code", { rich_text: [rt("make backfill")], language: "shell" }),
      block("quote", { rich_text: [rt("Measure twice")] }),
      block("callout", { rich_text: [rt("On call only")], icon: { emoji: "⚠️" } }),
      block("paragraph", { rich_text: [] }),
      block("table", { table_width: 2 }, [block("table_row", { cells: [[rt("Step")], [rt("Owner")]] }), block("table_row", { cells: [[rt("Retry")], [rt("Payments | Ops")]] })]),
      block("child_page", { title: "Appendix" }),
      block("divider", {}),
      block("image", { caption: [] }),
    ]);
    expect(md).toBe(
      [
        "# Payouts",
        "Retry **failed** payouts with `backfill` (see [runbook](https://x/rb)).",
        "- one\n  - nested\n- two\n1. first\n2. second\n- [x] ship it",
        "```shell\nmake backfill\n```",
        "> Measure twice",
        "> ⚠️ On call only",
        "| Step | Owner |\n| --- | --- |\n| Retry | Payments \\| Ops |",
        "Subpage: Appendix",
        "---",
      ].join("\n\n"),
    );
  });
});

describe("notionProperties", () => {
  it("lists a database row's other properties", () => {
    expect(
      notionProperties({
        properties: {
          Name: { type: "title", title: [rt("Incident 42")] },
          Status: { type: "status", status: { name: "Resolved" } },
          Tags: { type: "multi_select", multi_select: [{ name: "payouts" }, { name: "sev2" }] },
          Date: { type: "date", date: { start: "2026-11-01", end: null } },
          Empty: { type: "rich_text", rich_text: [] },
        },
      }),
    ).toBe("Status: Resolved\nTags: payouts, sev2\nDate: 2026-11-01");
  });
});

describe("NotionConnector", () => {
  const page = (id: string, title: string, edited = "2026-11-01T10:00:00.000Z", extra = {}) => ({
    object: "page",
    id,
    url: `https://www.notion.so/${id}`,
    last_edited_time: edited,
    properties: { title: { type: "title", title: [rt(title)] } },
    ...extra,
  });

  it("lists every shared page across result pages, versioned by last edit, and skips trashed ones", async () => {
    const api = fakeApi({
      "POST https://api.notion.com/v1/search": ({ body }) =>
        (body as { start_cursor?: string }).start_cursor === "c2"
          ? { results: [page("p3", "Third")], has_more: false, next_cursor: null }
          : { results: [page("p1", "First"), page("p2", "Trashed", undefined, { in_trash: true })], has_more: true, next_cursor: "c2" },
      "GET https://api.notion.com/v1/pages/": ({ url }) => page(url.split("/").pop()!, "x"),
      "GET https://api.notion.com/v1/blocks/p1/children": () => ({ results: [block("paragraph", { rich_text: [rt("One")] })], has_more: false, next_cursor: null }),
      "GET https://api.notion.com/v1/blocks/p3/children": () => ({ results: [{ ...block("toggle", { rich_text: [rt("More")] }), id: "t1", has_children: true }], has_more: false, next_cursor: null }),
      "GET https://api.notion.com/v1/blocks/t1/children": () => ({ results: [block("paragraph", { rich_text: [rt("Hidden detail")] })], has_more: false, next_cursor: null }),
    });
    const c = new NotionConnector({ tokens: staticToken("secret_1"), workspaceName: "Acme", connectedAs: "Jane", fetch: api.fetch, sleep: noSleep });
    const docs = await readAllDocs(c);
    expect(docs.map((d) => [d.uri, d.title, d.url, d.version, d.content])).toEqual([
      ["p1", "First", "https://www.notion.so/p1", "2026-11-01T10:00:00.000Z", "One"],
      ["p3", "Third", "https://www.notion.so/p3", "2026-11-01T10:00:00.000Z", "More\n  Hidden detail"],
    ]);
    expect(api.calls.every((c) => c.auth === "Bearer secret_1" && c.headers["notion-version"] === "2022-06-28")).toBe(true);
    expect(c.scope).toBe("Pages and database rows shared with Gustwork in the Notion workspace Acme, read as Jane.");
  });

  it("skips a page that was unshared after it was listed", async () => {
    const api = fakeApi({
      "POST https://api.notion.com/v1/search": () => ({ results: [page("p1", "Gone")], has_more: false, next_cursor: null }),
    });
    const c = new NotionConnector({ tokens: staticToken("t"), workspaceName: "Acme", fetch: api.fetch, sleep: noSleep });
    expect(await readAllDocs(c)).toEqual([]);
  });

  it("waits out a rate limit and says so when it doesn't lift", async () => {
    let n = 0;
    const waits: number[] = [];
    const api = fakeApi({
      "POST https://api.notion.com/v1/search": () => (++n < 3 ? new Response("{}", { status: 429, headers: { "retry-after": "2" } }) : { results: [], has_more: false, next_cursor: null }),
    });
    const c = new NotionConnector({ tokens: staticToken("t"), workspaceName: "Acme", fetch: api.fetch, sleep: async (ms) => void waits.push(ms) });
    expect(await readAllDocs(c)).toEqual([]);
    expect(waits).toEqual([2000, 2000]);

    const stuck = fakeApi({ "POST https://api.notion.com/v1/search": () => new Response(JSON.stringify({ message: "slow down" }), { status: 429 }) });
    const c2 = new NotionConnector({ tokens: staticToken("t"), workspaceName: "Acme", fetch: stuck.fetch, sleep: noSleep });
    await expect(readAllDocs(c2)).rejects.toMatchObject({ kind: "rate_limit", message: expect.stringContaining("Notion is rate limiting Gustwork (slow down)") });
  });

  it("calls a revoked token an auth failure", async () => {
    const api = fakeApi({ "POST https://api.notion.com/v1/search": () => new Response(JSON.stringify({ message: "API token is invalid." }), { status: 401 }) });
    const c = new NotionConnector({ tokens: staticToken("t", "Notion"), workspaceName: "Acme", fetch: api.fetch, sleep: noSleep });
    await expect(readAllDocs(c)).rejects.toMatchObject({ kind: "auth" });
  });
});
