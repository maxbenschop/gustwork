"use client";

import { describeViewer, HEARTBEAT_MS, isGone, isIdle, typingLine, type PresenceActivity, type Viewer } from "@gustwork/core/presence";
import { useRouter } from "next/navigation";
import { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState } from "react";
import { hueOf } from "@/lib/avatar";
import { Avatar } from "../Avatar";
import { Menu } from "./PlanControls";

interface Live {
  me: { id: string; name: string };
  /** Everyone else in the session, most recently active first. */
  others: Viewer[];
  /** The server's time, for telling who is idle. Ticks every half minute. */
  now: number;
  /** False while the live connection is down. */
  connected: boolean;
  /** Show others what you are doing ("typing", answering a question, handing off); null when you stop. */
  setActivity: (a: PresenceActivity | null) => void;
  /** Tell others which plan version and section you are reading. */
  setReading: (planVersionId?: string, section?: number) => void;
}

const NOOP: Live = { me: { id: "", name: "" }, others: [], now: 0, connected: true, setActivity: () => {}, setReading: () => {} };
const Ctx = createContext<Live>(NOOP);

/** Live state of the session being viewed. Outside a session it is empty and does nothing. */
export const useLive = () => useContext(Ctx);

const tabId = () => (typeof crypto.randomUUID === "function" ? crypto.randomUUID() : `${Date.now()}-${Math.random().toString(36).slice(2)}-tab`);

/**
 * Keeps a session page live: reloads the page's data when the server says it
 * changed (server-sent events, no polling), and shares presence both ways.
 */
export function LiveSession({ sessionId, me, working, children }: { sessionId: string; me: { id: string; name: string }; working: boolean; children: React.ReactNode }) {
  const router = useRouter();
  const [viewers, setViewers] = useState<Viewer[]>([]);
  const [connected, setConnected] = useState(true);
  const [now, setNow] = useState(0);
  const skew = useRef(0); // server clock minus ours
  const state = useRef<{ viewing: "conversation" | "plan"; planVersionId?: string; section?: number; activity?: PresenceActivity; activeAt: number }>({ viewing: "conversation", activeAt: Date.now() });
  const conn = useRef("");
  const beatTimer = useRef<ReturnType<typeof setTimeout>>(undefined);

  const beat = useCallback(() => {
    if (!conn.current) return;
    const { activeAt, ...rest } = state.current;
    void fetch(`/api/sessions/${sessionId}/presence`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ conn: conn.current, ...rest, idleMs: Math.max(0, Date.now() - activeAt) }),
      keepalive: true,
    }).catch(() => {});
  }, [sessionId]);
  /** Sends a heartbeat soon, so a burst of changes becomes one request. */
  const beatSoon = useCallback(() => {
    clearTimeout(beatTimer.current);
    beatTimer.current = setTimeout(beat, 150);
  }, [beat]);

  // The event stream: data changes reload the page's data, at most about once a second.
  useEffect(() => {
    conn.current = tabId();
    const es = new EventSource(`/api/sessions/${sessionId}/events?conn=${conn.current}`);
    let last = 0;
    let pending: ReturnType<typeof setTimeout> | undefined;
    const refresh = () => {
      if (pending) return;
      pending = setTimeout(
        () => {
          pending = undefined;
          last = Date.now();
          router.refresh();
        },
        Math.max(100, 800 - (Date.now() - last)),
      );
    };
    let opened = false;
    es.onopen = () => {
      setConnected(true);
      // Anything that happened while disconnected was missed.
      if (opened) refresh();
      opened = true;
      beat();
    };
    es.onerror = () => setConnected(false);
    es.addEventListener("data", refresh);
    es.addEventListener("presence", (e) => {
      const p = JSON.parse((e as MessageEvent<string>).data) as { viewers: Viewer[]; now: number };
      skew.current = p.now - Date.now();
      setViewers(p.viewers);
      setNow(p.now);
    });
    return () => {
      es.close();
      clearTimeout(pending);
    };
  }, [sessionId, router, beat]);

  // Heartbeat, and a clock tick so idle people dim without any event arriving.
  useEffect(() => {
    const hb = setInterval(beat, HEARTBEAT_MS);
    const tick = setInterval(() => setNow(Date.now() + skew.current), 30_000);
    return () => {
      clearInterval(hb);
      clearInterval(tick);
      clearTimeout(beatTimer.current);
    };
  }, [beat]);

  // What you last touched: decides "viewing the plan" or "the conversation", and when you were last active.
  useEffect(() => {
    const touch = (e: Event) => {
      if (document.visibilityState !== "visible") return;
      const wasIdle = Date.now() - state.current.activeAt > 60_000;
      state.current.activeAt = Date.now();
      const el = e.target instanceof Element ? e.target : null;
      const viewing = el?.closest(".plan-pane") ? "plan" : el?.closest(".pane") ? "conversation" : state.current.viewing;
      if (viewing !== state.current.viewing) {
        state.current.viewing = viewing;
        beatSoon();
      } else if (wasIdle) beatSoon();
    };
    const events = ["pointerdown", "pointermove", "keydown", "wheel", "focusin"] as const;
    events.forEach((n) => document.addEventListener(n, touch, { passive: true, capture: true }));
    document.addEventListener("visibilitychange", touch);
    return () => {
      events.forEach((n) => document.removeEventListener(n, touch, { capture: true }));
      document.removeEventListener("visibilitychange", touch);
    };
  }, [beatSoon]);

  // If the live connection is down while the agent works, fall back to polling so the page still moves.
  useEffect(() => {
    if (connected || !working) return;
    const t = setInterval(() => router.refresh(), 5000);
    return () => clearInterval(t);
  }, [connected, working, router]);

  const setActivity = useCallback(
    (a: PresenceActivity | null) => {
      const prev = state.current.activity;
      if (JSON.stringify(prev ?? null) === JSON.stringify(a)) return;
      state.current.activity = a ?? undefined;
      state.current.activeAt = Date.now();
      beatSoon();
    },
    [beatSoon],
  );
  const setReading = useCallback(
    (planVersionId?: string, section?: number) => {
      if (state.current.planVersionId === planVersionId && state.current.section === section) return;
      state.current.planVersionId = planVersionId;
      state.current.section = section;
      beatSoon();
    },
    [beatSoon],
  );

  const value = useMemo<Live>(
    () => ({ me, others: viewers.filter((v) => v.userId !== me.id && !isGone(v, now)), now, connected, setActivity, setReading }),
    [me, viewers, now, connected, setActivity, setReading],
  );
  return <Ctx.Provider value={value}>{children}</Ctx.Provider>;
}

const MAX_AVATARS = 3;

/**
 * Who else is here: up to three avatars, then "+2". Nothing when you are alone.
 * It is a button that opens the full list, which is what screen readers get;
 * presence changes are deliberately not announced.
 */
export function PresenceStack() {
  const { me, others, now } = useLive();
  if (others.length === 0) return null;
  const count = others.length + 1;
  return (
    <Menu
      label={`${count} people here`}
      triggerClassName="presence"
      trigger={
        <>
          {others.slice(0, MAX_AVATARS).map((v) => (
            <Avatar key={v.userId} id={v.userId} name={v.name} idle={isIdle(v, now)} label={describeViewer(v, now)} />
          ))}
          {others.length > MAX_AVATARS && <span className="presence-more">+{others.length - MAX_AVATARS}</span>}
        </>
      }
    >
      <div className="menu-label">{count} people here</div>
      <ul className="presence-list">
        <li>
          <Avatar id={me.id} name={me.name} />
          <span className="grow truncate">{me.name} (you)</span>
        </li>
        {others.map((v) => (
          <li key={v.userId}>
            <Avatar id={v.userId} name={v.name} idle={isIdle(v, now)} />
            <span className="grow truncate">{v.name}</span>
            <span className="faint">{isIdle(v, now) ? "Idle" : v.viewing === "plan" ? "Viewing the plan" : "Viewing the conversation"}</span>
          </li>
        ))}
      </ul>
    </Menu>
  );
}

/** "Ben is typing", in plain text above the composer. Not a live region: it would interrupt screen readers constantly. */
export function TypingLine() {
  const { others } = useLive();
  const line = typingLine(others.filter((v) => v.activity?.kind === "typing").map((v) => v.name));
  return <p className="typing-line">{line ? `${line}…` : ""}</p>;
}

/** Shown while the live connection is down. */
export function LiveBanner() {
  const { connected } = useLive();
  // Don't flash on a brief hiccup: only say so once it has been down for a moment.
  const [show, setShow] = useState(false);
  useEffect(() => {
    if (connected) return setShow(false);
    const t = setTimeout(() => setShow(true), 2500);
    return () => clearTimeout(t);
  }, [connected]);
  return (
    <div role="status" className={show ? "live-banner" : undefined}>
      {show ? "Live updates paused. Reconnecting." : ""}
    </div>
  );
}

/** "Ana is handing off this plan", while someone else has the hand-off dialog open. */
export function HandoffNotice() {
  const { others } = useLive();
  const who = others.filter((v) => v.activity?.kind === "handing_off").map((v) => v.name);
  if (who.length === 0) return null;
  return <span className="faint">{who.length === 1 ? `${who[0]} is handing off this plan` : `${who.join(" and ")} are handing off this plan`}</span>;
}

/** Up to five thin colored bars in the plan's margin: who is reading this section. Hidden from screen readers; the people list says the same. */
export function SectionReaders({ versionId, section }: { versionId: string; section: number }) {
  const { others, now } = useLive();
  const all = others.filter((v) => v.viewing === "plan" && v.planVersionId === versionId && v.section !== undefined && !isIdle(v, now)).slice(0, 5);
  const here = all.filter((v) => v.section === section);
  if (here.length === 0) return null;
  return (
    <span className="reader-bars" aria-hidden="true">
      {here.map((v) => (
        <span key={v.userId} className="reader-bar" data-hue={hueOf(v.userId)} title={`${v.name} is reading this section`} />
      ))}
    </span>
  );
}
