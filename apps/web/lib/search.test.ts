import { describe, expect, it, vi } from "vitest";

vi.mock("server-only", () => ({}));
vi.mock("./db", () => ({ db: {} }));
vi.mock("./access", () => ({ inVisibleWorkspaces: async () => undefined }));

const { likePattern, snippet } = await import("./search");

describe("likePattern", () => {
  it("matches the term anywhere", () => {
    expect(likePattern("checkout")).toBe("%checkout%");
  });

  it("escapes LIKE wildcards and the escape character, so they match literally", () => {
    expect(likePattern("100%")).toBe("%100\\%%");
    expect(likePattern("a_b")).toBe("%a\\_b%");
    expect(likePattern("c:\\dir")).toBe("%c:\\\\dir%");
  });
});

describe("snippet", () => {
  it("splits the text around the first match, whatever its case", () => {
    expect(snippet("Move the Checkout flow to checkout v2", "checkout")).toEqual({ before: "Move the ", match: "Checkout", after: " flow to checkout v2" });
  });

  it("collapses whitespace and marks where text was cut", () => {
    const s = snippet(`${"a ".repeat(60)}\n\n  needle\t${"b ".repeat(60)}`, "needle", 10);
    expect(s).toEqual({ before: "…a a a a a ", match: "needle", after: " b b b b b…" });
  });

  it("is null without text, a term or a match", () => {
    expect(snippet(null, "x")).toBeNull();
    expect(snippet("text", "")).toBeNull();
    expect(snippet("text", "missing")).toBeNull();
  });
});
