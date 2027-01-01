import type { AgentActivity } from "@gustwork/core";
import { ChevronRight, FileSearch, FileText, Globe, PencilLine, ShieldX, SquareTerminal, Wrench, type LucideIcon } from "lucide-react";
import { Markdown } from "@/components/Markdown";
import { BLOCKED_TOOL, CODE_TOOL_PREFIX } from "@/lib/trail";

type ToolKind = "read" | "search" | "code" | "bash" | "edit" | "web" | "mcp" | "blocked" | "other";

const TOOL: Record<ToolKind, { done: string; doing: string; icon: LucideIcon }> = {
  read: { done: "Read files", doing: "Reading files", icon: FileText },
  search: { done: "Searched the code", doing: "Searching the code", icon: FileSearch },
  code: { done: "Searched code across repositories", doing: "Searching code across repositories", icon: FileSearch },
  bash: { done: "Ran commands", doing: "Running commands", icon: SquareTerminal },
  edit: { done: "Edited files", doing: "Editing files", icon: PencilLine },
  web: { done: "Browsed the web", doing: "Browsing the web", icon: Globe },
  mcp: { done: "Used tools", doing: "Using tools", icon: Wrench },
  blocked: { done: "Blocked requests", doing: "Blocked requests", icon: ShieldX },
  other: { done: "Used tools", doing: "Using tools", icon: Wrench },
};

function kindOf(tool: string): ToolKind {
  if (tool === BLOCKED_TOOL) return "blocked";
  if (tool.startsWith(CODE_TOOL_PREFIX)) return "code";
  const t = tool.toLowerCase();
  if (t.startsWith("mcp")) return "mcp";
  if (["read", "notebookread", "view"].includes(t)) return "read";
  if (["grep", "glob", "ls", "search"].includes(t)) return "search";
  if (["bash", "shell"].includes(t)) return "bash";
  if (["edit", "write", "multiedit", "notebookedit"].includes(t)) return "edit";
  if (["webfetch", "websearch"].includes(t)) return "web";
  return "other";
}

const mcpName = (tool: string) => tool.replace(/^mcp(__|:)/, "").replace(/__/g, ":");

type Item = { tool: string; target?: string; links?: { label: string; url: string }[] };
type Segment = { type: "text"; text: string } | { type: "tools"; items: Item[] };

function segments(acts: AgentActivity[]): Segment[] {
  const out: Segment[] = [];
  for (const a of acts) {
    const last = out.at(-1);
    if (a.kind === "text") out.push({ type: "text", text: a.text });
    else if (last?.type === "tools" && kindOf(last.items[0]!.tool) === kindOf(a.tool)) last.items.push({ tool: a.tool, target: a.target, links: a.links });
    else out.push({ type: "tools", items: [{ tool: a.tool, target: a.target, links: a.links }] });
  }
  return out;
}

/** The agent's narration and tool calls, as in Orbit: prose, then collapsible "Read files" rows. */
export function ActivityTrail({ activities, live }: { activities: AgentActivity[]; live: boolean }) {
  const segs = segments(activities);
  return (
    <div className="trail">
      {segs.map((seg, i) => {
        if (seg.type === "text") {
          return (
            <div key={i} className="trail-text prose">
              <Markdown>{seg.text}</Markdown>
            </div>
          );
        }
        const k = kindOf(seg.items[0]!.tool);
        const isLast = i === segs.length - 1;
        const meta = TOOL[k];
        const Icon = meta.icon;
        const label =
          k === "mcp" ? `Tools: ${[...new Set(seg.items.map((t) => mcpName(t.tool)))].join(", ")}` : live && isLast ? meta.doing : meta.done;
        return (
          <details key={i} className="trail-tools">
            <summary>
              <Icon size={15} strokeWidth={2} />
              <span>{label}</span>
              <ChevronRight size={14} className="trail-chev" />
            </summary>
            <ul>
              {seg.items.map((t, j) =>
                k === "code" ? (
                  <li key={j}>
                    <CodeResult item={t} />
                  </li>
                ) : (
                <li key={j}>
                  <span className="muted">{t.tool === BLOCKED_TOOL ? "Not on the allowed hosts:" : t.tool.startsWith("mcp") ? mcpName(t.tool) : t.tool}</span> <code>{t.target ?? ""}</code>
                </li>
                ),
              )}
            </ul>
          </details>
        );
      })}
    </div>
  );
}

/** "Searched code: `PayoutIntent` in 4 repos", with the files it found on GitHub. Text only: the query came from the agent. */
function CodeResult({ item }: { item: Item }) {
  const parts = (item.target ?? "").split("`");
  const links = (item.links ?? []).filter((l) => /^https?:\/\//.test(l.url));
  return (
    <>
      <span>{parts.map((p, i) => (i % 2 ? <code key={i}>{p}</code> : <span key={i}>{p}</span>))}</span>
      {links.length > 0 && (
        <ul className="trail-links">
          {links.map((l, i) => (
            <li key={i}>
              <a href={l.url} target="_blank" rel="noreferrer" className="code">
                {l.label}
              </a>
            </li>
          ))}
        </ul>
      )}
    </>
  );
}
