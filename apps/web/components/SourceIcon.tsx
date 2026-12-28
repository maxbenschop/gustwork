import { DOC_SOURCE_LABELS, type DocSourceKind } from "@gustwork/core/docs";

/** A small mark for where a doc lives. Letters, not logos: they stay legible at 14px and in both themes. */
const MARKS: Record<DocSourceKind, { letter: string; bg: string; fg: string }> = {
  github: { letter: "G", bg: "#24292f", fg: "#fff" }, // design-allow: third-party brand colour
  notion: { letter: "N", bg: "#fff", fg: "#111" }, // design-allow: third-party brand colour
  confluence: { letter: "C", bg: "#1868db", fg: "#fff" }, // design-allow: third-party brand colour
  gdrive: { letter: "D", bg: "#1e8e3e", fg: "#fff" }, // design-allow: third-party brand colour
};

export function SourceIcon({ kind, size = 14 }: { kind: DocSourceKind; size?: number }) {
  const m = MARKS[kind];
  return (
    <span
      role="img"
      aria-label={DOC_SOURCE_LABELS[kind]}
      title={DOC_SOURCE_LABELS[kind]}
      style={{
        display: "inline-grid",
        placeItems: "center",
        width: size,
        height: size,
        flex: "none",
        borderRadius: 3,
        background: m.bg,
        color: m.fg,
        boxShadow: "0 0 0 1px rgb(0 0 0 / 0.15)", // design-allow: neutral edge for third-party tiles in both themes
        fontSize: Math.round(size * 0.68),
        fontWeight: 700,
        lineHeight: 1,
        verticalAlign: "-0.15em",
      }}
    >
      {m.letter}
    </span>
  );
}

/**
 * Which docs source a cited link points at, if any: Notion pages, Confluence pages, Google
 * Docs and Drive files, and docs files (Markdown, text) on GitHub. Code links get no mark.
 */
export function docKindOfUrl(href: string | undefined): DocSourceKind | null {
  if (!href) return null;
  let u: URL;
  try {
    u = new URL(href);
  } catch {
    return null;
  }
  if (u.protocol !== "https:" && u.protocol !== "http:") return null;
  const host = u.hostname.toLowerCase();
  if (host === "notion.so" || host.endsWith(".notion.so") || host.endsWith(".notion.site")) return "notion";
  if (host.endsWith(".atlassian.net") && u.pathname.startsWith("/wiki/")) return "confluence";
  if (host === "docs.google.com" || host === "drive.google.com") return "gdrive";
  if (host === "github.com" && /\/blob\/.+\.(md|mdx|markdown|txt|rst|adoc)$/i.test(u.pathname)) return "github";
  return null;
}

/** A Markdown link (react-markdown's `a`) that shows where a cited doc lives and opens in a new tab. */
export function MarkdownLink({ href, children, node: _node, ...rest }: React.AnchorHTMLAttributes<HTMLAnchorElement> & { node?: unknown }) {
  const kind = docKindOfUrl(href);
  if (!kind) return <a href={href} {...rest}>{children}</a>;
  return (
    <a href={href} target="_blank" rel="noreferrer" {...rest}>
      <SourceIcon kind={kind} size={13} /> {children}
    </a>
  );
}
