"use client";

import { matchKey } from "@gustwork/core/threads";
import { ChevronDown, ChevronRight, Eraser, MessageSquare, MousePointer2, PanelRight, Sparkles, Undo2 } from "lucide-react";
import { useCallback, useEffect, useLayoutEffect, useMemo, useOptimistic, useRef, useState, useTransition } from "react";
import { createPortal } from "react-dom";
import Markdown from "react-markdown";
import { addComment, addStrike, askAboutPassage, deleteComment, editComment, replyToThread, setThreadResolved } from "@/app/actions";
import { CommentsPanel, threadFilter, type Filter, type ThreadActions } from "./threads/CommentsPanel";
import { MentionInput } from "./threads/MentionInput";
import type { Person, PlanThread, ThreadComment } from "./threads/types";
import { errorMessage, scrollBehavior } from "./threads/util";
import type { StackState } from "@gustwork/core";
import { STACK_STATE } from "@/lib/labels";
import type { ActionResult } from "@/lib/result";
import { unwrap } from "./forms";
import { SectionReaders, useLive } from "./session/Live";
import { MarkdownLink } from "./SourceIcon";
import { useToast } from "./Toast";

type Mode = "annotate" | "select" | "comment" | "strike";
type Pop = {
  type: "menu" | "comment" | "annotate";
  /** The selected passage; null for a click on struck text (the menu then only acts on that strike). */
  quote: string | null;
  /** Open strike threads under the selection or click: "Remove strike" resolves them. */
  struck: string[];
  /** Shown above the draft, e.g. when another selection was made while it was open. */
  notice?: string;
};

/** Splits the plan into the part before the first "## " heading and one section per "## " heading. */
function splitSections(md: string) {
  const lines = md.split("\n");
  const pre: string[] = [];
  const sections: { title: string; body: string[] }[] = [];
  for (const line of lines) {
    const m = /^##\s+(.+)$/.exec(line);
    if (m) sections.push({ title: m[1]!.trim(), body: [] });
    else if (sections.length) sections.at(-1)!.body.push(line);
    else pre.push(line);
  }
  return { pre: pre.join("\n"), sections: sections.map((s) => ({ title: s.title, body: s.body.join("\n") })) };
}

/** "PR 3 — Thread the method through quoting": the plan's stack steps, as `parsePrStack` reads them. */
const STEP_HEADING = /^PR\s*(\d+)\s*[—–:-]/i;

const textOf = (node: React.ReactNode): string =>
  typeof node === "string" || typeof node === "number" ? String(node) : Array.isArray(node) ? node.map(textOf).join("") : "";

/**
 * A step heading's stack state. The label is drawn by CSS from `data-label`, so it is not part of
 * the document's text: selecting a passage to quote, and finding a thread's quote again, never see it.
 */
function StepBadge({ heading, stack }: { heading: string; stack?: Record<number, StackState> }) {
  const n = STEP_HEADING.exec(heading.trim())?.[1];
  const state = n === undefined ? undefined : stack?.[Number(n)];
  if (!state) return null;
  const s = STACK_STATE[state];
  return <span className="badge plan-step-badge" data-tone={s.tone} data-label={s.label} role="img" aria-label={`Step ${n}: ${s.label}`} />;
}

/** Characters `matchKey` drops; the same rule, applied one character at a time to the DOM. */
const SKIP = /[\s*_`#>~|[\]\\]/;

/**
 * Finds `quote` in the text under `root` and returns a DOM Range. Matches on the same key as
 * the server's re-anchoring (`matchKey`), so a quote re-anchored from markdown still lands.
 */
function findRange(root: HTMLElement, quote: string): Range | null {
  const needle = matchKey(quote);
  if (!needle) return null;
  const chars: { node: Text; offset: number }[] = [];
  let hay = "";
  const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
  for (let n = walker.nextNode() as Text | null; n; n = walker.nextNode() as Text | null) {
    const t = n.data;
    for (let i = 0; i < t.length; i++) {
      if (SKIP.test(t[i]!)) continue;
      for (const ch of t[i]!.toLowerCase()) {
        hay += ch;
        chars.push({ node: n, offset: i });
      }
    }
  }
  const at = hay.indexOf(needle);
  if (at < 0) return null;
  const start = chars[at]!;
  const end = chars[at + needle.length - 1]!;
  const range = document.createRange();
  range.setStart(start.node, start.offset);
  range.setEnd(end.node, end.offset + 1);
  return range;
}

const sameRange = (a: Range | null, b: Range | null) => {
  if (!a || !b) return false;
  try {
    return a.compareBoundaryPoints(Range.START_TO_START, b) === 0 && a.compareBoundaryPoints(Range.END_TO_END, b) === 0;
  } catch {
    return false;
  }
};

/** Whether a selection (or, when collapsed, a click) falls on `passage`. */
const touches = (sel: Range, passage: Range) => {
  try {
    if (sel.collapsed) return passage.isPointInRange(sel.startContainer, sel.startOffset);
    return sel.compareBoundaryPoints(Range.END_TO_START, passage) < 0 && sel.compareBoundaryPoints(Range.START_TO_END, passage) > 0;
  } catch {
    return false;
  }
};

const isTyping = (t: EventTarget | null) => t instanceof HTMLElement && (!!t.closest("input, textarea, select") || t.isContentEditable);

type HighlightRegistry = { set(name: string, h: unknown): void; delete(name: string): void };
type HighlightCtor = new (...ranges: Range[]) => unknown;

type Change =
  | { add: PlanThread }
  | { reply: { threadId: string; comment: ThreadComment } }
  | { resolve: { threadId: string; resolved: boolean } }
  | { edit: { commentId: string; body: string } }
  | { remove: string };

/** Applies one change to the thread list, so the panel updates before the server answers. */
function applyChange(list: PlanThread[], change: Change): PlanThread[] {
  if ("add" in change) return [...list, change.add];
  if ("reply" in change) {
    const { threadId, comment } = change.reply;
    return list.map((t) => (t.id === threadId ? { ...t, resolved: false, resolvedBy: null, comments: [...t.comments, comment] } : t));
  }
  if ("resolve" in change) {
    const { threadId, resolved } = change.resolve;
    return list.map((t) => (t.id === threadId ? { ...t, resolved, resolvedBy: resolved ? "you" : null } : t));
  }
  if ("edit" in change) {
    const { commentId, body } = change.edit;
    return list.map((t) => ({ ...t, comments: t.comments.map((c) => (c.id === commentId ? { ...c, body, edited: true } : c)) }));
  }
  const id = change.remove;
  return list.flatMap((t) => {
    if (t.comments[0]!.id === id) return t.comments.length > 1 ? [{ ...t, comments: [{ ...t.comments[0]!, body: "", deleted: true }, ...t.comments.slice(1)] }] : [];
    return [{ ...t, comments: t.comments.filter((c) => c.id !== id) }];
  });
}

const tempComment = (body: string): ThreadComment => ({ id: `temp-${Date.now()}`, author: "You", agent: false, mine: true, body, createdAt: new Date().toISOString(), edited: false, deleted: false });

/**
 * The plan document with Orbit-style review tools: Annotate (ask the agent about a passage),
 * Select, Comment and Strike, a Comments panel with threads, collapsible sections and
 * persistent highlights. Raw HTML in the plan is never rendered.
 */
export function PlanDoc(props: {
  versionId: string;
  version: number;
  content: string;
  threads: PlanThread[];
  people: Person[];
  /** Thread to open on load, from a "Copy link" or a notification. */
  focusThread?: string;
  sessionId: string;
  modelValue?: string;
  /** Only the latest version takes new comments; threads can be replied to anywhere. */
  editable: boolean;
  /** Why the current person can't comment or ask the agent; null when they can. */
  denied: { comment: string | null; ask: string | null };
  /** States of the stack implementing this version, by step number: each "PR n" heading shows its badge. */
  stack?: Record<number, StackState>;
}) {
  const docRef = useRef<HTMLDivElement>(null);
  const stack = props.stack;
  const headings = useMemo(() => {
    if (!stack) return { a: MarkdownLink };
    const withBadge =
      (Tag: "h2" | "h3" | "h4") =>
      ({ children }: { children?: React.ReactNode }) => (
        <Tag>
          {children}
          <StepBadge heading={textOf(children)} stack={stack} />
        </Tag>
      );
    return { a: MarkdownLink, h2: withBadge("h2"), h3: withBadge("h3"), h4: withBadge("h4") };
  }, [stack]);
  const scrollRef = useRef<HTMLDivElement>(null);
  const { setReading } = useLive();
  const [mode, setMode] = useState<Mode>("select");
  const focused = props.threads.find((t) => t.id === props.focusThread);
  const [panel, setPanel] = useState(!!focused);
  const [filter, setFilter] = useState<Filter>(focused ? threadFilter(focused) : "open");
  const [active, setActive] = useState<string | null>(focused?.id ?? null);
  const [collapsed, setCollapsed] = useState<Set<number>>(new Set());
  const toast = useToast();
  const [pop, setPop] = useState<Pop | null>(null);
  /** Where the popover sits (viewport coordinates); null until it has been measured. */
  const [pos, setPos] = useState<{ x: number; y: number } | null>(null);
  const popRef = useRef<HTMLDivElement>(null);
  /** The passage the popover belongs to. A copy, so it outlives the selection moving into the comment box. */
  const popRange = useRef<Range | null>(null);
  /** The last selection that was acted on, so a settled selection isn't handled twice. */
  const handled = useRef<Range | null>(null);
  const focusMenu = useRef(false);
  const pointerDown = useRef(false);
  const [body, setBody] = useState("");
  const [popError, setPopError] = useState<string | null>(null);
  const [pending, start] = useTransition();
  const { pre, sections } = useMemo(() => splitSections(props.content), [props.content]);
  // Show new threads, replies and resolutions immediately; the server catches up on the next render.
  const [threads, applyOptimistic] = useOptimistic(props.threads, applyChange);
  // Threads highlighted in this version, in document order (for Alt+Down).
  const here = useMemo(() => {
    const key = matchKey(props.content);
    return threads
      .filter((t) => !t.resolved && t.version === props.version)
      .map((t) => ({ t, at: key.indexOf(matchKey(t.quote)) }))
      .sort((a, b) => (a.at < 0 ? Infinity : a.at) - (b.at < 0 ? Infinity : b.at))
      .map((x) => x.t);
  }, [threads, props.content, props.version]);
  const openCount = threads.filter((t) => threadFilter(t) === "open").length;

  /** Runs a server action inside a transition with an optimistic change; rejects if the action fails. */
  const run = (change: Change, action: () => Promise<ActionResult<unknown>>) =>
    new Promise<void>((resolve, reject) =>
      start(async () => {
        applyOptimistic(change);
        try {
          unwrap(await action());
          resolve();
        } catch (e) {
          reject(e);
        }
      }),
    );

  /** Says why an action failed. The optimistic change is undone by React when the action ends. */
  const fail = (fallback: string) => (e: unknown) => toast(errorMessage(e, fallback), { tone: "bad" });
  const resolveThread = (threadId: string, resolved: boolean) => run({ resolve: { threadId, resolved } }, () => setThreadResolved(threadId, resolved));

  const actions: ThreadActions = {
    reply: (threadId, text) => run({ reply: { threadId, comment: tempComment(text) } }, () => replyToThread(threadId, text)),
    setResolved: (threadId, resolved) => resolveThread(threadId, resolved).catch(fail(resolved ? "Couldn't resolve the thread. Try again." : "Couldn't reopen the thread. Try again.")),
    edit: (commentId, text) => run({ edit: { commentId, body: text } }, () => editComment(commentId, text)),
    remove: (commentId) => run({ remove: commentId }, () => deleteComment(commentId)).catch(fail("Couldn't delete the comment. Try again.")),
  };

  // Persistent highlights for open threads (CSS Custom Highlight API: no DOM mutation).
  const paint = useCallback(() => {
    const reg = (CSS as unknown as { highlights?: HighlightRegistry }).highlights;
    const Highlight = (window as unknown as { Highlight?: HighlightCtor }).Highlight;
    const root = docRef.current;
    if (!reg || !Highlight || !root) return;
    const ranges = (kind: PlanThread["kind"]) => here.filter((t) => t.kind === kind).map((t) => findRange(root, t.quote)).filter((r): r is Range => !!r);
    reg.set("gustwork-comment", new Highlight(...ranges("comment")));
    reg.set("gustwork-strike", new Highlight(...ranges("strike")));
    const current = here.find((t) => t.id === active);
    const activeRange = current ? findRange(root, current.quote) : null;
    reg.set("gustwork-active", new Highlight(...(activeRange ? [activeRange] : [])));
    // Keep the passage being commented on highlighted while the comment box has focus.
    const own = popRange.current;
    const pending = !pop || pop.type === "menu" ? null : own && own.startContainer.isConnected && !own.collapsed ? own : pop.quote ? findRange(root, pop.quote) : null;
    reg.set("gustwork-pending", new Highlight(...(pending ? [pending] : [])));
  }, [here, pop, active]);
  useEffect(() => {
    paint();
  }, [paint, collapsed, props.content]);
  useEffect(
    () => () => {
      const reg = (CSS as unknown as { highlights?: HighlightRegistry }).highlights;
      for (const name of ["gustwork-comment", "gustwork-strike", "gustwork-active", "gustwork-pending"]) reg?.delete(name);
    },
    [],
  );

  const show = useCallback((t: PlanThread) => {
    setActive(t.id);
    const r = docRef.current && findRange(docRef.current, t.quote);
    r?.startContainer.parentElement?.scrollIntoView({ behavior: scrollBehavior(), block: "center" });
  }, []);

  // Open the linked thread once on load.
  useEffect(() => {
    if (focused && focused.version === props.version) show(focused);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // Alt+Down and Alt+Up jump between the threads in this version.
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (!e.altKey || (e.key !== "ArrowDown" && e.key !== "ArrowUp") || !here.length) return;
      const el = e.target as HTMLElement | null;
      if (el && (el.tagName === "TEXTAREA" || el.tagName === "INPUT" || el.isContentEditable)) return;
      e.preventDefault();
      const i = here.findIndex((t) => t.id === active);
      const next = e.key === "ArrowDown" ? here[(i + 1) % here.length]! : here[(i - 1 + here.length) % here.length]!;
      setPanel(true);
      setFilter(threadFilter(next));
      show(next);
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [here, active, show]);

  // Tell others which section is on screen: the last one whose heading has passed the top third of the pane.
  useEffect(() => {
    const box = scrollRef.current;
    if (!box) return;
    let frame = 0;
    const report = () => {
      frame = 0;
      const line = box.getBoundingClientRect().top + box.clientHeight / 3;
      let at: number | undefined;
      box.querySelectorAll<HTMLElement>(".plan-section").forEach((el, i) => {
        if (el.getBoundingClientRect().top <= line) at = i;
      });
      setReading(props.versionId, at);
    };
    const onScroll = () => {
      frame ||= requestAnimationFrame(report);
    };
    report();
    box.addEventListener("scroll", onScroll, { passive: true });
    return () => {
      box.removeEventListener("scroll", onScroll);
      cancelAnimationFrame(frame);
      setReading(undefined, undefined);
    };
  }, [props.versionId, props.content, setReading]);

  const deniedFor = (m: Mode) => (m === "comment" || m === "strike" ? props.denied.comment : m === "annotate" ? props.denied.ask : null);

  const startThread = (kind: PlanThread["kind"], quote: string, text: string) => {
    const id = `temp-${Date.now()}`;
    const thread: PlanThread = { id, kind, quote, resolved: false, resolvedBy: null, anchor: "anchored", version: props.version, originVersion: null, comments: [{ ...tempComment(text), id: `${id}-c` }] };
    return run({ add: thread }, () => (kind === "strike" ? addStrike(props.versionId, quote) : addComment(props.versionId, quote, text)));
  };

  const openThread = (t: PlanThread) => {
    setPanel(true);
    setFilter(threadFilter(t));
    setActive(t.id);
  };

  // ── Popover ──
  const hasDraft = !!pop && pop.type !== "menu" && body.trim() !== "";
  // What the document-level listeners read: they outlive the render that subscribed them.
  const popNow = useRef(pop);
  popNow.current = pop;
  const draftNow = useRef(hasDraft);
  draftNow.current = hasDraft;

  /** Closes the popover and drops its draft. `clear` also drops the selection; `focus` puts the keyboard back in the document. */
  const closePop = useCallback((opts?: { clear?: boolean; focus?: boolean }) => {
    setPop(null);
    setPos(null);
    setPopError(null);
    setBody("");
    popRange.current = null;
    if (opts?.clear) window.getSelection()?.removeAllRanges();
    if (opts?.focus) docRef.current?.focus({ preventScroll: true });
  }, []);
  /** Cancel and Escape: the only ways a typed draft is discarded. */
  const cancelPop = () => closePop({ clear: true, focus: true });

  /** Where the popover's passage is on screen now; null when it is no longer in the document. */
  const passageRect = (p: Pop): DOMRect | null => {
    const measure = (r: Range | null) => {
      if (!r || !r.startContainer.isConnected) return null;
      const box = r.getBoundingClientRect();
      return box.width === 0 && box.height === 0 ? null : box;
    };
    const now = measure(popRange.current);
    if (now) return now;
    // The text was re-rendered or its section collapsed: look the passage up again.
    const root = docRef.current;
    const quote = p.quote ?? here.find((t) => t.id === p.struck[0])?.quote;
    const again = root && quote ? findRange(root, quote) : null;
    const box = measure(again);
    if (box) popRange.current = again;
    return box;
  };

  /**
   * Places the popover under its passage, above it when there's no room below, inside the plan's
   * scroll area. When the passage is scrolled out of view a draft is pinned to the nearest edge and a menu closes.
   */
  const place = useCallback(() => {
    const el = popRef.current;
    if (!el || !pop) return;
    const view = scrollRef.current?.getBoundingClientRect() ?? new DOMRect(0, 0, window.innerWidth, window.innerHeight);
    const top = Math.max(view.top, 0) + 8;
    const bottom = Math.min(view.bottom, window.innerHeight) - 8;
    const left = Math.max(view.left, 0) + 8;
    const right = Math.min(view.right, window.innerWidth) - 8;
    const w = el.offsetWidth;
    const h = el.offsetHeight;
    const r = passageRect(pop);
    if (pop.type === "menu" && (!r || r.bottom < view.top || r.top > view.bottom)) return closePop();
    let x = right - w;
    let y = top;
    if (r) {
      x = r.left;
      if (r.bottom < view.top) y = top;
      else if (r.top > view.bottom) y = bottom - h;
      else if (r.bottom + 8 + h <= bottom) y = r.bottom + 8;
      else if (r.top - 8 - h >= top) y = r.top - 8 - h;
      else y = bottom - h;
    }
    x = Math.max(left, Math.min(x, right - w));
    y = Math.max(top, Math.min(y, bottom - h));
    setPos((p) => (p && Math.abs(p.x - x) < 0.5 && Math.abs(p.y - y) < 0.5 ? p : { x, y }));
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [pop, closePop]);
  useLayoutEffect(() => {
    place();
  }, [place, popError]);

  // While the popover is open: follow the passage, and close on an outside click.
  useEffect(() => {
    if (!pop) return;
    const el = popRef.current;
    if (pop.type === "menu" && focusMenu.current) {
      focusMenu.current = false;
      el?.querySelector<HTMLElement>('[role="menuitem"]')?.focus({ preventScroll: true });
    }
    let frame = 0;
    const onMove = () => {
      cancelAnimationFrame(frame);
      frame = requestAnimationFrame(place);
    };
    // An outside click closes a menu, or a box with nothing typed. A typed draft is only discarded by Cancel or Escape.
    const onDown = (e: MouseEvent) => {
      if (popRef.current?.contains(e.target as Node)) return;
      if (!draftNow.current) closePop();
    };
    // A dialog opening (it takes the focus) closes it too, again unless there's a draft.
    const onFocusIn = (e: FocusEvent) => {
      const t = e.target instanceof Element ? e.target : null;
      if (!t?.closest("dialog") || popRef.current?.contains(t)) return;
      if (!draftNow.current) closePop();
    };
    const onKey = (e: KeyboardEvent) => {
      const box = popRef.current;
      if (e.defaultPrevented) return; // the comment box used the key (closing its @mention list, or cancelling)
      if (e.key === "Escape") {
        const modal = document.querySelector("dialog[open]");
        if (modal && !modal.contains(box)) return; // Escape belongs to the dialog on top
        closePop({ clear: true, focus: true });
        return;
      }
      // A menu opened by a keyboard or touch selection doesn't take the focus: Tab moves into it.
      if (e.key === "Tab" && !e.shiftKey && pop.type === "menu" && box && !box.contains(document.activeElement)) {
        const at = document.activeElement;
        if (at && at !== document.body && !docRef.current?.contains(at)) return;
        e.preventDefault();
        box.querySelector<HTMLElement>('[role="menuitem"]')?.focus({ preventScroll: true });
      }
    };
    const sized = typeof ResizeObserver === "undefined" ? null : new ResizeObserver(onMove);
    if (el) sized?.observe(el);
    document.addEventListener("mousedown", onDown);
    document.addEventListener("focusin", onFocusIn);
    document.addEventListener("keydown", onKey);
    window.addEventListener("scroll", onMove, true);
    window.addEventListener("resize", onMove);
    return () => {
      cancelAnimationFrame(frame);
      sized?.disconnect();
      document.removeEventListener("mousedown", onDown);
      document.removeEventListener("focusin", onFocusIn);
      document.removeEventListener("keydown", onKey);
      window.removeEventListener("scroll", onMove, true);
      window.removeEventListener("resize", onMove);
    };
  }, [pop, place, closePop]);

  /** Another passage was selected while a draft is open: keep the draft and say so. */
  const nudge = () => {
    popRef.current?.querySelector("textarea")?.focus({ preventScroll: true });
    setPop((p) => (p && p.type !== "menu" ? { ...p, notice: "Finish or cancel this draft before starting another." } : p));
  };

  const canStrike = props.editable && !props.denied.comment;
  /** Open strikes a selection or click falls on, as far as the viewer may remove them. A strike still being saved has no id to resolve yet. */
  const struckAt = (root: HTMLElement, at: Range) =>
    canStrike
      ? here.filter((t) => {
          if (t.kind !== "strike" || t.id.startsWith("temp-")) return false;
          const r = findRange(root, t.quote);
          return !!r && touches(at, r);
        })
      : [];

  const strike = (quote: string) => startThread("strike", quote, "").catch(fail("Couldn't strike that passage. Try again."));

  /** Resolves strike threads, so their strike-through goes at once, and offers to put them back. */
  const unstrike = (ids: string[]) => {
    Promise.all(ids.map((id) => resolveThread(id, true))).then(
      () =>
        toast(ids.length === 1 ? "Strike removed" : `${ids.length} strikes removed`, {
          action: { label: "Undo", onClick: () => ids.forEach((id) => void actions.setResolved(id, false)) },
        }),
      fail(ids.length === 1 ? "Couldn't remove the strike. Try again." : "Couldn't remove the strikes. Try again."),
    );
  };

  /**
   * Reacts to a finished selection or a click in the plan. `pointer`: the mouse (the chosen tool acts
   * directly). `selection`: a selection that settled without a mouse-up here (keyboard, touch, or a
   * drag released outside the plan); only the menu opens, and it doesn't take the focus.
   */
  const onSelection = (via: "pointer" | "selection") => {
    const sel = window.getSelection();
    const root = docRef.current;
    if (!sel || sel.rangeCount === 0 || !root || !root.contains(sel.anchorNode) || !root.contains(sel.focusNode)) return;
    const range = sel.getRangeAt(0);
    const quote = sel.toString().trim();
    if (range.collapsed || !quote) {
      if (via !== "pointer" || !range.collapsed) return;
      // A click on highlighted text: struck text offers to remove the strike, a comment opens its thread.
      const hits = here.filter((t) => {
        const r = findRange(root, t.quote);
        return !!r && touches(range, r);
      });
      if (!hits.length) return;
      const struck = hasDraft ? [] : struckAt(root, range);
      if (!struck.length) return openThread(hits[0]!);
      // Anchor the menu to the struck passage: a bare caret has no size to place it by in every browser.
      popRange.current = findRange(root, struck[0]!.quote);
      focusMenu.current = true;
      setPopError(null);
      setPop({ type: "menu", quote: null, struck: struck.map((t) => t.id) });
      return;
    }
    if (!props.editable) return;
    // Already handled: the menu for it is open, or was dismissed.
    if (via === "selection" && sameRange(range, handled.current)) return;
    if (pop && sameRange(range, popRange.current)) return;
    handled.current = range.cloneRange();
    if (hasDraft) return nudge();
    const direct = via === "pointer" ? mode : "select";
    if (deniedFor(direct) || (direct === "select" && props.denied.comment && props.denied.ask)) return;
    if (direct === "strike") {
      sel.removeAllRanges();
      void strike(quote);
      return;
    }
    popRange.current = range.cloneRange();
    focusMenu.current = via === "pointer";
    setBody("");
    setPopError(null);
    setPop({ type: direct === "select" ? "menu" : direct, quote, struck: struckAt(root, range).map((t) => t.id) });
  };
  const onSelectionRef = useRef(onSelection);
  onSelectionRef.current = onSelection;

  useEffect(() => {
    let settle: ReturnType<typeof setTimeout> | undefined;
    const onChange = () => {
      const sel = window.getSelection();
      const root = docRef.current;
      const inDoc = !!sel && sel.rangeCount > 0 && !!root && root.contains(sel.anchorNode);
      if (!inDoc || sel.isCollapsed) handled.current = null;
      // The selection was collapsed inside the plan (a click or an arrow key): its menu has nothing left to act on.
      const p = popNow.current;
      if (inDoc && sel.isCollapsed && p?.type === "menu" && p.quote !== null) closePop();
      // Keyboard and touch selections never end in a mouse-up on the plan: react once they settle.
      clearTimeout(settle);
      settle = setTimeout(() => {
        if (!pointerDown.current && !isTyping(document.activeElement)) onSelectionRef.current("selection");
      }, 400);
    };
    const onUp = () => (pointerDown.current = false);
    document.addEventListener("selectionchange", onChange);
    document.addEventListener("mouseup", onUp);
    return () => {
      clearTimeout(settle);
      document.removeEventListener("selectionchange", onChange);
      document.removeEventListener("mouseup", onUp);
    };
  }, [closePop]);

  /** Posts a comment that already shows in the panel. If it can't be saved, the draft comes back with the reason. */
  const postComment = (quote: string, text: string, range: Range | null): Promise<void> =>
    startThread("comment", quote, text).catch((e: unknown) => {
      const why = errorMessage(e, "");
      const message = why ? `Couldn't post your comment: ${why}` : "Couldn't post your comment. Try again.";
      if (popNow.current) {
        // Another popover is open now: don't replace it, offer to retry from the toast.
        toast(message, { tone: "bad", action: { label: "Retry", onClick: () => void postComment(quote, text, range) } });
        return;
      }
      popRange.current = range;
      setBody(text);
      setPopError(message);
      setPop({ type: "comment", quote, struck: [] });
    });

  const submit = () => {
    if (!pop || pop.type === "menu" || pop.quote === null || !body.trim() || pending) return;
    const quote = pop.quote;
    const text = body;
    setPopError(null);
    if (pop.type === "annotate") {
      const model = props.modelValue;
      if (!model) return setPopError("There's no model available to answer right now.");
      start(async () => {
        let error: string | null = null;
        try {
          const r = await askAboutPassage(props.sessionId, quote, text, model);
          if (!r.ok) error = r.error;
        } catch (e) {
          error = errorMessage(e, "Couldn't send your question. Check your connection and try again.");
        }
        const still = popNow.current?.type === "annotate" && popNow.current.quote === quote;
        // Keep the box open with what they wrote when the question couldn't be sent.
        if (error) return still ? setPopError(error) : toast(error, { tone: "bad" });
        if (still) closePop({ clear: true, focus: true });
      });
      return;
    }
    const range = popRange.current;
    closePop({ clear: true, focus: true });
    setPanel(true);
    setFilter("open");
    void postComment(quote, text, range);
  };

  /** Arrow keys move through the menu; Tab leaves it. */
  const onMenuKey = (e: React.KeyboardEvent) => {
    const list = [...(popRef.current?.querySelectorAll<HTMLElement>('[role="menuitem"]') ?? [])];
    const at = list.indexOf(document.activeElement as HTMLElement);
    const go = (i: number) => {
      e.preventDefault();
      list[(i + list.length) % list.length]?.focus();
    };
    if (e.key === "ArrowDown") go(at + 1);
    else if (e.key === "ArrowUp") go(at <= 0 ? list.length - 1 : at - 1);
    else if (e.key === "Home") go(0);
    else if (e.key === "End") go(list.length - 1);
    else if (e.key === "Tab") {
      e.preventDefault();
      closePop({ focus: true });
    }
  };

  /** The comment box is rendered at the end of the page, so Tab stays inside it; Escape or Cancel leaves. */
  const onBoxKey = (e: React.KeyboardEvent) => {
    if (e.key !== "Tab" || e.defaultPrevented || pop?.type === "menu") return;
    const list = [...(popRef.current?.querySelectorAll<HTMLElement>("textarea, button:not([disabled])") ?? [])];
    const first = list[0];
    const last = list.at(-1);
    if (!first || !last) return;
    if (e.shiftKey && document.activeElement === first) {
      e.preventDefault();
      last.focus();
    } else if (!e.shiftKey && document.activeElement === last) {
      e.preventDefault();
      first.focus();
    }
  };

  const menuItem = (label: React.ReactNode, onClick: () => void) => (
    <button type="button" role="menuitem" tabIndex={-1} className="menu-item" onClick={onClick}>
      {label}
    </button>
  );

  const toggle = (i: number) =>
    setCollapsed((c) => {
      const n = new Set(c);
      if (n.has(i)) n.delete(i);
      else n.add(i);
      return n;
    });

  const tool = (m: Mode, label: string, Icon: typeof Sparkles) => {
    const reason = deniedFor(m);
    return (
      <button
        type="button"
        className="seg-btn"
        aria-label={label}
        aria-pressed={mode === m}
        onClick={() => {
          if (reason) return;
          setMode(m);
          // Switching tools closes a menu or an empty box; a typed draft stays.
          if (pop && !hasDraft) closePop();
        }}
        disabled={!props.editable}
        aria-disabled={reason ? true : undefined}
        title={reason ?? label}
        aria-description={reason ?? undefined}
      >
        <Icon size={14} strokeWidth={2} aria-hidden /> <span className="seg-label">{label}</span>
      </button>
    );
  };

  return (
    <div className="plan-body">
      <div className="annot-bar">
        <div className="seg-group">
          {tool("annotate", "Annotate", Sparkles)}
          {tool("select", "Select", MousePointer2)}
        </div>
        <div className="seg-group">
          {tool("comment", "Comment", MessageSquare)}
          {tool("strike", "Strike", Eraser)}
        </div>
        <button type="button" className="btn" aria-pressed={panel} onClick={() => setPanel((p) => !p)} aria-keyshortcuts="Alt+ArrowDown" title="Show comments; jump to the next thread">
          <MessageSquare size={14} /> Comments{openCount ? ` (${openCount})` : ""}
        </button>
        {!props.editable && <span className="faint">Older version: switch to the latest version to comment.</span>}
        {props.editable && props.denied.comment && <span className="faint">{props.denied.comment}</span>}
      </div>

      {/* The document and, beside it (or over it on a narrow pane), the Comments panel. */}
      <div className="plan-main">
        <div className="plan-scroll" ref={scrollRef}>
          <div
            ref={docRef}
            tabIndex={-1}
            className={`plan-doc mode-${mode}`}
            onMouseDown={() => (pointerDown.current = true)}
            onMouseUp={(e) => {
              pointerDown.current = false;
              // A click on a section toggle or a link isn't a click on the text under the old caret.
              if (e.target instanceof Element && e.target.closest("button, a")) return;
              onSelection("pointer");
            }}
          >
            <div className="prose">
              <Markdown components={headings}>{pre}</Markdown>
              {sections.map((s, i) => (
                <section key={i} className="plan-section">
                  <SectionReaders versionId={props.versionId} section={i} />
                  <h2>
                    <button type="button" className="section-toggle" onClick={() => toggle(i)} aria-expanded={!collapsed.has(i)}>
                      {collapsed.has(i) ? <ChevronRight size={16} /> : <ChevronDown size={16} />}
                      {s.title.replace(/[*_`]/g, "")}
                    </button>
                    <StepBadge heading={s.title} stack={props.stack} />
                  </h2>
                  {!collapsed.has(i) && <Markdown components={headings}>{s.body}</Markdown>}
                </section>
              ))}
            </div>
          </div>
        </div>

        {panel && (
          <CommentsPanel
            threads={threads}
            version={props.version}
            people={props.people}
            active={active}
            filter={filter}
            onFilter={setFilter}
            onShow={show}
            onClose={() => setPanel(false)}
            actions={actions}
            denied={props.denied.comment}
          />
        )}
      </div>

      {pop &&
        // In <body>, not here: .plan-body is a CSS container, which can make it the box that
        // `position: fixed` is measured from, and the popover is placed in viewport coordinates.
        createPortal(
          <div
            ref={popRef}
            className={`popover${pop.type === "menu" ? " popover-menu" : ""}`}
            // Unplaced for one render while it is measured: transparent rather than hidden, so it can still take the focus.
            style={pos ? { left: pos.x, top: pos.y } : { left: 0, top: 0, opacity: 0, pointerEvents: "none" }}
            role={pop.type === "menu" ? undefined : "dialog"}
            aria-label={pop.type === "menu" ? undefined : pop.type === "annotate" ? "Ask the agent about this passage" : "Comment on this passage"}
            onKeyDown={onBoxKey}
          >
            {pop.type === "menu" ? (
              // preventDefault on mousedown: pressing a menu item must not collapse the selection it acts on.
              <div className="pop-menu" role="menu" aria-label={pop.quote === null ? "Struck text" : "Selected text"} onMouseDown={(e) => e.preventDefault()} onKeyDown={onMenuKey}>
                {pop.struck.length > 0 &&
                  menuItem(
                    <>
                      <Undo2 size={14} /> {pop.struck.length === 1 ? "Remove strike" : `Remove ${pop.struck.length} strikes`}
                    </>,
                    () => {
                      const ids = pop.struck;
                      closePop({ clear: true, focus: true });
                      unstrike(ids);
                    },
                  )}
                {pop.quote === null &&
                  menuItem(
                    <>
                      <PanelRight size={14} /> Open thread
                    </>,
                    () => {
                      const t = threads.find((x) => x.id === pop.struck[0]);
                      closePop({ focus: true });
                      if (t) openThread(t);
                    },
                  )}
                {pop.quote !== null && !props.denied.comment && (
                  <>
                    {menuItem(
                      <>
                        <MessageSquare size={14} /> Comment
                      </>,
                      () => setPop({ ...pop, type: "comment" }),
                    )}
                    {menuItem(
                      <>
                        <Eraser size={14} /> Strike
                      </>,
                      () => {
                        const q = pop.quote!;
                        closePop({ clear: true, focus: true });
                        void strike(q);
                      },
                    )}
                  </>
                )}
                {pop.quote !== null &&
                  !props.denied.ask &&
                  menuItem(
                    <>
                      <Sparkles size={14} /> Ask the agent
                    </>,
                    () => setPop({ ...pop, type: "annotate" }),
                  )}
              </div>
            ) : (
              <>
                {pop.notice && (
                  <p className="pop-notice" role="status">
                    {pop.notice}
                  </p>
                )}
                <p className="comment-quote truncate">“{pop.quote}”</p>
                {pop.type === "annotate" ? (
                  <textarea
                    autoFocus
                    className="textarea"
                    style={{ minHeight: 72 }}
                    aria-label="Question for the agent"
                    placeholder="Ask the agent about this passage"
                    value={body}
                    onChange={(e) => setBody(e.target.value)}
                    onKeyDown={(e) => {
                      if (e.key === "Enter" && (e.metaKey || e.ctrlKey) && !e.nativeEvent.isComposing) {
                        e.preventDefault();
                        submit();
                      }
                    }}
                  />
                ) : (
                  <MentionInput value={body} onChange={setBody} people={props.people} label="Comment" placeholder="Add a comment. Type @ to mention someone." autoFocus onSubmit={submit} onCancel={cancelPop} minHeight={72} />
                )}
                {popError && (
                  <p role="alert" className="error-text">
                    {popError}
                  </p>
                )}
                <div className="row end">
                  <button type="button" className="btn" onClick={cancelPop}>
                    Cancel
                  </button>
                  <button type="button" className="btn btn-primary" disabled={pending || !body.trim() || (pop.type === "annotate" && !props.modelValue)} onClick={submit}>
                    {pop.type === "annotate" ? "Ask" : "Comment"}
                  </button>
                </div>
              </>
            )}
          </div>,
          document.body,
        )}
    </div>
  );
}
