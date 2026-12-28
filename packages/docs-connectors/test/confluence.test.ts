import { readAllDocs } from "@gustwork/core";
import { describe, expect, it } from "vitest";
import { adfToMarkdown, ConfluenceConnector, staticToken, type AdfNode } from "../src/index";
import { fakeApi, noSleep } from "./fake";

const t = (text: string, marks: AdfNode["marks"] = []): AdfNode => ({ type: "text", text, marks });
const p = (...content: AdfNode[]): AdfNode => ({ type: "paragraph", content });

describe("adfToMarkdown", () => {
  it("turns the editor's JSON into Markdown", () => {
    const doc: AdfNode = {
      type: "doc",
      content: [
        { type: "heading", attrs: { level: 2 }, content: [t("Retries")] },
        p(t("Use "), t("backfill", [{ type: "code" }]), t(" for "), t("failed", [{ type: "strong" }]), t(" payouts, see "), t("the ADR", [{ type: "link", attrs: { href: "https://x/adr" } }]), t(".")),
        { type: "bulletList", content: [{ type: "listItem", content: [p(t("one")), { type: "bulletList", content: [{ type: "listItem", content: [p(t("nested"))] }] }] }, { type: "listItem", content: [p(t("two"))] }] },
        { type: "orderedList", attrs: { order: 3 }, content: [{ type: "listItem", content: [p(t("three"))] }] },
        { type: "taskList", content: [{ type: "taskItem", attrs: { state: "DONE" }, content: [t("ship")] }] },
        { type: "codeBlock", attrs: { language: "sql" }, content: [t("select 1;")] },
        { type: "panel", attrs: { panelType: "warning" }, content: [p(t("On call only"))] },
        { type: "table", content: [{ type: "tableRow", content: [{ type: "tableHeader", content: [p(t("Step"))] }, { type: "tableHeader", content: [p(t("Owner"))] }] }, { type: "tableRow", content: [{ type: "tableCell", content: [p(t("Retry"))] }, { type: "tableCell", content: [p({ type: "mention", attrs: { text: "@Jane" } })] }] }] },
        { type: "rule" },
        { type: "mediaSingle", content: [{ type: "media", attrs: { id: "x" } }] },
        { type: "layoutSection", content: [{ type: "layoutColumn", content: [p(t("In a column"), { type: "status", attrs: { text: "DONE" } })] }] },
      ],
    };
    expect(adfToMarkdown(doc)).toBe(
      [
        "## Retries",
        "Use `backfill` for **failed** payouts, see [the ADR](https://x/adr).",
        "- one\n  - nested\n- two",
        "3. three",
        "- [x] ship",
        "```sql\nselect 1;\n```",
        "> **Warning:** On call only",
        "| Step | Owner |\n| --- | --- |\n| Retry | @Jane |",
        "---",
        "In a column[DONE]",
      ].join("\n\n"),
    );
  });
});

describe("ConfluenceConnector", () => {
  const API = "https://api.atlassian.com/ex/confluence/cloud-1/wiki/api/v2";
  const meta = (id: string, title: string, parentId: string | null, version = 1) => ({ id, title, parentId, parentType: parentId ? "page" : null, version: { number: version }, _links: { webui: `/spaces/ENG/pages/${id}` } });

  it("lists a space's pages with their place in the tree, across result pages, and reads them as Markdown", async () => {
    const api = fakeApi({
      [`GET ${API}/spaces?keys=ENG`]: () => ({ results: [{ id: "s1", key: "ENG", name: "Engineering" }] }),
      [`GET ${API}/spaces/s1/pages?limit=250&status=current`]: () => ({ results: [meta("1", "Runbooks", null)], _links: { next: "/wiki/api/v2/spaces/s1/pages?cursor=abc" } }),
      [`GET ${API}/spaces/s1/pages?cursor=abc`]: () => ({ results: [meta("2", "Payouts", "1", 7)] }),
      [`GET ${API}/pages/1?`]: () => ({ status: "current", body: { atlas_doc_format: { value: JSON.stringify({ type: "doc", content: [p(t("Index"))] }) } } }),
      [`GET ${API}/pages/2?`]: () => ({ status: "current", body: { atlas_doc_format: { value: JSON.stringify({ type: "doc", content: [p(t("Retry them"))] }) } } }),
    });
    const c = new ConfluenceConnector({ tokens: staticToken("at"), cloudId: "cloud-1", site: "https://acme.atlassian.net", spaces: ["ENG"], connectedAs: "Jane", fetch: api.fetch, sleep: noSleep });
    const docs = await readAllDocs(c);
    expect(docs.map((d) => [d.uri, d.title, d.url, d.version, d.content])).toEqual([
      ["1", "Engineering / Runbooks", "https://acme.atlassian.net/wiki/spaces/ENG/pages/1", "1:Engineering / Runbooks", "Index"],
      ["2", "Engineering / Runbooks / Payouts", "https://acme.atlassian.net/wiki/spaces/ENG/pages/2", "7:Engineering / Runbooks / Payouts", "Retry them"],
    ]);
    expect(api.calls.find((x) => x.url.includes("/pages/2?"))?.url).toContain("body-format=atlas_doc_format");
    expect(c.scope).toBe("Current pages in ENG (Engineering) on acme.atlassian.net that the connecting account can read, read as Jane.");
  });

  it("explains a space it can't find", async () => {
    const api = fakeApi({ [`GET ${API}/spaces?keys=OPS`]: () => ({ results: [] }) });
    const c = new ConfluenceConnector({ tokens: staticToken("at"), cloudId: "cloud-1", site: "https://acme.atlassian.net", spaces: ["OPS"], fetch: api.fetch, sleep: noSleep });
    await expect(readAllDocs(c)).rejects.toMatchObject({ kind: "not_found", message: expect.stringContaining("no space OPS") });
  });

  it("calls a 403 a missing permission", async () => {
    const api = fakeApi({ [`GET ${API}/spaces?keys=ENG`]: () => new Response("{}", { status: 403 }) });
    const c = new ConfluenceConnector({ tokens: staticToken("at"), cloudId: "cloud-1", site: "https://acme.atlassian.net", spaces: ["ENG"], fetch: api.fetch, sleep: noSleep });
    await expect(readAllDocs(c)).rejects.toMatchObject({ kind: "permission" });
  });
});
