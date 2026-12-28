"use client";

import { RefreshCw } from "lucide-react";
import { useRouter } from "next/navigation";
import { useCallback, useEffect, useRef, useState } from "react";
import { countChanges } from "@/lib/my-work";

/**
 * Keeps Home live without moving rows under the pointer. Polls the row signature;
 * when something changed it refreshes in place, unless the pointer or focus is inside
 * a [data-live-hold] table. Then it shows an "N updates" pill instead, which refreshes
 * on click. The pill is announced politely and never takes focus.
 */
export function LiveUpdates({ rows, busyMs = 4000, idleMs = 15000, busy }: { rows: Record<string, string>; busyMs?: number; idleMs?: number; busy: boolean }) {
  const router = useRouter();
  const [pending, setPending] = useState(0);
  const held = useRef(false);
  const baseline = useRef(rows);

  // A new server render is the new baseline.
  useEffect(() => {
    baseline.current = rows;
    setPending(0);
  }, [rows]);

  const refresh = useCallback(() => {
    setPending(0);
    router.refresh();
  }, [router]);

  useEffect(() => {
    const inHold = (t: EventTarget | null) => t instanceof Element && !!t.closest("[data-live-hold]");
    const update = () => {
      const hovered = document.querySelectorAll("[data-live-hold]:hover").length > 0;
      held.current = hovered || inHold(document.activeElement);
    };
    // pointerleave doesn't bubble, so listen for pointerout. A null relatedTarget means the
    // pointer left the window, where :hover can still match for this event.
    const out = (e: PointerEvent) => {
      if (e.relatedTarget === null) held.current = inHold(document.activeElement);
      else update();
    };
    document.addEventListener("pointerover", update);
    document.addEventListener("pointerout", out);
    document.addEventListener("focusin", update);
    const later = () => setTimeout(update, 0);
    document.addEventListener("focusout", later);
    return () => {
      document.removeEventListener("focusout", later);
      document.removeEventListener("pointerover", update);
      document.removeEventListener("pointerout", out);
      document.removeEventListener("focusin", update);
    };
  }, []);

  useEffect(() => {
    let stopped = false;
    const tick = async () => {
      if (document.visibilityState !== "visible") return;
      try {
        const res = await fetch("/api/my-work", { cache: "no-store" });
        if (!res.ok || stopped) return;
        const { rows: next } = (await res.json()) as { rows: Record<string, string> };
        const changed = countChanges(baseline.current, next);
        if (!changed) return setPending(0);
        if (held.current) setPending(changed);
        else refresh();
      } catch {
        // Offline or the server is restarting: try again on the next tick.
      }
    };
    const t = setInterval(tick, busy ? busyMs : idleMs);
    return () => {
      stopped = true;
      clearInterval(t);
    };
  }, [busy, busyMs, idleMs, refresh]);

  return (
    <div className="live-pill-slot" aria-live="polite">
      {pending > 0 && (
        <button type="button" className="btn live-pill" onClick={refresh}>
          <RefreshCw size={14} />
          {pending === 1 ? "1 update" : `${pending} updates`}
        </button>
      )}
    </div>
  );
}
