"use client";

import { Plus } from "lucide-react";
import { useState } from "react";
import { CopyField } from "@/components/auth/CopyField";
import { FormDialog } from "@/components/Dialog";
import { useAction } from "@/components/forms";
import { useToast } from "@/components/Toast";
import type { ActionResult } from "@/lib/result";

type Kind = "webhook" | "s3" | "gcs" | "syslog" | "splunk" | "datadog";
const KINDS: { id: Kind; label: string; hint: string }[] = [
  { id: "webhook", label: "HTTPS webhook", hint: "Batches of events as JSON, signed with HMAC-SHA256, within seconds." },
  { id: "splunk", label: "Splunk HTTP Event Collector", hint: "Events to HEC with a token, within seconds." },
  { id: "datadog", label: "Datadog Logs", hint: "Events to Datadog's log intake with an API key, within seconds." },
  { id: "syslog", label: "Syslog", hint: "RFC 5424 messages over TLS, TCP or UDP, within seconds." },
  { id: "s3", label: "Amazon S3 (or S3-compatible)", hint: "One JSON Lines file per hour, a few minutes after the hour." },
  { id: "gcs", label: "Google Cloud Storage", hint: "One JSON Lines file per hour, a few minutes after the hour." },
];

/** "Add stream": the fields follow the kind. A webhook's signing secret is made by Gustwork and shown once, here. */
export function AddStreamDialog({ unavailable, hosted, add }: { unavailable: string | null; hosted: boolean; add: (fd: FormData) => Promise<ActionResult<{ secret: string | null }>> }) {
  const [kind, setKind] = useState<Kind>("webhook");
  const [secret, setSecret] = useState<string | null>(null);
  const input = (name: string, label: string, opts: { placeholder?: string; required?: boolean; hint?: string; type?: string; code?: boolean } = {}) => (
    <label className="field" key={name}>
      {label}
      <input name={name} type={opts.type ?? "text"} className={`input${opts.code ? " code" : ""}`} placeholder={opts.placeholder} required={opts.required} autoComplete="off" />
      {opts.hint && <span className="hint">{opts.hint}</span>}
    </label>
  );
  const secretField = (label: string, hint: string, required: boolean, textarea = false) => (
    <label className="field" key="secret">
      {label}
      {textarea ? <textarea name="secret" className="input code" rows={4} required={required} /> : <input name="secret" type="password" className="input" autoComplete="off" required={required} />}
      <span className="hint">{hint} Encrypted like model provider keys; it can&apos;t be viewed again. A secret store reference (vault://…) works too.</span>
    </label>
  );
  return (
    <>
      <FormDialog
        trigger={
          <>
            <Plus size={14} strokeWidth={2.5} /> Add stream
          </>
        }
        unavailable={unavailable}
        title="Stream the audit log"
        description="Every event from now on goes to this destination as well. Events already in the log aren't sent; export them from the audit log."
        submitLabel="Add stream"
        pendingLabel="Adding…"
        successMessage="Stream added. Send a test event to check it."
        action={async (fd) => {
          const r = await add(fd);
          if (r.ok && r.data.secret) setSecret(r.data.secret);
          return r;
        }}
      >
        <label className="field">
          Destination
          <select name="kind" className="select" value={kind} onChange={(e) => setKind(e.target.value as Kind)}>
            {KINDS.map((k) => (
              <option key={k.id} value={k.id}>
                {k.label}
              </option>
            ))}
          </select>
          <span className="hint">{KINDS.find((k) => k.id === kind)!.hint}</span>
        </label>
        {input("name", "Name", { placeholder: "Security SIEM" })}
        {kind === "webhook" && [input("url", "URL", { placeholder: "https://siem.acme.com/gustwork", required: true, type: "url", code: true, hint: "Gustwork POSTs { \"events\": [...] } with a gustwork-signature header. Answer with any 2xx." })]}
        {kind === "splunk" && [
          input("url", "HEC URL", { placeholder: "https://splunk.acme.com:8088", required: true, type: "url", code: true }),
          input("index", "Index", { placeholder: "Leave empty for the token's default" }),
          input("sourcetype", "Source type", { placeholder: "gustwork:audit" }),
          secretField("HEC token", "", true),
        ]}
        {kind === "datadog" && [
          <label className="field" key="site">
            Site
            <select name="site" className="select" defaultValue="datadoghq.com">
              {["datadoghq.com", "datadoghq.eu", "us3.datadoghq.com", "us5.datadoghq.com", "ap1.datadoghq.com", "ddog-gov.com"].map((s) => (
                <option key={s}>{s}</option>
              ))}
            </select>
          </label>,
          input("service", "Service", { placeholder: "gustwork" }),
          secretField("API key", "", true),
        ]}
        {kind === "syslog" && [
          input("host", "Host", { placeholder: "logs.acme.com", required: true, code: true }),
          <label className="field" key="protocol">
            Protocol
            <select name="protocol" className="select" defaultValue="tls">
              <option value="tls">TLS (RFC 5425), port 6514</option>
              <option value="tcp">TCP (RFC 6587), port 514</option>
              <option value="udp">UDP (RFC 5426), port 514</option>
            </select>
            <span className="hint">TCP and UDP send names and IP addresses unencrypted. Use them only on a network you trust.</span>
          </label>,
          input("port", "Port", { placeholder: "Default for the protocol", type: "number" }),
        ]}
        {kind === "s3" && [
          input("bucket", "Bucket", { placeholder: "acme-audit-logs", required: true, code: true }),
          input("region", "Region", { placeholder: "eu-west-1", required: true, code: true }),
          input("prefix", "Prefix", { placeholder: "gustwork/audit", code: true }),
          input("endpoint", "Endpoint", { placeholder: "Only for S3-compatible storage (MinIO, R2)", type: "url", code: true }),
          input("accessKeyId", "Access key ID", { code: true, hint: hosted ? "Of an IAM user that may only s3:PutObject to this prefix." : "Leave empty to use the worker's own AWS identity (an IAM role). Otherwise an IAM user that may only s3:PutObject to this prefix." }),
          secretField("Secret access key", "", false),
        ]}
        {kind === "gcs" && [
          input("bucket", "Bucket", { placeholder: "acme-audit-logs", required: true, code: true }),
          input("prefix", "Prefix", { placeholder: "gustwork/audit", code: true }),
          secretField(
            "Service account key (JSON)",
            hosted ? "A service account that may only create objects in this bucket (roles/storage.objectCreator)." : "Leave empty to use the worker's own Google Cloud identity. Otherwise a service account with roles/storage.objectCreator on the bucket.",
            hosted,
            true,
          ),
        ]}
      </FormDialog>
      {secret && (
        <div className="form-note stack" role="status" style={{ gap: 8, marginTop: 12 }}>
          <p>
            <strong>Copy the signing secret now.</strong> It can&apos;t be shown again. Your receiver checks each request&apos;s gustwork-signature header with it (docs/audit-log.md has an example).
          </p>
          <div className="field">
            Signing secret
            <CopyField value={secret} label="Webhook signing secret" />
          </div>
          <div>
            <button type="button" className="btn btn-ghost" onClick={() => setSecret(null)}>
              I&apos;ve copied it
            </button>
          </div>
        </div>
      )}
    </>
  );
}

/** "Send test event": says right away whether the destination accepted it. */
export function TestStreamButton({ test }: { test: () => Promise<ActionResult<{ ok: boolean; message: string }>> }) {
  const toast = useToast();
  const { run, pending } = useAction();
  return (
    <button
      type="button"
      className="btn btn-ghost"
      disabled={pending}
      aria-busy={pending || undefined}
      onClick={() =>
        run(async () => {
          const r = await test();
          if (r.ok) toast(r.data.message, { tone: r.data.ok ? undefined : "bad" });
          return r;
        })
      }
    >
      {pending ? "Sending…" : "Send test event"}
    </button>
  );
}
