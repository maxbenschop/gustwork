import "server-only";
import { GONE_MS, STALE_MS, viewers, type PresenceBeat, type Viewer } from "@gustwork/core";
import { listen, SESSION_CHANNEL, type SessionSignal } from "@gustwork/db";

/**
 * Live sessions: one Postgres LISTEN connection per web process fans "this
 * session changed" out to every browser that has the session open (over
 * server-sent events), and keeps who is present.
 *
 * Presence is never stored. Each tab's heartbeat travels on the same channel,
 * so every web process holds the same picture and a tab that stops sending
 * heartbeats drops out by itself.
 */
export type LiveEvent = { type: "data" } | { type: "presence"; viewers: Viewer[]; now: number };
type Subscriber = (e: LiveEvent) => void;

interface Hub {
  subscribers: Map<string, Set<Subscriber>>;
  /** sessionId -> tab id -> latest heartbeat */
  beats: Map<string, Map<string, PresenceBeat>>;
  started: boolean;
}

const g = globalThis as unknown as { __gustworkLive?: Hub };
const hub: Hub = (g.__gustworkLive ??= { subscribers: new Map(), beats: new Map(), started: false });

const publish = (sessionId: string, e: LiveEvent) => hub.subscribers.get(sessionId)?.forEach((send) => send(e));

export function presenceOf(sessionId: string): LiveEvent {
  const now = Date.now();
  return { type: "presence", viewers: viewers(hub.beats.get(sessionId)?.values() ?? [], now), now };
}

function onSignal(payload: string) {
  let signal: SessionSignal;
  try {
    signal = JSON.parse(payload) as SessionSignal;
  } catch {
    return;
  }
  if (signal.k === "data") return publish(signal.s, { type: "data" });
  if (signal.k !== "presence") return;
  const tabs = hub.beats.get(signal.s) ?? new Map<string, PresenceBeat>();
  if (signal.left) tabs.delete(signal.left);
  // Heartbeats come from our own presence route, which builds them from the signed-in person.
  const beat = signal.beat as PresenceBeat | undefined;
  if (beat) tabs.set(beat.conn, { ...beat, seenAt: Date.now() });
  if (tabs.size) hub.beats.set(signal.s, tabs);
  else hub.beats.delete(signal.s);
  publish(signal.s, presenceOf(signal.s));
}

/** Forgets tabs that stopped sending heartbeats and tells whoever is still there. */
function sweep() {
  const now = Date.now();
  for (const [sessionId, tabs] of hub.beats) {
    let dropped = false;
    for (const [conn, b] of tabs) {
      if (now - b.seenAt > STALE_MS || now - b.activeAt > GONE_MS) dropped = tabs.delete(conn) || dropped;
    }
    if (!tabs.size) hub.beats.delete(sessionId);
    if (dropped) publish(sessionId, presenceOf(sessionId));
  }
}

function start() {
  if (hub.started) return;
  hub.started = true;
  // Signals sent while the connection was down are lost, so after a reconnect every open page reloads its data.
  listen(SESSION_CHANNEL, onSignal, { onReconnect: () => hub.subscribers.forEach((_s, id) => publish(id, { type: "data" })) });
  setInterval(sweep, 10_000).unref();
}

/** Subscribes one browser to a session. Returns the function that unsubscribes it. */
export function subscribe(sessionId: string, send: Subscriber): () => void {
  start();
  const set = hub.subscribers.get(sessionId) ?? new Set<Subscriber>();
  hub.subscribers.set(sessionId, set);
  set.add(send);
  return () => {
    set.delete(send);
    if (!set.size) hub.subscribers.delete(sessionId);
  };
}
