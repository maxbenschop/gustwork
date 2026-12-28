import type { DocBody, DocsConnector, DocStub } from "@gustwork/core";
import { DocsHttp, type TokenSource } from "./http";

const API = "https://api.notion.com/v1";
/** The API version these shapes come from. Newer ones rename databases to data sources. */
export const NOTION_VERSION = "2022-06-28";
/** Nested blocks deeper than this are left out: each level is another request per block. */
const MAX_DEPTH = 4;
const MAX_PAGES = 20_000;

export interface NotionOptions {
  tokens: TokenSource;
  workspaceName: string;
  /** "Jane Doe (jane@acme.com)", for the scope. */
  connectedAs?: string;
  fetch?: typeof fetch;
  sleep?: (ms: number) => Promise<void>;
}

type RichText = { plain_text: string; href?: string | null; annotations?: { bold?: boolean; italic?: boolean; strikethrough?: boolean; code?: boolean } };
type NotionPage = { object: "page"; id: string; url: string; last_edited_time: string; archived?: boolean; in_trash?: boolean; properties: Record<string, NotionProperty> };
type NotionProperty = { type: string; [k: string]: unknown };
export type NotionBlock = { id: string; type: string; has_children?: boolean; children?: NotionBlock[]; [k: string]: unknown };

/**
 * Notion pages the connecting person shared with Gustwork's integration in Notion's own
 * picker. Database rows are pages too, so shared databases are indexed row by row. A page
 * is re-read when its `last_edited_time` changes; unsharing a page removes it next sync.
 */
export class NotionConnector implements DocsConnector {
  private http: DocsHttp;
  private listed = 0;
  private capped = false;

  constructor(private opts: NotionOptions) {
    this.http = new DocsHttp({ service: "Notion", tokens: opts.tokens, fetch: opts.fetch, sleep: opts.sleep, headers: { "notion-version": NOTION_VERSION } });
  }

  get scope(): string {
    const as = this.opts.connectedAs ? ` as ${this.opts.connectedAs}` : "";
    return [
      `Pages and database rows shared with Gustwork in the Notion workspace ${this.opts.workspaceName}, read${as}.`,
      this.capped && `Partly indexed: only the first ${MAX_PAGES} pages.`,
    ]
      .filter(Boolean)
      .join(" ");
  }

  async *list(): AsyncIterable<DocStub> {
    this.listed = 0;
    this.capped = false;
    let cursor: string | undefined;
    do {
      const res = await this.http.json<{ results: NotionPage[]; has_more: boolean; next_cursor: string | null }>(`${API}/search`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ filter: { property: "object", value: "page" }, page_size: 100, ...(cursor ? { start_cursor: cursor } : {}) }),
      });
      for (const p of res.results) {
        if (p.object !== "page" || p.archived || p.in_trash) continue;
        if (++this.listed > MAX_PAGES) {
          this.capped = true;
          return;
        }
        yield { uri: p.id, title: notionTitle(p) || "Untitled", url: p.url, version: p.last_edited_time };
      }
      cursor = res.has_more ? (res.next_cursor ?? undefined) : undefined;
    } while (cursor);
  }

  async read(page: DocStub): Promise<DocBody | undefined> {
    const p = await this.http.json<NotionPage>(`${API}/pages/${page.uri}`, { missingOk: true });
    if (!p || p.archived || p.in_trash) return undefined;
    const blocks = await this.children(page.uri, 0);
    if (!blocks) return undefined;
    const props = notionProperties(p);
    return { content: [props, notionBlocksToMarkdown(blocks)].filter(Boolean).join("\n\n") };
  }

  private async children(id: string, depth: number): Promise<NotionBlock[] | null> {
    const out: NotionBlock[] = [];
    let cursor: string | undefined;
    do {
      const res = await this.http.json<{ results: NotionBlock[]; has_more: boolean; next_cursor: string | null }>(
        `${API}/blocks/${id}/children?page_size=100${cursor ? `&start_cursor=${encodeURIComponent(cursor)}` : ""}`,
        { missingOk: true },
      );
      if (!res) return depth === 0 ? null : out;
      out.push(...res.results);
      cursor = res.has_more ? (res.next_cursor ?? undefined) : undefined;
    } while (cursor);
    for (const b of out) {
      // Subpages and inline databases are pages of their own; search lists them.
      if (b.has_children && depth < MAX_DEPTH && b.type !== "child_page" && b.type !== "child_database") b.children = (await this.children(b.id, depth + 1)) ?? [];
    }
    return out;
  }
}

/** The page's title property, as plain text. */
export function notionTitle(p: Pick<NotionPage, "properties">): string {
  for (const prop of Object.values(p.properties ?? {})) if (prop.type === "title") return plain(prop.title as RichText[]).trim();
  return "";
}

/** A database row's other properties, one "Name: value" line each. Empty for a plain page. */
export function notionProperties(p: Pick<NotionPage, "properties">): string {
  const lines: string[] = [];
  for (const [name, prop] of Object.entries(p.properties ?? {})) {
    if (prop.type === "title") continue;
    const v = propertyText(prop);
    if (v) lines.push(`${name}: ${v}`);
  }
  return lines.join("\n");
}

function propertyText(prop: NotionProperty): string {
  const v = prop[prop.type] as unknown;
  switch (prop.type) {
    case "rich_text":
      return plain(v as RichText[]);
    case "select":
    case "status":
      return (v as { name?: string } | null)?.name ?? "";
    case "multi_select":
      return ((v as { name: string }[] | null) ?? []).map((o) => o.name).join(", ");
    case "number":
      return v == null ? "" : String(v);
    case "checkbox":
      return v ? "yes" : "no";
    case "url":
    case "email":
    case "phone_number":
      return (v as string | null) ?? "";
    case "date": {
      const d = v as { start?: string; end?: string | null } | null;
      return d?.start ? (d.end ? `${d.start} to ${d.end}` : d.start) : "";
    }
    case "people":
      return ((v as { name?: string }[] | null) ?? []).map((p) => p.name).filter(Boolean).join(", ");
    default:
      return "";
  }
}

const plain = (rt: RichText[] | undefined) => (rt ?? []).map((t) => t.plain_text).join("");

/** Rich text as inline Markdown: bold, italic, strikethrough, code and links. */
export function richTextToMarkdown(rt: RichText[] | undefined): string {
  return (rt ?? [])
    .map((t) => {
      let s = t.plain_text;
      if (!s) return "";
      const a = t.annotations ?? {};
      if (a.code) s = `\`${s}\``;
      if (a.bold) s = `**${s}**`;
      if (a.italic) s = `*${s}*`;
      if (a.strikethrough) s = `~~${s}~~`;
      if (t.href) s = `[${s}](${t.href})`;
      return s;
    })
    .join("");
}

/** Notion blocks (with `children` filled in) as Markdown. Unknown blocks are skipped. */
export function notionBlocksToMarkdown(blocks: NotionBlock[], indent = ""): string {
  const out: { type: string; md: string }[] = [];
  let n = 0;
  const push = (type: string, md: string) => void (md.trim() && out.push({ type, md }));
  for (const b of blocks) {
    const d = (b[b.type] ?? {}) as { rich_text?: RichText[]; caption?: RichText[]; checked?: boolean; language?: string; title?: string; url?: string; expression?: string; icon?: { emoji?: string }; external?: { url: string }; file?: { url: string } };
    const text = richTextToMarkdown(d.rich_text);
    const kids = b.children?.length ? notionBlocksToMarkdown(b.children, `${indent}  `) : "";
    n = b.type === "numbered_list_item" ? n + 1 : 0;
    const nested = kids ? `\n${kids}` : "";
    switch (b.type) {
      case "paragraph":
        push(b.type, `${indent}${text}${nested}`);
        break;
      case "heading_1":
      case "heading_2":
      case "heading_3":
        push(b.type, `${"#".repeat(Number(b.type.at(-1)))} ${text}${nested}`);
        break;
      case "bulleted_list_item":
        push(b.type, `${indent}- ${text}${nested}`);
        break;
      case "numbered_list_item":
        push(b.type, `${indent}${n}. ${text}${nested}`);
        break;
      case "to_do":
        push(b.type, `${indent}- [${d.checked ? "x" : " "}] ${text}${nested}`);
        break;
      case "toggle":
        push(b.type, `${indent}${text}${nested}`);
        break;
      case "quote":
        push(b.type, `${indent}> ${text}${kids ? `\n${kids.replace(/^/gm, "> ")}` : ""}`);
        break;
      case "callout":
        push(b.type, `${indent}> ${d.icon?.emoji ? `${d.icon.emoji} ` : ""}${text}${kids ? `\n${kids.replace(/^/gm, "> ")}` : ""}`);
        break;
      case "code":
        push(b.type, `\`\`\`${d.language && d.language !== "plain text" ? d.language : ""}\n${plain(d.rich_text)}\n\`\`\``);
        break;
      case "equation":
        push(b.type, `$$\n${d.expression ?? ""}\n$$`);
        break;
      case "divider":
        push(b.type, "---");
        break;
      case "child_page":
        push(b.type, `${indent}Subpage: ${d.title ?? ""}`);
        break;
      case "child_database":
        push(b.type, `${indent}Database: ${d.title ?? ""}`);
        break;
      case "bookmark":
      case "embed":
      case "link_preview": {
        const caption = plain(d.caption);
        if (d.url) push(b.type, `${indent}[${caption || d.url}](${d.url})`);
        break;
      }
      case "image":
      case "file":
      case "pdf":
      case "video": {
        const caption = plain(d.caption);
        if (caption) push(b.type, `${indent}${b.type[0]!.toUpperCase()}${b.type.slice(1)}: ${caption}`);
        break;
      }
      case "table": {
        const rows = (b.children ?? []).filter((r) => r.type === "table_row").map((r) => ((r.table_row as { cells: RichText[][] }).cells ?? []).map((c) => richTextToMarkdown(c).replace(/\|/g, "\\|").replace(/\n/g, " ")));
        if (rows.length) {
          const width = Math.max(...rows.map((r) => r.length));
          const line = (r: string[]) => `| ${Array.from({ length: width }, (_, i) => r[i] ?? "").join(" | ")} |`;
          push(b.type, [line(rows[0]!), `|${" --- |".repeat(width)}`, ...rows.slice(1).map(line)].join("\n"));
        }
        break;
      }
      case "column_list":
      case "column":
      case "synced_block":
        if (kids) push(b.type, kids.replace(/^ {2}/gm, ""));
        break;
      default:
        if (kids) push(b.type, kids);
    }
  }
  // List items sit on consecutive lines; everything else is a paragraph of its own.
  const list = (type: string | undefined) => !!type && LIST_BLOCKS.has(type);
  return out.map((o, i) => (i === 0 ? "" : list(out[i - 1]!.type) && list(o.type) ? "\n" : "\n\n") + o.md).join("");
}

const LIST_BLOCKS = new Set(["bulleted_list_item", "numbered_list_item", "to_do"]);
