/*
 * Atlassian Document Format: Jira's rich text for descriptions and comments.
 */

export interface AdfNode {
  type?: string;
  text?: string;
  attrs?: Record<string, unknown>;
  content?: AdfNode[];
  marks?: { type: string; attrs?: Record<string, unknown> }[];
}

/** Plain text from an ADF document (descriptions and comments). Strings (wiki markup) pass through. */
export function adfToText(doc: unknown): string {
  if (typeof doc === "string") return doc;
  const walk = (n: AdfNode): string => {
    const inner = () => (n.content ?? []).map(walk).join("");
    switch (n.type) {
      case "text":
        return n.text ?? "";
      case "hardBreak":
        return "\n";
      case "mention":
      case "emoji":
        return String(n.attrs?.text ?? "");
      case "inlineCard":
      case "blockCard":
        return String(n.attrs?.url ?? "");
      case "paragraph":
      case "heading":
        return `${inner()}\n\n`;
      case "codeBlock":
        return `\`\`\`\n${inner()}\n\`\`\`\n\n`;
      case "listItem":
        return `- ${inner().trim()}\n`;
      case "bulletList":
      case "orderedList":
        return `${inner()}\n`;
      default:
        return inner();
    }
  };
  return doc && typeof doc === "object" ? walk(doc as AdfNode).replace(/\n{3,}/g, "\n\n").trim() : "";
}

const INLINE = /(\*\*(?:\\.|[^*\n])+?\*\*|\[(?:\\.|[^\]\n])+\]\(https?:\/\/[^\s)]+\)|`[^`\n]+`|https?:\/\/[^\s<>()]+)/;

/** Markdown escapes (`\*`) mean the literal character; ADF text is never interpreted, so drop them. */
const unescape = (s: string) => s.replace(/\\([\\`*_[\]<>#|~!])/g, "$1");

type Mark = NonNullable<AdfNode["marks"]>[number];

function inline(line: string, marks: Mark[] = []): AdfNode[] {
  const text = (t: string, more: Mark[] = []): AdfNode => (marks.length || more.length ? { type: "text", text: t, marks: [...marks, ...more] } : { type: "text", text: t });
  return line
    .split(INLINE)
    .filter(Boolean)
    .flatMap((part): AdfNode[] => {
      if (/^\*\*[\s\S]+\*\*$/.test(part)) return inline(part.slice(2, -2), [...marks, { type: "strong" }]);
      const link = /^\[((?:\\.|[^\]])+)\]\((https?:\/\/[^\s)]+)\)$/.exec(part);
      if (link) return [text(unescape(link[1]!), [{ type: "link", attrs: { href: link[2] } }])];
      if (/^`[^`]+`$/.test(part)) return [text(part.slice(1, -1), [{ type: "code" }])];
      if (/^https?:\/\//.test(part)) return [text(part, [{ type: "link", attrs: { href: part } }])];
      return [text(unescape(part))];
    });
}

/**
 * An ADF document for Gustwork's own comments, from the small Markdown they use:
 * paragraphs, `- ` lists, line breaks, `[links](url)`, bare URLs, **bold** and `code`.
 */
export function markdownToAdf(text: string): AdfNode & { version: 1 } {
  const content: AdfNode[] = [];
  for (const block of text.trim().split(/\n{2,}/)) {
    const lines = block.split("\n");
    if (lines.every((l) => /^\s*- /.test(l))) {
      content.push({
        type: "bulletList",
        content: lines.map((l) => ({ type: "listItem", content: [{ type: "paragraph", content: inline(l.replace(/^\s*- /, "")) }] })),
      });
    } else {
      content.push({ type: "paragraph", content: lines.flatMap((l, i) => (i ? [{ type: "hardBreak" }, ...inline(l)] : inline(l))) });
    }
  }
  return { type: "doc", version: 1, content };
}
