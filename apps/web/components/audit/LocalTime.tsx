"use client";

import { useEffect, useState } from "react";

const utc = (d: Date) => `${d.toISOString().slice(0, 16).replace("T", " ")} UTC`;

function local(d: Date, withSeconds: boolean) {
  const sameYear = d.getFullYear() === new Date().getFullYear();
  return d.toLocaleString(undefined, {
    month: "short",
    day: "numeric",
    year: sameYear ? undefined : "numeric",
    hour: "2-digit",
    minute: "2-digit",
    second: withSeconds ? "2-digit" : undefined,
  });
}

/**
 * A time in the viewer's own time zone, with UTC on hover. The server renders UTC
 * (it can't know the viewer's zone); the browser swaps in local time after loading.
 */
export function LocalTime({ iso, seconds = false }: { iso: string; seconds?: boolean }) {
  const d = new Date(iso);
  const [text, setText] = useState(utc(d));
  useEffect(() => setText(local(new Date(iso), seconds)), [iso, seconds]);
  return (
    <time dateTime={iso} title={utc(d)}>
      {text}
    </time>
  );
}
