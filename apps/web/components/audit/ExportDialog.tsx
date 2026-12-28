"use client";

import { Download, X } from "lucide-react";
import { useRef, useState } from "react";

/**
 * "Export": downloads the events matching the current filters as CSV or JSON Lines.
 * A plain GET form, so the browser handles the download and the server streams it.
 */
export function ExportDialog({ params, count }: { params: [string, string][]; count: number }) {
  const ref = useRef<HTMLDialogElement>(null);
  const [status, setStatus] = useState("");
  const label = `Export ${count.toLocaleString("en")} ${count === 1 ? "event" : "events"}`;
  return (
    <>
      <button type="button" className="btn btn-md" onClick={() => (setStatus(""), ref.current?.showModal())}>
        <Download size={14} strokeWidth={2.25} /> Export
      </button>
      <p className="sr-only" role="status" aria-live="polite">
        {status}
      </p>
      <dialog ref={ref} className="dialog" aria-labelledby="export-title">
        <form
          method="get"
          action="/admin/audit/export"
          onSubmit={() => {
            setStatus(`Downloading ${count.toLocaleString("en")} events. Your browser shows the progress.`);
            ref.current?.close();
          }}
        >
          <div className="dialog-head">
            <h2 className="dialog-title" id="export-title">
              Export audit log
            </h2>
            <button type="button" className="btn btn-ghost btn-icon" aria-label="Close" onClick={() => ref.current?.close()}>
              <X size={16} />
            </button>
          </div>
          <div className="dialog-body">
            <p className="muted">Exports the events that match the current filters. Times are in UTC (ISO 8601). Keys and secrets are never in the log.</p>
            {params.map(([k, v]) => (
              <input key={k} type="hidden" name={k} value={v} />
            ))}
            <fieldset className="stack" style={{ gap: 8, border: 0, padding: 0, margin: 0 }}>
              <legend className="field" style={{ marginBottom: 8 }}>
                Format
              </legend>
              <label className="choice-row">
                <input type="radio" name="format" value="csv" defaultChecked />
                <span>
                  <strong>CSV</strong>
                  <span className="muted" style={{ display: "block" }}>
                    For spreadsheets and compliance evidence.
                  </span>
                </span>
              </label>
              <label className="choice-row">
                <input type="radio" name="format" value="jsonl" />
                <span>
                  <strong>JSON Lines</strong>
                  <span className="muted" style={{ display: "block" }}>
                    One event per line, with every field. For log pipelines and SIEMs.
                  </span>
                </span>
              </label>
            </fieldset>
          </div>
          <div className="dialog-foot">
            <button type="button" className="btn btn-md" onClick={() => ref.current?.close()}>
              Cancel
            </button>
            <button type="submit" className="btn btn-md btn-primary" disabled={count === 0}>
              {label}
            </button>
          </div>
        </form>
      </dialog>
    </>
  );
}
