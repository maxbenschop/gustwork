"use client";

import { useEffect } from "react";
import { isTyping, singleKeysOn } from "@/lib/shortcuts";

/**
 * Inbox shortcuts: j / k move between items, Enter opens, e marks done, s snoozes.
 * Rows carry data-inbox-row; their buttons carry data-action. Ignored while typing and
 * when single-key shortcuts are off. Listed in lib/shortcuts.ts.
 */
export function InboxKeys() {
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.metaKey || e.ctrlKey || e.altKey || e.defaultPrevented || isTyping(e.target) || !singleKeysOn()) return;
      if (document.querySelector("dialog[open]")) return;
      const rows = [...document.querySelectorAll<HTMLElement>("[data-inbox-row]")];
      if (!rows.length) return;
      const current = rows.findIndex((r) => r.contains(document.activeElement));
      const focusRow = (i: number) => rows[Math.max(0, Math.min(rows.length - 1, i))]?.querySelector<HTMLElement>("a, [data-row-focus]")?.focus();
      if (e.key === "j") focusRow(current + 1);
      else if (e.key === "k") focusRow(current === -1 ? 0 : current - 1);
      else if ((e.key === "e" || e.key === "s") && current !== -1) {
        const button = rows[current]!.querySelector<HTMLButtonElement>(`[data-action="${e.key === "e" ? "done" : "snooze"}"]`);
        if (!button) return;
        const row = rows[current]!;
        button.click();
        // Keep the place: once this item leaves the list, focus whatever took its spot.
        const started = Date.now();
        const wait = setInterval(() => {
          if (row.isConnected && Date.now() - started < 3000) return;
          clearInterval(wait);
          const next = [...document.querySelectorAll<HTMLElement>("[data-inbox-row]")];
          next[Math.min(current, next.length - 1)]?.querySelector<HTMLElement>("a, [data-row-focus]")?.focus();
        }, 50);
      } else return;
      e.preventDefault();
    };
    document.addEventListener("keydown", onKey);
    return () => document.removeEventListener("keydown", onKey);
  }, []);
  return null;
}
