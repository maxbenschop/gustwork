"use client";

import { useEffect, useState } from "react";

/** Time zone input. When none is saved, it fills in the browser's and asks you to confirm by saving. */
export function TimezoneField({ saved }: { saved: string | null }) {
  const [value, setValue] = useState(saved ?? "");
  const [detected, setDetected] = useState(false);
  const [zones, setZones] = useState<string[]>([]);
  useEffect(() => {
    if (!saved) {
      const tz = Intl.DateTimeFormat().resolvedOptions().timeZone;
      if (tz) {
        setValue(tz);
        setDetected(true);
      }
    }
    try {
      setZones(Intl.supportedValuesOf("timeZone"));
    } catch {}
  }, [saved]);
  return (
    <label className="field">
      Time zone
      <input name="timezone" className="input" list="gustwork-timezones" value={value} onChange={(e) => setValue(e.target.value)} placeholder="Europe/Amsterdam" autoComplete="off" />
      <datalist id="gustwork-timezones">
        {zones.map((z) => (
          <option key={z} value={z} />
        ))}
      </datalist>
      <span className="hint">{detected ? "Detected from your browser. Save to confirm." : saved ? "Work hours and digests use this time zone." : "Until you set one, UTC is used."}</span>
    </label>
  );
}
