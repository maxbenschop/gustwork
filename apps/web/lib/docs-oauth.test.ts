import { describe, expect, it, vi } from "vitest";

vi.mock("server-only", () => ({}));
const { sourceConfig } = await import("./docs-oauth");
const { docKindOfUrl } = await import("../components/SourceIcon");

const pending = (request: object, kind: "confluence" | "notion" | "gdrive" = "confluence") => ({ state: "s", kind, workspaceId: "w", userId: "u", name: "", request, at: 0 });
const SITES = [
  { id: "c1", url: "https://acme.atlassian.net", name: "acme" },
  { id: "c2", url: "https://acme-eu.atlassian.net", name: "acme-eu" },
];

describe("sourceConfig", () => {
  it("picks the only Confluence site, or the one named", () => {
    expect(sourceConfig(pending({ spaces: ["ENG"] }), { who: "Jane", atlassianSites: [SITES[0]!] })).toEqual({ cloudId: "c1", site: "https://acme.atlassian.net", spaces: ["ENG"], connectedAs: "Jane" });
    expect(sourceConfig(pending({ spaces: ["ENG"], site: "acme-eu.atlassian.net/" }), { who: "Jane", atlassianSites: SITES })).toMatchObject({ cloudId: "c2" });
  });

  it("asks which site when there are several, and says which ones the account reaches", () => {
    expect(() => sourceConfig(pending({ spaces: ["ENG"] }), { who: "Jane", atlassianSites: SITES })).toThrow("more than one Confluence site");
    expect(() => sourceConfig(pending({ spaces: ["ENG"], site: "https://other.atlassian.net" }), { who: "Jane", atlassianSites: SITES })).toThrow("can't reach https://other.atlassian.net");
    expect(() => sourceConfig(pending({ spaces: ["ENG"] }), { who: "Jane", atlassianSites: [] })).toThrow("can't read any Confluence site");
  });

  it("keeps Notion's workspace and Drive's folders, with who connected", () => {
    expect(sourceConfig(pending({}, "notion"), { who: "Jane", notionWorkspace: { id: "w1", name: "Acme" } })).toEqual({ workspaceId: "w1", workspaceName: "Acme", connectedAs: "Jane" });
    expect(sourceConfig(pending({ folders: ["f1"] }, "gdrive"), { who: "Jane" })).toEqual({ folders: ["f1"], connectedAs: "Jane" });
  });
});

describe("docKindOfUrl", () => {
  it("marks links to docs, not to code", () => {
    expect(docKindOfUrl("https://www.notion.so/acme/Payouts-1a2b")).toBe("notion");
    expect(docKindOfUrl("https://acme.notion.site/Payouts")).toBe("notion");
    expect(docKindOfUrl("https://acme.atlassian.net/wiki/spaces/ENG/pages/1")).toBe("confluence");
    expect(docKindOfUrl("https://acme.atlassian.net/browse/PAY-1")).toBeNull();
    expect(docKindOfUrl("https://docs.google.com/document/d/1/edit")).toBe("gdrive");
    expect(docKindOfUrl("https://github.com/acme/handbook/blob/main/runbooks/payouts.md")).toBe("github");
    expect(docKindOfUrl("https://github.com/acme/api/blob/main/src/payout.ts#L42")).toBeNull();
    expect(docKindOfUrl("javascript:alert(1)")).toBeNull();
    expect(docKindOfUrl(undefined)).toBeNull();
  });
});
