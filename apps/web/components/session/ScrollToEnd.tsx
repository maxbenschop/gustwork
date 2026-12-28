"use client";

import { useEffect, useRef } from "react";

/** Keeps a chat scrolled to the newest item, unless the reader has scrolled up. */
export function ScrollToEnd({ count }: { count: number }) {
  const ref = useRef<HTMLSpanElement>(null);
  const first = useRef(true);
  useEffect(() => {
    const el = ref.current;
    const box = el?.closest(".pane-body");
    if (!el || !box) return;
    const nearEnd = box.scrollHeight - box.scrollTop - box.clientHeight < 160;
    if (first.current || nearEnd) el.scrollIntoView({ block: "end" });
    first.current = false;
  }, [count]);
  return <span ref={ref} aria-hidden="true" />;
}
