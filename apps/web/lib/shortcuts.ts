/**
 * Every keyboard shortcut in the app, in one place: the Keyboard shortcuts dialog
 * (components/ShortcutsDialog.tsx) lists these, and `<Kbd>` (components/Kbd.tsx) draws
 * their keys. Add a shortcut here when you add its handler, so people can find it.
 *
 * Key notation: `+` joins keys pressed together, a space separates keys pressed one
 * after the other, `|` separates alternatives. "mod" is ⌘ on Apple devices and Ctrl
 * elsewhere. Examples: "mod+k", "g h", "j|k", "alt+down".
 */

export type KeyStep = string[];
export type KeySequence = KeyStep[];

/** "mod+k" → [[["mod","k"]]]; "g h" → [[["g"],["h"]]]; "j|k" → [[["j"]],[["k"]]]. */
export function parseKeys(keys: string): KeySequence[] {
  return keys
    .split("|")
    .map((alt) => alt.trim())
    .filter(Boolean)
    .map((alt) =>
      alt
        .split(/\s+/)
        .map((step) => (step === "+" ? ["+"] : step.split("+").map((k) => k.toLowerCase())))
        .filter((step) => step.length > 0),
    );
}

const NAMED: Record<string, { apple: string; other: string; spoken: string }> = {
  mod: { apple: "⌘", other: "Ctrl", spoken: "Command" },
  ctrl: { apple: "⌃", other: "Ctrl", spoken: "Control" },
  alt: { apple: "⌥", other: "Alt", spoken: "Option" },
  shift: { apple: "⇧", other: "Shift", spoken: "Shift" },
  enter: { apple: "Enter", other: "Enter", spoken: "Enter" },
  esc: { apple: "Esc", other: "Esc", spoken: "Escape" },
  tab: { apple: "Tab", other: "Tab", spoken: "Tab" },
  space: { apple: "Space", other: "Space", spoken: "Space" },
  up: { apple: "↑", other: "↑", spoken: "Up arrow" },
  down: { apple: "↓", other: "↓", spoken: "Down arrow" },
  left: { apple: "←", other: "←", spoken: "Left arrow" },
  right: { apple: "→", other: "→", spoken: "Right arrow" },
  home: { apple: "Home", other: "Home", spoken: "Home" },
  end: { apple: "End", other: "End", spoken: "End" },
};

/** How a key is printed on its cap. Letters are capitals, as on a keyboard. */
export function keyCap(key: string, apple: boolean): string {
  const named = NAMED[key];
  if (named) return apple ? named.apple : named.other;
  return key.length === 1 ? key.toUpperCase() : key;
}

/** Whether a key looks different on Apple devices (so both versions are rendered). */
export const platformSpecific = (key: string) => {
  const named = NAMED[key];
  return !!named && named.apple !== named.other;
};

/** The keys in words, for screen readers and tooltips: "Command K", "G then H", "J or K". */
export function spokenKeys(keys: string, apple = true): string {
  return parseKeys(keys)
    .map((seq) =>
      seq
        .map((step) =>
          step
            .map((k) => {
              const named = NAMED[k];
              if (!named) return k.length === 1 ? k.toUpperCase() : k;
              return k === "mod" && !apple ? "Control" : k === "alt" && !apple ? "Alt" : named.spoken;
            })
            .join(" "),
        )
        .join(" then "),
    )
    .join(" or ");
}

/** The value for `aria-keyshortcuts` (WAI-ARIA names): "mod+k" → "Meta+K Control+K". */
export function ariaKeyShortcuts(keys: string): string {
  const ARIA: Record<string, string> = { alt: "Alt", shift: "Shift", ctrl: "Control", enter: "Enter", esc: "Escape", tab: "Tab", space: "Space", up: "ArrowUp", down: "ArrowDown", left: "ArrowLeft", right: "ArrowRight" };
  const out: string[] = [];
  for (const seq of parseKeys(keys)) {
    const step = (s: string[], mod: string) => s.map((k) => (k === "mod" ? mod : (ARIA[k] ?? (k.length === 1 ? k.toUpperCase() : k)))).join("+");
    const usesMod = seq.some((s) => s.includes("mod"));
    for (const mod of usesMod ? ["Meta", "Control"] : ["Meta"]) out.push(seq.map((s) => step(s, mod)).join(" "));
  }
  return [...new Set(out)].join(" ");
}

export interface Shortcut {
  keys: string;
  label: string;
  /** A single character key: switched off with the rest when someone turns single-key shortcuts off. */
  single?: boolean;
}

export interface ShortcutGroup {
  title: string;
  /** Pages this group belongs to; the dialog lists it first there. */
  paths?: RegExp;
  shortcuts: Shortcut[];
}

export const SHORTCUT_GROUPS: ShortcutGroup[] = [
  {
    title: "General",
    shortcuts: [
      { keys: "mod+k", label: "Search or jump to anything" },
      { keys: "/", label: "Search", single: true },
      { keys: "?", label: "Show keyboard shortcuts", single: true },
      { keys: "mod+shift+,", label: "Copy link to this page" },
      { keys: "esc", label: "Close a dialog or panel" },
    ],
  },
  {
    title: "Go to",
    shortcuts: [
      { keys: "g h", label: "Home", single: true },
      { keys: "g i", label: "Inbox", single: true },
      { keys: "g r", label: "Runs", single: true },
    ],
  },
  {
    title: "Lists",
    shortcuts: [
      { keys: "j|k", label: "Next or previous row", single: true },
      { keys: "down|up", label: "Next or previous row, once a row is highlighted" },
      { keys: "enter", label: "Open the row" },
      { keys: "esc", label: "Clear the highlighted row" },
    ],
  },
  {
    title: "Inbox",
    paths: /^\/inbox/,
    shortcuts: [
      { keys: "e", label: "Mark done", single: true },
      { keys: "s", label: "Snooze until your work day starts", single: true },
    ],
  },
  {
    title: "Reviews",
    paths: /^\/reviews/,
    shortcuts: [
      { keys: "o", label: "Open in GitHub", single: true },
      { keys: "a", label: "Assign to me", single: true },
      { keys: "s", label: "Snooze until tomorrow", single: true },
      { keys: "esc", label: "Close the panel" },
    ],
  },
  {
    title: "Menus",
    shortcuts: [
      { keys: "down|up", label: "Open a menu from its button, or move between items" },
      { keys: "home|end", label: "First or last item" },
      { keys: "a", label: "Type a letter to jump to the item starting with it" },
      { keys: "esc", label: "Close the menu and return to its button" },
    ],
  },
  {
    title: "Plans",
    paths: /^\/w\/[^/]+\/s\//,
    shortcuts: [
      { keys: "alt+down", label: "Next comment thread" },
      { keys: "[|]", label: "Previous or next change, when comparing versions" },
    ],
  },
];

/** Groups in display order: the current page's own groups first. */
export function groupsFor(path: string): { group: ShortcutGroup; here: boolean }[] {
  const all = SHORTCUT_GROUPS.map((group) => ({ group, here: !!group.paths?.test(path) }));
  return [...all.filter((g) => g.here), ...all.filter((g) => !g.here)];
}

/** Single-key shortcuts can be turned off (WCAG 2.1.4). The storage key predates the rename. */
const PREF = "gustwork.reviewShortcuts";
export const SINGLE_KEYS_EVENT = "gustwork:single-keys";

export function singleKeysOn(): boolean {
  try {
    return localStorage.getItem(PREF) !== "off";
  } catch {
    return true;
  }
}

export function setSingleKeys(on: boolean) {
  try {
    localStorage.setItem(PREF, on ? "on" : "off");
  } catch {}
  window.dispatchEvent(new Event(SINGLE_KEYS_EVENT));
}

/** True while someone is typing, so a letter must stay a letter. */
export function isTyping(target: EventTarget | null): boolean {
  return target instanceof HTMLElement && (target.isContentEditable || /^(INPUT|TEXTAREA|SELECT)$/.test(target.tagName) || !!target.closest("[contenteditable=''], [contenteditable='true']"));
}

/** Opens the Keyboard shortcuts dialog from anywhere (palette, sidebar, a page). */
export const OPEN_SHORTCUTS_EVENT = "gustwork:open-shortcuts";
export const openShortcuts = () => window.dispatchEvent(new Event(OPEN_SHORTCUTS_EVENT));
