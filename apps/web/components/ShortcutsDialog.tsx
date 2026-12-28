"use client";

import { X } from "lucide-react";
import { usePathname } from "next/navigation";
import { useEffect, useId, useRef, useState } from "react";
import { groupsFor, isTyping, OPEN_SHORTCUTS_EVENT, setSingleKeys, SINGLE_KEYS_EVENT, singleKeysOn } from "@/lib/shortcuts";
import { useHostTerms } from "./HostTerms";
import { Kbd } from "./Kbd";

/**
 * The one list of keyboard shortcuts, from lib/shortcuts.ts. Opens with "?" anywhere
 * (unless single-key shortcuts are off), from the command palette, and from the sidebar.
 * The current page's own shortcuts come first. Holds the switch that turns every
 * single-key shortcut off (WCAG 2.1.4).
 */
export function ShortcutsDialog() {
  const host = useHostTerms().name;
  const ref = useRef<HTMLDialogElement>(null);
  const path = usePathname();
  const [on, setOn] = useState(true);
  const titleId = useId();
  const switchId = useId();

  useEffect(() => {
    setOn(singleKeysOn());
    const sync = () => setOn(singleKeysOn());
    const open = () => {
      const d = ref.current;
      if (d && !d.open) d.showModal();
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== "?" || e.metaKey || e.ctrlKey || e.altKey || e.defaultPrevented || isTyping(e.target)) return;
      if (!singleKeysOn()) return;
      const d = ref.current;
      if (!d) return;
      if (d.open) d.close();
      else if (!document.querySelector("dialog[open]")) d.showModal();
      else return;
      e.preventDefault();
    };
    window.addEventListener(OPEN_SHORTCUTS_EVENT, open);
    window.addEventListener(SINGLE_KEYS_EVENT, sync);
    document.addEventListener("keydown", onKey);
    return () => {
      window.removeEventListener(OPEN_SHORTCUTS_EVENT, open);
      window.removeEventListener(SINGLE_KEYS_EVENT, sync);
      document.removeEventListener("keydown", onKey);
    };
  }, []);

  const groups = groupsFor(path);

  return (
    <dialog
      ref={ref}
      className="dialog shortcuts-dialog"
      aria-labelledby={titleId}
      onMouseDown={(e) => {
        if (e.target === ref.current) ref.current.close();
      }}
    >
      <div className="dialog-head">
        <h2 id={titleId} className="dialog-title">
          Keyboard shortcuts
        </h2>
        <button type="button" className="btn btn-ghost btn-icon" aria-label="Close" onClick={() => ref.current?.close()}>
          <X size={16} />
        </button>
      </div>
      {/* Focus lands on the list (not the close button), so arrow keys scroll it. */}
      <div className="shortcuts-body" tabIndex={-1} autoFocus>
        <div className="shortcuts-grid">
          {groups.map(({ group, here }) => (
            <section key={group.title} className="shortcut-group" aria-label={group.title}>
              <h3 className="shortcut-group-title">
                {group.title}
                {here && <span className="shortcut-here">This page</span>}
              </h3>
              <ul className="shortcut-list">
                {group.shortcuts.map((s) => (
                  <li key={s.keys + s.label} className="shortcut-row" data-off={s.single && !on ? "" : undefined}>
                    <span className="shortcut-label">{s.label.replace("GitHub", host)}</span>
                    <Kbd keys={s.keys} />
                  </li>
                ))}
              </ul>
            </section>
          ))}
        </div>
      </div>
      <div className="shortcuts-foot">
        <label className="switch-row" htmlFor={switchId}>
          <input
            id={switchId}
            type="checkbox"
            role="switch"
            checked={on}
            onChange={(e) => {
              setOn(e.target.checked);
              setSingleKeys(e.target.checked);
            }}
          />
          <span>
            Single-key shortcuts
            <span className="hint">Letters, / and ? on their own. Turn off if you use speech input or press keys by accident; shortcuts with ⌘ or Ctrl keep working.</span>
          </span>
        </label>
      </div>
    </dialog>
  );
}
