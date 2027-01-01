import ReactMarkdown, { type Components } from "react-markdown";
import remarkGfm from "remark-gfm";
import { MarkdownLink } from "./SourceIcon";

/**
 * Markdown from agents, plans and reviews, as code hosts show it: tables, task lists, strikethrough and bare
 * links included. Everything that shows Markdown uses this, so it reads the same everywhere. Raw HTML in it stays text.
 */
export function Markdown({ children, components }: { children: string; components?: Components }) {
  return (
    <ReactMarkdown remarkPlugins={PLUGINS} components={components ? { ...COMPONENTS, ...components } : COMPONENTS}>
      {children}
    </ReactMarkdown>
  );
}

// One "~" means "about" in agents' prose ("~5 min"); only "~~" strikes through.
const PLUGINS: React.ComponentProps<typeof ReactMarkdown>["remarkPlugins"] = [[remarkGfm, { singleTilde: false }]];

const COMPONENTS: Components = {
  a: MarkdownLink,
  // A wide table scrolls in its own frame, by keyboard too, and never widens the page.
  table: ({ children }) => (
    <div className="table-scroll" role="group" aria-label="Table" tabIndex={0}>
      <table>{children}</table>
    </div>
  ),
  input: ({ checked }) => <input type="checkbox" checked={!!checked} disabled readOnly aria-label={checked ? "Done" : "Not done"} />,
};
