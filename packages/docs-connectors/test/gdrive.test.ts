import { readAllDocs } from "@gustwork/core";
import { describe, expect, it } from "vitest";
import { GoogleDriveConnector, staticToken } from "../src/index";
import { fakeApi, noSleep } from "./fake";

const API = "https://www.googleapis.com/drive/v3";
const file = (id: string, name: string, mimeType: string, extra = {}) => ({ id, name, mimeType, modifiedTime: "2026-11-01T10:00:00.000Z", webViewLink: `https://docs.google.com/d/${id}`, ...extra });
const listing = (url: string) => decodeURIComponent(new URL(url).searchParams.get("q") ?? "");

describe("GoogleDriveConnector", () => {
  it("walks folders and subfolders, exports Docs as Markdown and Slides as text, extracts PDFs, and skips other files", async () => {
    const api = fakeApi({
      [`GET ${API}/files/root1?`]: () => ({ name: "Engineering", mimeType: "application/vnd.google-apps.folder" }),
      [`GET ${API}/files?`]: ({ url }) => {
        const q = listing(url);
        if (q.startsWith("'root1'"))
          return {
            files: [
              file("doc1", "Payouts design", "application/vnd.google-apps.document"),
              file("sub", "Runbooks", "application/vnd.google-apps.folder"),
              file("sheet", "Budget", "application/vnd.google-apps.spreadsheet"),
              file("cut", "Shortcut to Runbooks", "application/vnd.google-apps.shortcut", { shortcutDetails: { targetId: "sub", targetMimeType: "application/vnd.google-apps.folder" } }),
            ],
          };
        if (q.startsWith("'sub'")) return { files: [file("deck", "Oncall deck", "application/vnd.google-apps.presentation"), file("pdf", "Postmortem.pdf", "application/pdf"), file("md", "notes.md", "text/markdown")] };
        return { files: [] };
      },
      [`GET ${API}/files/doc1/export?mimeType=text%2Fmarkdown`]: () => new Response("# Payouts design\n\nRetry them."),
      [`GET ${API}/files/deck/export?mimeType=text%2Fplain`]: () => new Response("Slide 1: pager"),
      [`GET ${API}/files/pdf?alt=media`]: () => new Response(new Uint8Array([37, 80, 68, 70])),
      [`GET ${API}/files/md?alt=media`]: () => new Response("plain notes"),
    });
    const c = new GoogleDriveConnector({ tokens: staticToken("ya29"), folders: ["root1"], connectedAs: "Jane", fetch: api.fetch, sleep: noSleep, pdfText: async (b) => `pdf of ${b.byteLength} bytes` });
    const docs = await readAllDocs(c);
    expect(docs.map((d) => [d.uri, d.title, d.content])).toEqual([
      ["doc1", "Engineering / Payouts design", "# Payouts design\n\nRetry them."],
      ["deck", "Engineering / Runbooks / Oncall deck", "Slide 1: pager"],
      ["pdf", "Engineering / Runbooks / Postmortem.pdf", "pdf of 4 bytes"],
      ["md", "Engineering / Runbooks / notes.md", "plain notes"],
    ]);
    expect(docs[0]!.url).toBe("https://docs.google.com/d/doc1");
    expect(docs[0]!.version).toBe("application/vnd.google-apps.document:2026-11-01T10:00:00.000Z:Engineering / Payouts design");
    expect(api.calls.filter((x) => x.url.startsWith(`${API}/files?`)).every((x) => x.url.includes("supportsAllDrives=true") && x.url.includes("includeItemsFromAllDrives=true"))).toBe(true);
    expect(c.scope).toBe('Google Docs, Slides, PDFs and text files in "Engineering" and their subfolders that the connecting account can open, read as Jane. Skipped 1 other file (Sheets, images and other types aren\'t indexed).');
  });

  it("reads a shared drive by its id", async () => {
    const api = fakeApi({
      [`GET ${API}/drives/drive1?`]: () => ({ name: "Platform" }),
      [`GET ${API}/files?`]: () => ({ files: [] }),
    });
    const c = new GoogleDriveConnector({ tokens: staticToken("ya29"), folders: ["drive1"], fetch: api.fetch, sleep: noSleep });
    expect(await readAllDocs(c)).toEqual([]);
    expect(c.scope).toContain('in "Platform"');
  });

  it("explains a folder it can't open, and skips a PDF it can't read", async () => {
    const missing = fakeApi({});
    const c = new GoogleDriveConnector({ tokens: staticToken("ya29"), folders: ["nope1234567"], fetch: missing.fetch, sleep: noSleep });
    await expect(readAllDocs(c)).rejects.toMatchObject({ kind: "not_found", message: expect.stringContaining("no folder nope1234567") });

    const api = fakeApi({
      [`GET ${API}/files/root1?`]: () => ({ name: "Eng", mimeType: "application/vnd.google-apps.folder" }),
      [`GET ${API}/files?`]: ({ url }) => (listing(url).startsWith("'root1'") ? { files: [file("pdf", "scan.pdf", "application/pdf")] } : { files: [] }),
      [`GET ${API}/files/pdf?alt=media`]: () => new Response(new Uint8Array([1])),
    });
    const c2 = new GoogleDriveConnector({ tokens: staticToken("ya29"), folders: ["root1"], fetch: api.fetch, sleep: noSleep, pdfText: async () => { throw new Error("bad pdf"); } });
    expect(await readAllDocs(c2)).toEqual([]);
  });

  it("retries Google's 403 rate limits", async () => {
    let n = 0;
    const api = fakeApi({
      [`GET ${API}/files/root1?`]: () => (++n === 1 ? new Response(JSON.stringify({ error: { message: "User rate limit exceeded", errors: [{ reason: "userRateLimitExceeded" }] } }), { status: 403 }) : { name: "Eng", mimeType: "application/vnd.google-apps.folder" }),
      [`GET ${API}/files?`]: () => ({ files: [] }),
    });
    const c = new GoogleDriveConnector({ tokens: staticToken("ya29"), folders: ["root1"], fetch: api.fetch, sleep: noSleep });
    expect(await readAllDocs(c)).toEqual([]);
    expect(n).toBe(2);
  });
});
