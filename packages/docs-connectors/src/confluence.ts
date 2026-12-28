import { DocsSourceError, type DocBody, type DocsConnector, type DocStub } from "@gustwork/core";
import { DocsHttp, type TokenSource } from "./http";

const MAX_PAGES_PER_SPACE = 20_000;

export interface ConfluenceOptions {
  tokens: TokenSource;
  /** Atlassian's id for the site; the API is reached through api.atlassian.com with it. */
  cloudId: string;
  /** "https://acme.atlassian.net", for the links people open. */
  site: string;
  /** Space keys. */
  spaces: string[];
  connectedAs?: string;
  fetch?: typeof fetch;
  sleep?: (ms: number) => Promise<void>;
  /** Tests point this at a fake. */
  api?: string;
}

type Space = { id: string; key: string; name: string };
type PageMeta = { id: string; title: string; parentId?: string | null; parentType?: string | null; status?: string; version?: { number: number }; _links?: { webui?: string } };
export type AdfNode = { type: string; text?: string; attrs?: Record<string, unknown>; marks?: { type: string; attrs?: Record<string, unknown> }[]; content?: AdfNode[] };

/**
 * Current pages of Confluence Cloud spaces, read through the v2 REST API with the
 * connecting person's OAuth token: only what they can read is indexed. A page's title
 * keeps its place in the tree ("Payments / Runbooks / Payouts"). A page is re-read when its
 * version number or place changes; deleted, archived or restricted pages leave the index.
 */
export class ConfluenceConnector implements DocsConnector {
  private http: DocsHttp;
  private base: string;
  private found: Space[] = [];
  private capped: string[] = [];

  constructor(private opts: ConfluenceOptions) {
    this.http = new DocsHttp({ service: "Confluence", tokens: opts.tokens, fetch: opts.fetch, sleep: opts.sleep });
    this.base = `${(opts.api ?? "https://api.atlassian.com").replace(/\/+$/, "")}/ex/confluence/${encodeURIComponent(opts.cloudId)}`;
  }

  get scope(): string {
    const spaces = this.found.length ? this.found.map((s) => `${s.key} (${s.name})`).join(", ") : this.opts.spaces.join(", ");
    const as = this.opts.connectedAs ? `, read as ${this.opts.connectedAs}` : "";
    return [
      `Current pages in ${spaces} on ${this.opts.site.replace(/^https?:\/\//, "")} that the connecting account can read${as}.`,
      ...this.capped.map((k) => `Partly indexed: only the first ${MAX_PAGES_PER_SPACE} pages of ${k}.`),
    ].join(" ");
  }

  async *list(): AsyncIterable<DocStub> {
    this.found = [];
    this.capped = [];
    for (const key of this.opts.spaces) {
      const res = await this.http.json<{ results: Space[] }>(`${this.base}/wiki/api/v2/spaces?keys=${encodeURIComponent(key)}&limit=1`);
      const space = res.results[0];
      if (!space) throw new DocsSourceError("not_found", `Confluence has no space ${key}, or the account that connected it can't read it.`);
      this.found.push(space);
      // Every page's metadata first: a title path needs its ancestors' titles.
      const pages = new Map<string, PageMeta>();
      let next: string | undefined = `/wiki/api/v2/spaces/${space.id}/pages?limit=250&status=current`;
      while (next) {
        const page: { results: PageMeta[]; _links?: { next?: string } } = await this.http.json(`${this.base}${next}`);
        for (const p of page.results) pages.set(p.id, p);
        next = page._links?.next;
        if (pages.size >= MAX_PAGES_PER_SPACE) {
          if (next) this.capped.push(key);
          break;
        }
      }
      for (const p of pages.values()) {
        const title = titlePath(space, p, pages);
        yield {
          uri: p.id,
          title,
          url: `${this.opts.site.replace(/\/+$/, "")}/wiki${p._links?.webui ?? `/spaces/${space.key}/pages/${p.id}`}`,
          version: `${p.version?.number ?? 0}:${title}`,
        };
      }
    }
  }

  async read(page: DocStub): Promise<DocBody | undefined> {
    const p = await this.http.json<{ status?: string; body?: { atlas_doc_format?: { value?: string } } }>(`${this.base}/wiki/api/v2/pages/${encodeURIComponent(page.uri)}?body-format=atlas_doc_format`, {
      missingOk: true,
    });
    if (!p || (p.status && p.status !== "current")) return undefined;
    const raw = p.body?.atlas_doc_format?.value;
    if (!raw) return { content: "" };
    let doc: AdfNode;
    try {
      doc = JSON.parse(raw) as AdfNode;
    } catch {
      return { content: "" };
    }
    return { content: adfToMarkdown(doc) };
  }
}

/** "Payments / Runbooks / Payouts": the space name, then the page's ancestors in the tree. */
function titlePath(space: Space, page: PageMeta, pages: Map<string, PageMeta>): string {
  const parts = [page.title];
  const seen = new Set([page.id]);
  let parent = page.parentType === "page" || page.parentType == null ? page.parentId : null;
  while (parent && !seen.has(parent)) {
    seen.add(parent);
    const p = pages.get(parent);
    if (!p) break;
    parts.unshift(p.title);
    parent = p.parentType === "page" || p.parentType == null ? p.parentId : null;
  }
  return [space.name, ...parts].join(" / ");
}

/** Atlassian Document Format (the editor's JSON) as Markdown. Unknown nodes keep their text. */
export function adfToMarkdown(node: AdfNode): string {
  return blocks(node.content ?? [], "").trim();
}

function blocks(nodes: AdfNode[], indent: string): string {
  const out: string[] = [];
  for (const n of nodes) {
    const md = block(n, indent);
    if (md.trim()) out.push(md);
  }
  return out.join("\n\n");
}

function block(n: AdfNode, indent: string): string {
  const kids = n.content ?? [];
  switch (n.type) {
    case "paragraph":
      return indent + inline(kids);
    case "heading":
      return `${"#".repeat(Math.min(Math.max(Number(n.attrs?.level) || 1, 1), 6))} ${inline(kids)}`;
    case "bulletList":
      return kids.map((li) => listItem(li, `${indent}- `, indent)).join("\n");
    case "orderedList": {
      const start = Number(n.attrs?.order) || 1;
      return kids.map((li, i) => listItem(li, `${indent}${start + i}. `, indent)).join("\n");
    }
    case "taskList":
      return kids.map((t) => (t.type === "taskItem" ? `${indent}- [${t.attrs?.state === "DONE" ? "x" : " "}] ${inline(t.content ?? [])}` : block(t, indent))).join("\n");
    case "decisionList":
      return kids.map((d) => `${indent}- Decision: ${inline(d.content ?? [])}`).join("\n");
    case "codeBlock": {
      const lang = typeof n.attrs?.language === "string" ? n.attrs.language : "";
      return `\`\`\`${lang}\n${kids.map((t) => t.text ?? "").join("")}\n\`\`\``;
    }
    case "blockquote":
      return blocks(kids, "").replace(/^/gm, `${indent}> `);
    case "panel": {
      const type = typeof n.attrs?.panelType === "string" ? n.attrs.panelType : "info";
      return `${indent}> **${type[0]!.toUpperCase()}${type.slice(1)}:** ${blocks(kids, "").replace(/\n/g, `\n${indent}> `)}`;
    }
    case "expand":
    case "nestedExpand": {
      const title = typeof n.attrs?.title === "string" && n.attrs.title ? `**${n.attrs.title}**\n\n` : "";
      return title + blocks(kids, indent);
    }
    case "rule":
      return "---";
    case "table":
      return table(n);
    case "blockCard":
    case "embedCard":
      return typeof n.attrs?.url === "string" ? `${indent}<${n.attrs.url}>` : "";
    case "mediaSingle":
    case "mediaGroup":
    case "media":
      return "";
    default:
      // layoutSection, layoutColumn, bodiedExtension, doc...: their content, or their text.
      return kids.length ? (kids.some((k) => isInline(k)) ? indent + inline(kids) : blocks(kids, indent)) : "";
  }
}

function listItem(li: AdfNode, marker: string, indent: string): string {
  const [first, ...rest] = li.content ?? [];
  const head = first ? (first.type === "paragraph" ? inline(first.content ?? []) : block(first, "").trim()) : "";
  const nested = rest.map((r) => block(r, `${indent}  `)).filter((x) => x.trim());
  return [`${marker}${head}`, ...nested].join("\n");
}

function table(n: AdfNode): string {
  const rows = (n.content ?? []).map((r) => (r.content ?? []).map((c) => blocks(c.content ?? [], "").replace(/\n+/g, " ").replace(/\|/g, "\\|")));
  if (!rows.length) return "";
  const width = Math.max(...rows.map((r) => r.length));
  const line = (r: string[]) => `| ${Array.from({ length: width }, (_, i) => r[i] ?? "").join(" | ")} |`;
  return [line(rows[0]!), `|${" --- |".repeat(width)}`, ...rows.slice(1).map(line)].join("\n");
}

const INLINE = new Set(["text", "hardBreak", "mention", "emoji", "inlineCard", "status", "date", "placeholder", "inlineExtension"]);
const isInline = (n: AdfNode) => INLINE.has(n.type);

function inline(nodes: AdfNode[]): string {
  return nodes
    .map((n) => {
      switch (n.type) {
        case "text":
          return marked(n.text ?? "", n.marks ?? []);
        case "hardBreak":
          return "\n";
        case "mention":
          return String(n.attrs?.text ?? "");
        case "emoji":
          return String(n.attrs?.text ?? n.attrs?.shortName ?? "");
        case "inlineCard":
          return typeof n.attrs?.url === "string" ? `<${n.attrs.url}>` : "";
        case "status":
          return `[${String(n.attrs?.text ?? "")}]`;
        case "date": {
          const ms = Number(n.attrs?.timestamp);
          return Number.isFinite(ms) ? new Date(ms).toISOString().slice(0, 10) : "";
        }
        default:
          return n.text ?? (n.content ? inline(n.content) : "");
      }
    })
    .join("");
}

function marked(text: string, marks: NonNullable<AdfNode["marks"]>): string {
  let s = text;
  if (!s) return s;
  const has = (t: string) => marks.some((m) => m.type === t);
  if (has("code")) s = `\`${s}\``;
  if (has("strong")) s = `**${s}**`;
  if (has("em")) s = `*${s}*`;
  if (has("strike")) s = `~~${s}~~`;
  const link = marks.find((m) => m.type === "link")?.attrs?.href;
  if (typeof link === "string") s = `[${s}](${link})`;
  return s;
}
