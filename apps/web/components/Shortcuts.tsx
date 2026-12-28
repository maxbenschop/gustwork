"use client";

import { usePathname, useRouter } from "next/navigation";
import { useEffect } from "react";
import { isTyping, singleKeysOn } from "@/lib/shortcuts";
import { useToast } from "./Toast";

const GO: Record<string, string> = { h: "/", i: "/inbox", r: "/runs" };

/** Rows of a list: table rows on a page. Those with a link in them open something. */
const ROWS = ".page .table:not(.matrix):not(.skeleton-table) > tbody > tr";
const LAST_ROW = "gustwork.lastRow:";

/** The link a row opens (its marked one, else its first), or null for rows that open nothing and the Inbox (InboxKeys). */
function linkOf(row: Element): HTMLAnchorElement | null {
  if (row.closest(".inbox")) return null;
  return row.querySelector<HTMLAnchorElement>("a[data-row-link]") ?? row.querySelector<HTMLAnchorElement>("a[href]");
}
const rowOf = (el: Element | null) => (el instanceof Element ? el.closest<HTMLElement>(ROWS) : null);

/** One row is highlighted at a time, by the mouse or the keyboard: the row j / k / Enter act on. */
function highlight(row: HTMLElement | null) {
  for (const r of document.querySelectorAll("[data-hl]")) if (r !== row) r.removeAttribute("data-hl");
  row?.setAttribute("data-hl", "");
}

/**
 * App-wide shortcuts and list behaviour (listed in lib/shortcuts.ts), as in Linear:
 * - "g" then h / i / r goes to Home, Inbox or Runs.
 * - Lists: the mouse and the keyboard share one highlighted row. j / k (or ↓ / ↑ once a row has focus)
 *   move it and focus the row's link, so Enter opens it; hovering a row moves the highlight there, and
 *   j / k carry on from it. Escape clears it.
 * - Coming back to a list (Back) highlights the row you opened, so you keep your place.
 * - ⌘⇧, (Ctrl+Shift+, elsewhere) copies the link to the current page.
 * Single-key shortcuts stop when someone turns them off.
 */
export function Shortcuts() {
  const router = useRouter();
  const path = usePathname();
  const toast = useToast();

  useEffect(() => {
    let g = 0;
    const rows = () => [...document.querySelectorAll<HTMLElement>(ROWS)].filter((r) => linkOf(r) && r.offsetParent !== null);

    const move = (dir: 1 | -1) => {
      const list = rows();
      if (!list.length) return false;
      // The highlighted row is the cursor, wherever focus is: hover a row, then j carries on from there.
      const current = document.querySelector<HTMLElement>(`${ROWS}[data-hl]`) ?? rowOf(document.activeElement);
      const at = current ? list.indexOf(current) : -1;
      const next = list[at === -1 ? (dir === 1 ? 0 : list.length - 1) : Math.min(list.length - 1, Math.max(0, at + dir))]!;
      highlight(next);
      linkOf(next)!.focus({ preventScroll: true });
      next.scrollIntoView({ block: "nearest" });
      return true;
    };

    const onKey = (e: KeyboardEvent) => {
      if ((e.metaKey || e.ctrlKey) && e.shiftKey && e.code === "Comma") {
        e.preventDefault();
        void navigator.clipboard?.writeText(window.location.href).then(() => toast("Link copied"));
        return;
      }
      if (e.metaKey || e.ctrlKey || e.altKey || e.defaultPrevented || isTyping(e.target)) return;
      if (document.querySelector("dialog[open]") || (document.activeElement as Element | null)?.closest("[role='menu']")) return;

      // Arrows move through a list only once a row has focus; otherwise they scroll the page.
      if ((e.key === "ArrowDown" || e.key === "ArrowUp") && rowOf(document.activeElement)) {
        if (move(e.key === "ArrowDown" ? 1 : -1)) e.preventDefault();
        return;
      }
      if (e.key === "Escape" && document.querySelector("[data-hl]")) {
        highlight(null);
        if (rowOf(document.activeElement)) (document.activeElement as HTMLElement).blur();
        return;
      }
      if (!singleKeysOn()) return;
      if (e.key === "g") {
        g = Date.now();
        return;
      }
      const to = GO[e.key];
      if (to && Date.now() - g < 1000) {
        g = 0;
        e.preventDefault();
        router.push(to);
        return;
      }
      if ((e.key === "j" || e.key === "k") && move(e.key === "j" ? 1 : -1)) e.preventDefault();
    };

    // Hover moves the highlight. Scrolling under a still pointer is not a hover (no movement).
    let lastX = -1;
    let lastY = -1;
    const onMove = (e: PointerEvent) => {
      if (e.pointerType !== "mouse" || (e.clientX === lastX && e.clientY === lastY)) return;
      lastX = e.clientX;
      lastY = e.clientY;
      const row = rowOf(e.target as Element);
      if (row && linkOf(row)) highlight(row);
      else if (!row && !rowOf(document.activeElement)) highlight(null);
    };
    const onFocus = (e: FocusEvent) => {
      const row = rowOf(e.target as Element);
      if (row && linkOf(row)) highlight(row);
    };
    // Remember the row someone opens, to find it again on the way back.
    const onClick = (e: MouseEvent) => {
      const row = rowOf(e.target as Element);
      const link = row && linkOf(row);
      if (link) {
        try {
          sessionStorage.setItem(LAST_ROW + location.pathname + location.search, link.getAttribute("href") ?? "");
        } catch {}
      }
    };

    document.addEventListener("keydown", onKey);
    document.addEventListener("pointermove", onMove);
    document.addEventListener("focusin", onFocus);
    document.addEventListener("click", onClick, true);
    return () => {
      document.removeEventListener("keydown", onKey);
      document.removeEventListener("pointermove", onMove);
      document.removeEventListener("focusin", onFocus);
      document.removeEventListener("click", onClick, true);
    };
  }, [router, toast]);

  // Back on a list: highlight (and focus) the row that was opened from it.
  useEffect(() => {
    let href: string | null = null;
    try {
      href = sessionStorage.getItem(LAST_ROW + location.pathname + location.search);
    } catch {}
    if (!href) return;
    const nav = performance.getEntriesByType("navigation")[0] as PerformanceNavigationTiming | undefined;
    // Only when arriving by Back/Forward: a fresh visit starts with nothing highlighted, as in Linear.
    if (!restoring.current && nav?.type !== "back_forward") return;
    restoring.current = false;
    const id = requestAnimationFrame(() => {
      const link = [...document.querySelectorAll<HTMLAnchorElement>("a[href]")].find((a) => a.getAttribute("href") === href && rowOf(a));
      const row = link && rowOf(link);
      if (!row) return;
      highlight(row);
      link.focus({ preventScroll: true });
    });
    return () => cancelAnimationFrame(id);
  }, [path]);

  return null;
}

/** Set by popstate (Back/Forward inside the app), read when the next page mounts. */
const restoring = { current: false };
if (typeof window !== "undefined") window.addEventListener("popstate", () => (restoring.current = true));
