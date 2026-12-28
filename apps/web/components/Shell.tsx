"use client";

import { Menu } from "lucide-react";
import { usePathname } from "next/navigation";
import { Suspense, useCallback, useEffect, useRef, useState } from "react";
import { CommandPalette } from "./CommandPalette";
import { singleKeysOn } from "@/lib/shortcuts";
import { SearchField, SearchForm } from "./SearchField";
import { ShortcutsDialog } from "./ShortcutsDialog";
import { Sidebar, type SidebarData } from "./Sidebar";

const PHONE = "(max-width: 900px)";
const FOCUSABLE = 'a[href], button:not([disabled]), input:not([disabled]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"])';

const typing = (el: Element | null) => !!el && (el.matches("input, textarea, select, [contenteditable=''], [contenteditable='true']") || !!el.closest("[contenteditable='true']"));

/**
 * The app shell: the sidebar on the app frame and the page in a raised panel.
 * The top bar only exists on phones, where the sidebar is a drawer behind its menu button
 * (focus stays inside it, Escape closes it, following a link closes it).
 * Keyboard: "/" focuses search, Cmd/Ctrl+K opens the command palette.
 */
export function Shell({ sidebar, canStartSessions, children }: { sidebar: SidebarData; canStartSessions: boolean; children: React.ReactNode }) {
  const [drawer, setDrawer] = useState(false);
  const [palette, setPalette] = useState(false);
  const menuButton = useRef<HTMLButtonElement>(null);
  const search = useRef<HTMLInputElement>(null);
  const path = usePathname();

  const closeDrawer = useCallback((refocus = true) => {
    setDrawer(false);
    if (refocus) menuButton.current?.focus();
  }, []);

  // Close the drawer on navigation, and when the window grows past phone width.
  useEffect(() => setDrawer(false), [path]);
  useEffect(() => {
    const mq = window.matchMedia(PHONE);
    const onChange = () => !mq.matches && setDrawer(false);
    mq.addEventListener("change", onChange);
    return () => mq.removeEventListener("change", onChange);
  }, []);

  // While the drawer is open: focus its first control, keep Tab inside it, Escape closes it.
  useEffect(() => {
    if (!drawer) return;
    const aside = document.getElementById("sidebar");
    aside?.querySelector<HTMLElement>(FOCUSABLE)?.focus();
    const prevOverflow = document.body.style.overflow;
    document.body.style.overflow = "hidden";
    const onKey = (e: KeyboardEvent) => {
      if (document.querySelector("dialog[open]")) return; // a dialog on top handles its own keys
      if (e.key === "Escape") {
        e.preventDefault();
        closeDrawer();
      } else if (e.key === "Tab" && aside) {
        const all = [...aside.querySelectorAll<HTMLElement>(FOCUSABLE)].filter((el) => el.offsetParent !== null);
        if (!all.length) return;
        const firstEl = all[0]!;
        const lastEl = all[all.length - 1]!;
        if (e.shiftKey && (document.activeElement === firstEl || !aside.contains(document.activeElement))) {
          e.preventDefault();
          lastEl.focus();
        } else if (!e.shiftKey && (document.activeElement === lastEl || !aside.contains(document.activeElement))) {
          e.preventDefault();
          firstEl.focus();
        }
      }
    };
    document.addEventListener("keydown", onKey);
    return () => {
      document.removeEventListener("keydown", onKey);
      document.body.style.overflow = prevOverflow;
    };
  }, [drawer, closeDrawer]);

  // Global shortcuts. (Shortcuts.tsx handles "g h" and j/k.)
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if ((e.metaKey || e.ctrlKey) && !e.altKey && !e.shiftKey && e.key.toLowerCase() === "k") {
        e.preventDefault();
        setPalette((p) => !p);
        return;
      }
      if (e.key === "/" && !e.metaKey && !e.ctrlKey && !e.altKey && singleKeysOn() && !typing(document.activeElement) && !document.querySelector("dialog[open]")) {
        e.preventDefault();
        // On phones the top bar has a search field; on desktop search lives in the palette.
        if (search.current && search.current.offsetParent !== null) {
          search.current.focus();
          search.current.select();
        } else setPalette(true);
      }
    };
    document.addEventListener("keydown", onKey);
    return () => document.removeEventListener("keydown", onKey);
  }, []);

  return (
    <div className="app">
      <Sidebar data={sidebar} id="sidebar" open={drawer} onClose={() => closeDrawer(false)} onSearch={() => setPalette(true)} />
      {drawer && <div className="drawer-backdrop" aria-hidden onClick={() => closeDrawer()} />}
      <div className="main" inert={drawer || undefined}>
        <header className="topbar">
          <button
            ref={menuButton}
            type="button"
            className="btn btn-ghost btn-icon menu-button"
            aria-label="Open navigation"
            aria-expanded={drawer}
            aria-controls="sidebar"
            onClick={() => setDrawer(true)}
          >
            <Menu size={18} />
          </button>
          <Suspense fallback={<SearchForm />}>
            <SearchField inputRef={search} />
          </Suspense>
        </header>
        {children}
      </div>
      <ShortcutsDialog />
      <CommandPalette open={palette} onClose={() => setPalette(false)} workspaces={sidebar.workspaces.map((w) => ({ id: w.id, name: w.name }))} canManageWorkspaces={sidebar.canManageWorkspaces} canStartSessions={canStartSessions} canViewAuditLog={sidebar.account.canViewAuditLog} />
    </div>
  );
}
