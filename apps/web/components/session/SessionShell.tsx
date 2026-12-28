"use client";

import { useEffect, useLayoutEffect, useRef, useState } from "react";

type Tab = "chat" | "plan";

/** The conversation's share of the width when nothing is saved: the 1 : 1.2 split. */
const DEFAULT_SPLIT = 1 / 2.2;
/** Neither pane gets narrower than this, as a share and in pixels. */
const MIN_SHARE = 0.25;
const MIN_CHAT = 340;
const MIN_PLAN = 420;
const SPLIT_KEY = "gustwork.sessionSplit";

const useIsoLayoutEffect = typeof window === "undefined" ? useEffect : useLayoutEffect;

/**
 * The session layout: conversation and plan side by side from 1100px, with a divider that drags
 * (or moves with the arrow keys) to share the width; the split is remembered in this browser and a
 * double-click resets it. Below 1100px exactly one pane is visible and a Chat | Plan switcher (shown
 * only when both panes exist) chooses. It opens on the plan when the link points at it
 * (`planFocused`, or a #plan / #comment hash), otherwise on the chat.
 */
export function SessionShell({ className, switchable, planFocused, linkKey, children }: { className: string; switchable: boolean; planFocused: boolean; linkKey: string; children: React.ReactNode }) {
  const [tab, setTab] = useState<Tab>(planFocused ? "plan" : "chat");
  const ref = useRef<HTMLDivElement>(null);
  const [split, setSplit] = useState(DEFAULT_SPLIT);
  const [dragging, setDragging] = useState(false);
  /** Whether the last press on the divider moved it: a drag is never also a click or a double-click. */
  const moved = useRef(false);

  // A new link (a plan card, a comment link) re-aims the switcher.
  useEffect(() => {
    const hash = window.location.hash;
    setTab(planFocused || hash === "#plan" || hash.startsWith("#comment") ? "plan" : "chat");
  }, [planFocused, linkKey]);

  // The saved split, before the first paint so the panes don't jump.
  useIsoLayoutEffect(() => {
    try {
      const saved = Number(localStorage.getItem(SPLIT_KEY));
      if (saved > 0 && saved < 1) setSplit(saved);
    } catch {}
  }, []);

  /** Keeps both panes usable at the session's current width. */
  const clamp = (share: number) => {
    const width = ref.current?.getBoundingClientRect().width ?? 0;
    const lo = Math.max(MIN_SHARE, width ? MIN_CHAT / width : 0);
    const hi = Math.min(1 - MIN_SHARE, width ? 1 - MIN_PLAN / width : 1);
    return lo > hi ? DEFAULT_SPLIT : Math.min(hi, Math.max(lo, share));
  };

  const save = (share: number) => {
    try {
      if (Math.abs(share - DEFAULT_SPLIT) < 0.001) localStorage.removeItem(SPLIT_KEY);
      else localStorage.setItem(SPLIT_KEY, share.toFixed(4));
    } catch {}
  };

  const commit = (share: number) => {
    const next = clamp(share);
    setSplit(next);
    save(next);
  };

  const onPointerDown = (e: React.PointerEvent<HTMLDivElement>) => {
    if (e.button !== 0) return;
    e.preventDefault();
    const handle = e.currentTarget;
    handle.setPointerCapture(e.pointerId);
    const box = ref.current!.getBoundingClientRect();
    const startX = e.clientX;
    let latest = split;
    moved.current = false;
    // The whole page shows the resize cursor and selects nothing until the button is released,
    // whatever the pointer passes over (the plan's text and crosshair cursors, the sidebar).
    const root = document.documentElement;
    const move = (ev: PointerEvent) => {
      if (!moved.current) {
        if (Math.abs(ev.clientX - startX) < 3) return;
        moved.current = true;
        root.dataset.resizing = "";
        setDragging(true);
      }
      latest = clamp((ev.clientX - box.left) / box.width);
      setSplit(latest);
    };
    const end = () => {
      delete root.dataset.resizing;
      setDragging(false);
      if (moved.current) save(latest);
      handle.removeEventListener("pointermove", move);
      handle.removeEventListener("pointerup", end);
      handle.removeEventListener("pointercancel", end);
      handle.removeEventListener("lostpointercapture", end);
    };
    handle.addEventListener("pointermove", move);
    handle.addEventListener("pointerup", end);
    handle.addEventListener("pointercancel", end);
    handle.addEventListener("lostpointercapture", end);
  };

  const onKeyDown = (e: React.KeyboardEvent) => {
    const step = e.shiftKey ? 0.1 : 0.02;
    const keys: Record<string, number> = { ArrowLeft: split - step, ArrowRight: split + step, Home: 0, End: 1, Enter: DEFAULT_SPLIT };
    if (!(e.key in keys)) return;
    e.preventDefault();
    commit(keys[e.key]!);
  };

  const percent = Math.round(split * 100);

  return (
    <div
      ref={ref}
      className={className}
      data-tab={switchable ? tab : undefined}
      data-resizing={dragging || undefined}
      style={switchable ? ({ "--split": `${(split * 100).toFixed(2)}%` } as React.CSSProperties) : undefined}
    >
      {switchable && (
        <div className="session-tabs" role="group" aria-label="Show">
          {(["chat", "plan"] as const).map((t) => (
            <button key={t} type="button" className="session-tab" aria-pressed={tab === t} onClick={() => setTab(t)}>
              {t === "chat" ? "Chat" : "Plan"}
            </button>
          ))}
        </div>
      )}
      {children}
      {switchable && (
        <div
          className="session-resizer"
          role="separator"
          aria-orientation="vertical"
          aria-label="Resize conversation and plan"
          aria-valuenow={percent}
          aria-valuemin={0}
          aria-valuemax={100}
          aria-valuetext={`Conversation ${percent}% of the width`}
          tabIndex={0}
          title="Drag to resize. Double-click to reset."
          onPointerDown={onPointerDown}
          onKeyDown={onKeyDown}
          onDoubleClick={() => {
            if (!moved.current) commit(DEFAULT_SPLIT);
          }}
        />
      )}
    </div>
  );
}
