"use client";

import { ArrowRight, FileText, FolderGit2, Keyboard, MessagesSquare, PlaySquare, Plus, Search, Settings, SquarePen } from "lucide-react";
import { usePathname, useRouter } from "next/navigation";
import { useEffect, useId, useMemo, useRef, useState } from "react";
import { ADMIN_PAGES } from "@/lib/admin-nav";
import { openShortcuts } from "@/lib/shortcuts";
import { Kbd } from "./Kbd";

type Kind = "action" | "workspace" | "session" | "plan" | "run" | "search";
interface Item {
  id: string;
  kind: Kind;
  title: string;
  detail?: string;
  href: string;
  /** Runs instead of navigating to href. */
  run?: () => void;
}

const KIND_LABEL: Record<Kind, string> = { action: "Action", workspace: "Workspace", session: "Session", plan: "Plan", run: "Run", search: "Search" };
const ICONS: Record<Kind, typeof Search> = { action: ArrowRight, workspace: FolderGit2, session: MessagesSquare, plan: FileText, run: PlaySquare, search: Search };

const matches = (q: string, ...texts: (string | undefined)[]) => !q || texts.some((t) => t?.toLowerCase().includes(q.toLowerCase()));

/**
 * Cmd/Ctrl+K: jump to a workspace, session, plan or run by title, or run an action.
 * A combobox (the input) controlling a listbox; arrow keys move, Enter opens, Escape closes.
 */
export function CommandPalette({
  open,
  onClose,
  workspaces,
  canManageWorkspaces,
  canStartSessions,
  canViewAuditLog,
}: {
  open: boolean;
  onClose: () => void;
  workspaces: { id: string; name: string }[];
  canManageWorkspaces: boolean;
  canStartSessions: boolean;
  /** Lists "Go to Audit log", as the sidebar does. */
  canViewAuditLog: boolean;
}) {
  const ref = useRef<HTMLDialogElement>(null);
  const input = useRef<HTMLInputElement>(null);
  const router = useRouter();
  const path = usePathname();
  const [q, setQ] = useState("");
  const [remote, setRemote] = useState<Item[]>([]);
  const [loading, setLoading] = useState(false);
  const [active, setActive] = useState(0);
  const listId = useId();
  const optId = (i: number) => `${listId}-opt-${i}`;

  useEffect(() => {
    const d = ref.current;
    if (!d) return;
    if (open && !d.open) {
      setQ("");
      setRemote([]);
      setActive(0);
      d.showModal();
      requestAnimationFrame(() => input.current?.focus());
    } else if (!open && d.open) d.close();
  }, [open]);

  // Titles from the server, a moment after typing stops.
  const term = q.trim();
  useEffect(() => {
    if (!open || !term) {
      setRemote([]);
      setLoading(false);
      return;
    }
    const ctl = new AbortController();
    setLoading(true);
    const t = setTimeout(async () => {
      try {
        const res = await fetch(`/search/palette?q=${encodeURIComponent(term)}`, { signal: ctl.signal });
        const body = res.ok ? ((await res.json()) as { results: Omit<Item, "id">[] }) : { results: [] };
        setRemote(body.results.map((r, i) => ({ ...r, id: `r-${i}-${r.href}` })));
      } catch {
        if (!ctl.signal.aborted) setRemote([]);
      } finally {
        if (!ctl.signal.aborted) setLoading(false);
      }
    }, 120);
    return () => {
      clearTimeout(t);
      ctl.abort();
    };
  }, [term, open]);

  const current = path.match(/^\/w\/([^/]+)/)?.[1];
  const currentWs = workspaces.find((w) => w.id === current);
  const items = useMemo(() => {
    const target = currentWs ?? workspaces[0];
    const actions: Item[] = [
      ...(canStartSessions && target ? [{ id: "a-new-session", kind: "action" as const, title: "New session", detail: target.name, href: `/w/${target.id}/new` }] : []),
      ...(canManageWorkspaces ? [{ id: "a-new-ws", kind: "action" as const, title: "New workspace", href: `/?new=workspace&t=${Date.now()}` }] : []),
      { id: "a-home", kind: "action", title: "Go to Home", href: "/" },
      { id: "a-inbox", kind: "action", title: "Go to Inbox", href: "/inbox" },
      { id: "a-runs", kind: "action", title: "Go to Runs", href: "/runs" },
      { id: "a-reviews", kind: "action", title: "Go to Reviews", href: "/reviews" },
      ...(currentWs && canManageWorkspaces ? [{ id: "a-ws-settings", kind: "action" as const, title: "Go to workspace settings", detail: currentWs.name, href: `/w/${currentWs.id}?tab=settings` }] : []),
      // Every admin page, also the ones the sidebar keeps under "Advanced" (gustwork#198).
      ...ADMIN_PAGES.filter((p) => p.key !== "audit" || canViewAuditLog).map((p): Item => ({ id: `a-admin-${p.key}`, kind: "action", title: `Go to ${p.label}`, detail: "Admin", href: p.href })),
      { id: "a-settings-notifications", kind: "action", title: "Go to Notification settings", href: "/account/notifications" },
      { id: "a-shortcuts", kind: "action", title: "Keyboard shortcuts", detail: "Help", href: "#", run: openShortcuts },
    ];
    const local = term ? [] : workspaces.slice(0, 8).map((w): Item => ({ id: `w-${w.id}`, kind: "workspace", title: w.name, href: `/w/${w.id}` }));
    const search: Item[] = term ? [{ id: "a-search", kind: "search", title: `Search for "${term}"`, detail: "Also searches messages and plan text", href: `/search?q=${encodeURIComponent(term)}` }] : [];
    return [...actions.filter((a) => matches(term, a.title, a.detail)), ...local, ...remote, ...search];
    // Date.now() in the New workspace href only needs to change when the palette opens.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [term, remote, workspaces, currentWs, canManageWorkspaces, canStartSessions, canViewAuditLog, open]);

  useEffect(() => setActive(0), [term, remote]);
  useEffect(() => {
    document.getElementById(optId(active))?.scrollIntoView({ block: "nearest" });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [active]);

  const choose = (item: Item | undefined) => {
    if (!item) return;
    onClose();
    if (item.run) item.run();
    else router.push(item.href);
  };

  return (
    <dialog
      ref={ref}
      className="dialog palette"
      aria-label="Command palette"
      onClose={onClose}
      onMouseDown={(e) => {
        if (e.target === ref.current) onClose();
      }}
    >
      <div className="palette-input">
        <Search size={16} aria-hidden />
        <input
          ref={input}
          role="combobox"
          aria-expanded="true"
          aria-controls={listId}
          aria-autocomplete="list"
          aria-activedescendant={items[active] ? optId(active) : undefined}
          aria-label="Search or jump to"
          placeholder="Jump to a workspace, session, plan or run…"
          value={q}
          autoComplete="off"
          spellCheck={false}
          onChange={(e) => setQ(e.target.value)}
          onKeyDown={(e) => {
            const n = items.length;
            if (e.key === "ArrowDown") setActive((a) => (n ? (a + 1) % n : 0));
            else if (e.key === "ArrowUp") setActive((a) => (n ? (a - 1 + n) % n : 0));
            else if (e.key === "Home" && e.ctrlKey) setActive(0);
            else if (e.key === "End" && e.ctrlKey) setActive(Math.max(0, n - 1));
            else if (e.key === "Enter") choose(items[active]);
            else return;
            e.preventDefault();
          }}
        />
        <Kbd keys="esc" decorative />
      </div>
      <ul className="palette-list" id={listId} role="listbox" aria-label="Results">
        {items.map((item, i) => {
          const Icon = item.id === "a-new-session" ? SquarePen : item.id === "a-new-ws" ? Plus : item.id === "a-shortcuts" ? Keyboard : item.id.includes("settings") || item.id.startsWith("a-admin-") ? Settings : ICONS[item.kind];
          return (
            <li
              key={item.id}
              id={optId(i)}
              role="option"
              aria-selected={i === active}
              className="palette-item"
              onMouseMove={() => i !== active && setActive(i)}
              onMouseDown={(e) => e.preventDefault()}
              onClick={() => choose(item)}
            >
              <Icon size={15} aria-hidden />
              <span className="grow truncate">
                {item.title}
                {item.detail && <span className="palette-detail">{item.detail}</span>}
              </span>
              <span className="palette-kind">{KIND_LABEL[item.kind]}</span>
            </li>
          );
        })}
      </ul>
      <p className="palette-status" role="status" aria-live="polite">
        {loading ? "Searching…" : term && remote.length === 0 ? `No workspaces, sessions, plans or runs match "${term}".` : ""}
      </p>
      <div className="palette-foot" aria-hidden>
        <span>
          <Kbd keys="up|down" decorative /> to move
        </span>
        <span>
          <Kbd keys="enter" decorative /> to open
        </span>
        <span>
          <Kbd keys="esc" decorative /> to close
        </span>
      </div>
    </dialog>
  );
}
