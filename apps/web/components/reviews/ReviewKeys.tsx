"use client";

import { useEffect } from "react";
import { isTyping, singleKeysOn } from "@/lib/shortcuts";

const RETURN = "gustwork.reviewReturn";

const rowLinks = () => [...document.querySelectorAll<HTMLAnchorElement>("a[data-review-link]")];
const click = (selector: string) => document.querySelector<HTMLElement>(selector)?.click();

/**
 * Keyboard support for the review inbox (listed in lib/shortcuts.ts). Single-key
 * shortcuts follow the app-wide switch in the Keyboard shortcuts dialog (WCAG 2.1.4).
 * Focus moves to the panel when it opens and back to its row when it closes.
 */
export function ReviewKeys({ openId }: { openId: string | null }) {
  useEffect(() => {
    if (openId) {
      try {
        sessionStorage.setItem(RETURN, openId);
      } catch {}
      document.getElementById("review-panel-title")?.focus();
      return;
    }
    let back: string | null = null;
    try {
      back = sessionStorage.getItem(RETURN);
      sessionStorage.removeItem(RETURN);
    } catch {}
    if (back) document.querySelector<HTMLElement>(`a[data-review-link="${CSS.escape(back)}"]`)?.focus();
  }, [openId]);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.metaKey || e.ctrlKey || e.altKey || e.defaultPrevented || isTyping(e.target)) return;
      if (document.querySelector("dialog[open]")) return;
      // Escape isn't a character key, so it keeps working with single-key shortcuts off.
      if (e.key !== "Escape" && !singleKeysOn()) return;
      const links = rowLinks();
      const current = links.findIndex((l) => l === document.activeElement || l.closest("tr")?.contains(document.activeElement));
      switch (e.key) {
        case "j":
        case "k": {
          if (!links.length) return;
          e.preventDefault();
          const start = current === -1 ? links.findIndex((l) => l.closest("tr")?.getAttribute("aria-selected") === "true") : current;
          const next = start === -1 ? 0 : Math.min(links.length - 1, Math.max(0, start + (e.key === "j" ? 1 : -1)));
          links[next]!.focus();
          return;
        }
        case "o": {
          const url = current !== -1 ? links[current]!.closest("tr")?.dataset.url : document.querySelector<HTMLAnchorElement>('[data-shortcut="open"]')?.href;
          if (url) {
            e.preventDefault();
            window.open(url, "_blank", "noopener,noreferrer");
          }
          return;
        }
        case "a":
          e.preventDefault();
          return click('[data-shortcut="assign"]');
        case "s":
          e.preventDefault();
          return click('[data-shortcut="snooze"]');
        case "Escape":
          return click('[data-shortcut="close"]');
      }
    };
    document.addEventListener("keydown", onKey);
    return () => document.removeEventListener("keydown", onKey);
  }, []);
  return null;
}
