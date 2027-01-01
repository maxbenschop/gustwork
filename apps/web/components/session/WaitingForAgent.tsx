"use client";

import { useEffect, useState } from "react";
import { QueuedIcon } from "@/components/StatusIcon";

/** A run that starts within this time never shows as waiting, so the line doesn't flash when an agent is free. */
export const SHOW_AFTER_MS = 2000;

/** What a queued run waits for. `ahead` is null when its place in the queue can't be told. */
export function waitingText(ahead: number | null): string {
  if (ahead === null) return "Waiting for a free agent.";
  if (ahead === 0) return "Waiting for a free agent. This run is next.";
  return `Waiting for a free agent. ${ahead === 1 ? "1 run is" : `${ahead} runs are`} ahead of this one.`;
}

/** In place of the status word while nothing works on the run yet. It stands still: only a working agent moves. */
export function WaitingForAgent({ ahead, waitedMs }: { ahead: number | null; waitedMs: number }) {
  const [shown, setShown] = useState(waitedMs >= SHOW_AFTER_MS);
  useEffect(() => {
    if (shown) return;
    const t = setTimeout(() => setShown(true), Math.max(0, SHOW_AFTER_MS - waitedMs));
    return () => clearTimeout(t);
  }, [shown, waitedMs]);
  return (
    <div className="status-waiting" role="status">
      {shown && (
        <>
          <QueuedIcon />
          {waitingText(ahead)}
        </>
      )}
    </div>
  );
}
