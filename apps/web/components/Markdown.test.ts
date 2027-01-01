import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { Markdown } from "./Markdown";

const html = (md: string) => renderToStaticMarkup(createElement(Markdown, null, md));

describe("Markdown", () => {
  it("draws a table, in a frame that scrolls by itself and by keyboard", () => {
    const out = html("| Input | Now |\n| --- | ---: |\n| `1,50` | error |");
    expect(out).toMatch(/^<div class="table-scroll"[^>]*tabindex="0"[^>]*><table>/i);
    expect(out).toContain("<th>Input</th>");
    expect(out).toContain("<td><code>1,50</code></td>");
    expect(out).not.toContain("---");
  });

  it("draws task lists with a name for each box, strikethrough and bare links", () => {
    const out = html("- [x] Parse\n- [ ] Format\n\n~~old~~ https://example.com/a");
    expect(out).toMatch(/<input[^>]*aria-label="Done"[^>]*checked=""/);
    expect(out).toContain('aria-label="Not done"');
    expect(out).toContain("<del>old</del>");
    expect(out).toContain('<a href="https://example.com/a">');
  });

  it("reads one tilde as \"about\"", () => {
    expect(html("Takes ~5 min, was ~10~ min")).not.toContain("<del>");
  });

  it("keeps raw HTML as text and drops script links", () => {
    const out = html("| a |\n| --- |\n| <img src=x onerror=alert(1)> |\n\n<script>alert(1)</script>\n\n[x](javascript:alert(1))");
    expect(out).not.toMatch(/<img|<script|javascript:/);
  });

  it("marks links to docs, and lets a page add its own headings", () => {
    expect(html("[Runbook](https://acme.notion.site/x)")).toContain('aria-label="Notion"');
    const h2 = ({ children }: { children?: React.ReactNode }) => createElement("h2", { className: "mine" }, children);
    const out = renderToStaticMarkup(createElement(Markdown, { components: { h2 }, children: "## Steps\n\n| a |\n| --- |\n| b |" }));
    expect(out).toContain('<h2 class="mine">Steps</h2>');
    expect(out).toContain("table-scroll");
  });
});
