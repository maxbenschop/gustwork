"use client";

import { useEffect, useState } from "react";
import { SERVER_ZONE, type TimeMode, timeText, timeTitle } from "@/lib/time";

/**
 * A date shown in the viewer's own time zone and locale, with the full date and time on hover.
 * Relative times ("4m ago") keep themselves current.
 *
 * Rendered in two passes: the server and the hydrating client both write the same UTC text, and
 * the viewer's own zone is used only after mount. React keeps the server's text during hydration,
 * so formatting locally from the first render would leave UTC on screen after a full page load.
 */
export function Time({ date, mode = "ago", className }: { date: Date | string | null | undefined; mode?: TimeMode; className?: string }) {
  const [mounted, setMounted] = useState(false);
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    setMounted(true);
    setNow(Date.now());
    if (mode !== "ago") return;
    const t = setInterval(() => setNow(Date.now()), 30_000);
    return () => clearInterval(t);
  }, [mode]);
  if (!date) return null;
  const d = typeof date === "string" ? new Date(date) : date;
  const zone = mounted ? undefined : SERVER_ZONE;
  return (
    // "ago" text depends on the clock, which differs between the server's render and hydration.
    <time dateTime={d.toISOString()} title={timeTitle(d, zone)} className={className} suppressHydrationWarning>
      {timeText(d, mode, now, zone)}
    </time>
  );
}
