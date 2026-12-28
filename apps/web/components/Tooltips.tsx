"use client";

import { useEffect, useRef, useState } from "react";
import { Kbd } from "./Kbd";

/** Before the first tooltip shows; once one has shown, neighbours open at once for WARM_MS. */
const DELAY_MS = 500;
const WARM_MS = 400;

type Tip = { text: string; keys: string | null; x: number; y: number; below: boolean; maxW: number };

/** "Meta+K Control+K" (aria-keyshortcuts) → "mod+k", the notation <Kbd> draws. */
function fromAria(value: string | null): string | null {
  if (!value) return null;
  const first = value.trim().split(/\s+/)[0];
  if (!first) return null;
  const MAP: Record<string, string> = { meta: "mod", control: "mod", alt: "alt", shift: "shift", arrowdown: "down", arrowup: "up", arrowleft: "left", arrowright: "right", escape: "esc", enter: "enter", space: "space" };
  return first
    .split("+")
    .map((k) => MAP[k.toLowerCase()] ?? k.toLowerCase())
    .join("+");
}

const INTERACTIVE = "a[href], button, input, select, textarea, summary, [role='button'], [role='tab'], [role='menuitem'], [role='separator'], [tabindex]";

/** Tooltip text lives in `title` (so it works with no JS); this layer takes it over on hover. */
function adopt(el: HTMLElement) {
  const title = el.getAttribute("title");
  if (title === null) return;
  el.removeAttribute("title");
  el.dataset.tip = title;
  // An icon-only control named only by its title keeps that name.
  if (!el.getAttribute("aria-label") && !el.getAttribute("aria-labelledby") && !el.textContent?.trim()) el.setAttribute("aria-label", title);
}

/**
 * The app's tooltips (docs/design/README.md, "Tooltips"): every `title` in the app shows as a styled
 * tooltip after 500ms, and the next one opens instantly while you move along a toolbar. A control's
 * shortcut (`aria-keyshortcuts`, or `data-keys` in Kbd notation) shows in the tooltip, so shortcuts are
 * learnt where they're used. Plain text shows its title only when it is cut off. Pressing, scrolling or
 * Escape hides it. Mouse and keyboard focus only; touch keeps no tooltips.
 */
export function Tooltips() {
  const [tip, setTip] = useState<Tip | null>(null);
  const target = useRef<HTMLElement | null>(null);
  const timer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const lastHidden = useRef(0);
  /** A tooltip is on screen (not just waiting out its delay). */
  const visible = useRef(false);
  const tipRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    const textOf = (el: HTMLElement) => el.dataset.tip ?? "";
    const place = (el: HTMLElement) => {
      const text = textOf(el);
      if (!text) return hide();
      visible.current = true;
      const r = el.getBoundingClientRect();
      const below = r.top < 44;
      setTip({
        text,
        keys: el.dataset.keys ?? fromAria(el.getAttribute("aria-keyshortcuts")),
        x: r.left + r.width / 2,
        y: below ? r.bottom + 6 : r.top - 6,
        below,
        maxW: Math.min(320, window.innerWidth - 16),
      });
    };
    const hide = () => {
      clearTimeout(timer.current);
      if (visible.current) lastHidden.current = Date.now();
      visible.current = false;
      target.current = null;
      setTip(null);
    };
    const show = (el: HTMLElement) => {
      if (target.current === el) return;
      clearTimeout(timer.current);
      const warm = visible.current || Date.now() - lastHidden.current < WARM_MS;
      if (visible.current) lastHidden.current = Date.now();
      visible.current = false;
      target.current = el;
      setTip(null);
      if (warm) place(el);
      else timer.current = setTimeout(() => target.current === el && place(el), DELAY_MS);
    };
    const candidate = (node: EventTarget | null): HTMLElement | null => {
      if (!(node instanceof Element)) return null;
      const el = node.closest<HTMLElement>("[title], [data-tip]");
      if (!el || el.closest(".tooltip")) return null;
      adopt(el);
      if (!el.dataset.tip) return null;
      // Plain text (a long session name) only needs its title when it is truncated.
      if (!el.matches(INTERACTIVE) && el.scrollWidth <= el.clientWidth && el.scrollHeight <= el.clientHeight) return null;
      return el;
    };

    const over = (e: PointerEvent) => {
      if (e.pointerType !== "mouse") return;
      const el = candidate(e.target);
      if (el) show(el);
      else if (target.current && !target.current.contains(e.target as Node)) hide();
    };
    const focus = (e: FocusEvent) => {
      const el = candidate(e.target);
      if (el && el === e.target && el.matches(":focus-visible")) show(el);
    };
    const blur = (e: FocusEvent) => {
      if (target.current && e.target === target.current) hide();
    };
    const key = (e: KeyboardEvent) => {
      if (e.key === "Escape" && target.current) hide();
    };
    // A title that changes while shown ("Copy link" → "Copied") updates the tooltip.
    const watch = new MutationObserver((records) => {
      for (const r of records) {
        const el = r.target as HTMLElement;
        if (el.hasAttribute("title")) adopt(el);
        if (el === target.current) place(el);
      }
    });
    watch.observe(document.body, { attributes: true, attributeFilter: ["title"], subtree: true });

    const out = (e: PointerEvent) => {
      if (!e.relatedTarget) hide();
    };
    document.addEventListener("pointerover", over);
    document.addEventListener("pointerout", out);
    document.addEventListener("pointerdown", hide, true);
    document.addEventListener("focusin", focus);
    document.addEventListener("focusout", blur);
    document.addEventListener("keydown", key, true);
    window.addEventListener("scroll", hide, true);
    window.addEventListener("blur", hide);
    return () => {
      clearTimeout(timer.current);
      watch.disconnect();
      document.removeEventListener("pointerover", over);
      document.removeEventListener("pointerout", out);
      document.removeEventListener("pointerdown", hide, true);
      document.removeEventListener("focusin", focus);
      document.removeEventListener("focusout", blur);
      document.removeEventListener("keydown", key, true);
      window.removeEventListener("scroll", hide, true);
      window.removeEventListener("blur", hide);
    };
  }, []);

  // Keep the tooltip inside the viewport once its width is known.
  useEffect(() => {
    const el = tipRef.current;
    if (!el || !tip) return;
    const w = el.offsetWidth;
    const left = Math.min(window.innerWidth - 8 - w, Math.max(8, tip.x - w / 2));
    el.style.left = `${left}px`;
    el.style.visibility = "visible";
  }, [tip]);

  if (!tip) return null;
  return (
    // The text is already the control's name or description; screen readers don't need it twice.
    <div ref={tipRef} className="tooltip" aria-hidden data-below={tip.below || undefined} style={{ top: tip.y, maxWidth: tip.maxW, visibility: "hidden" }}>
      <span>{tip.text}</span>
      {tip.keys && <Kbd keys={tip.keys} decorative className="tooltip-keys" />}
    </div>
  );
}
