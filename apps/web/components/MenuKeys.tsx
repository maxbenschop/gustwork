"use client";

import { useEffect } from "react";

const ITEMS = ":is(.menu-item, [role='menuitem'], [role='menuitemradio'], [role='menuitemcheckbox']):not([disabled]):not([aria-disabled='true'])";

/** A menu and its button are siblings (`.menu-wrap` > button + `[role=menu]`, or any wrapper shaped the same). */
const triggerOf = (menu: Element) => menu.parentElement?.querySelector<HTMLElement>(":scope > [aria-haspopup='menu']") ?? null;
const menuOf = (trigger: Element) => trigger.parentElement?.querySelector(":scope > [role='menu']") ?? null;
const itemsOf = (menu: Element) => [...menu.querySelectorAll<HTMLElement>(ITEMS)].filter((el) => el.offsetParent !== null);

/**
 * Keyboard behaviour for every `role="menu"` in the app (the WAI-ARIA menu pattern, as in Linear):
 * - Opening a menu from the keyboard (Enter, Space, or ↓ on its button) puts focus on the first item.
 * - ↑ ↓ move between items and wrap; Home and End jump; typing a letter jumps to the next item starting with it.
 * - Escape, Tab, or choosing an item closes the menu (each menu closes itself) and focus goes back to its
 *   button, so the keyboard never loses its place.
 * Menus are free to render however they like; this only needs the trigger and `[role=menu]` to be siblings.
 */
export function MenuKeys() {
  useEffect(() => {
    let typed = "";
    let typedAt = 0;

    const focusItem = (menu: Element, pick: (items: HTMLElement[], at: number) => number) => {
      const items = itemsOf(menu);
      if (!items.length) return;
      const at = items.indexOf(document.activeElement as HTMLElement);
      items[(pick(items, at) + items.length) % items.length]?.focus();
    };

    const onKey = (e: KeyboardEvent) => {
      if (e.metaKey || e.ctrlKey || e.altKey) return;
      const active = document.activeElement as HTMLElement | null;

      // ↓ / ↑ on a closed trigger opens its menu; on an open one, moves into it.
      if (active?.matches("[aria-haspopup='menu']") && (e.key === "ArrowDown" || e.key === "ArrowUp")) {
        e.preventDefault();
        if (active.getAttribute("aria-expanded") !== "true") active.click();
        const last = e.key === "ArrowUp";
        requestAnimationFrame(() => {
          const menu = menuOf(active);
          if (menu) focusItem(menu, (items) => (last ? items.length - 1 : 0));
        });
        return;
      }

      const menu = active?.closest("[role='menu']");
      if (!menu) return;
      const trigger = triggerOf(menu);
      if (e.key === "Escape" || e.key === "Enter" || e.key === " ") {
        // The menu closes itself (Escape, or the chosen item); focus goes back to its button unless the
        // item moved it somewhere on purpose (a dialog, a new page).
        requestAnimationFrame(() => {
          const gone = !menu.isConnected || trigger?.getAttribute("aria-expanded") !== "true";
          const lost = document.activeElement === document.body || document.activeElement === null || !document.activeElement.isConnected;
          if (gone && lost && trigger?.isConnected) trigger.focus({ preventScroll: true });
        });
        return;
      }
      if (e.key === "ArrowDown") focusItem(menu, (_, at) => at + 1);
      else if (e.key === "ArrowUp") focusItem(menu, (items, at) => (at === -1 ? items.length - 1 : at - 1));
      else if (e.key === "Home") focusItem(menu, () => 0);
      else if (e.key === "End") focusItem(menu, (items) => items.length - 1);
      else if (e.key === "Tab") {
        // Leave the menu as if it were closed: back to its button, then let Tab move on from there.
        trigger?.focus();
        trigger?.click();
        return;
      } else if (e.key.length === 1 && /\S/.test(e.key)) {
        typed = Date.now() - typedAt < 600 ? typed + e.key.toLowerCase() : e.key.toLowerCase();
        typedAt = Date.now();
        focusItem(menu, (items, at) => {
          for (let i = 1; i <= items.length; i++) {
            const j = (at + i) % items.length;
            if (items[j]!.textContent?.trim().toLowerCase().startsWith(typed)) return j;
          }
          return at;
        });
      } else return;
      e.preventDefault();
    };

    // Opened by keyboard (a click with no pointer: detail 0) → focus the first item.
    const onClick = (e: MouseEvent) => {
      const trigger = (e.target as Element | null)?.closest<HTMLElement>("[aria-haspopup='menu']");
      if (!trigger || e.detail !== 0) return;
      requestAnimationFrame(() => {
        if (trigger.getAttribute("aria-expanded") !== "true") return;
        const menu = menuOf(trigger);
        if (menu) focusItem(menu, () => 0);
      });
    };

    document.addEventListener("keydown", onKey);
    document.addEventListener("click", onClick, true);
    return () => {
      document.removeEventListener("keydown", onKey);
      document.removeEventListener("click", onClick, true);
    };
  }, []);
  return null;
}
