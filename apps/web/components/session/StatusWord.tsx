"use client";

import { useEffect, useState } from "react";
import { WorkingTick } from "@/components/StatusIcon";

const WORDS = ["Thinking", "Noodling", "Reading", "Connecting the dots", "Thinking"];

/** The small rotating status line while an agent works. */
export function StatusWord() {
  const [i, setI] = useState(0);
  useEffect(() => {
    if (window.matchMedia("(prefers-reduced-motion: reduce)").matches) return;
    const t = setInterval(() => setI((n) => (n + 1) % WORDS.length), 2600);
    return () => clearInterval(t);
  }, []);
  return (
    <div className="status-word" aria-live="polite">
      <WorkingTick />
      {WORDS[i]}…
    </div>
  );
}
