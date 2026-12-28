/**
 * Audit stream adapters (HALL-68, docs/audit-log.md "Streaming"): the `AuditSink` for each kind of
 * destination. The bytes they send come from @gustwork/core (audit-stream.ts); here is only how
 * they get there. The worker builds one per stream and delivery attempt.
 */

import { createHash } from "node:crypto";
import { connect as netConnect, type Socket } from "node:net";
import { createSocket } from "node:dgram";
import { connect as tlsConnect } from "node:tls";
import {
  datadogBody,
  datadogIntakeUrl,
  jsonLines,
  octetCounted,
  signWebhook,
  splunkBody,
  splunkEventUrl,
  syslogMessage,
  WEBHOOK_SIGNATURE_HEADER,
  webhookBody,
  type AuditJson,
  type AuditSink,
  type AuditStreamConfig,
  type GcsStreamConfig,
  type S3StreamConfig,
  type SyslogStreamConfig,
} from "@gustwork/core";
import { CloudCredentials, signAws } from "@gustwork/gateway";

export interface SinkOptions {
  /** For HTTP destinations: `tenantFetch` on hosted, so a stream can't reach the install's own network. */
  fetch?: typeof fetch;
  /** Names this install in syslog, HEC and Datadog. */
  hostname?: string;
  now?: () => number;
  /** For S3 and GCS: tokens and keys, cached between deliveries. */
  credentials?: CloudCredentials;
  /** For syslog: refuses private addresses on hosted (`resolvePublic` from @gustwork/egress/guard). Returns the address to connect to. */
  resolveHost?: (host: string) => Promise<string>;
  timeoutMs?: number;
}

/** A delivery failed. The message says why, without the secret, for the stream's "Last error". */
export class DeliveryError extends Error {
  override name = "DeliveryError";
}

const USER_AGENT = "Gustwork-Audit-Stream/1";

/** Builds the sink for a stream. `secret` is the decrypted secret the stream stores, or null. */
export function createSink(stream: { id: string; config: AuditStreamConfig; secret: string | null }, opts: SinkOptions = {}): AuditSink {
  const fetchImpl = opts.fetch ?? fetch;
  const now = opts.now ?? Date.now;
  const host = opts.hostname ?? "gustwork";
  const timeoutMs = opts.timeoutMs ?? 15_000;
  const c = stream.config;

  const post = async (url: string, headers: Record<string, string>, body: string | Uint8Array, method = "POST") => {
    let res: Response;
    try {
      res = await fetchImpl(url, { method, headers: { "user-agent": USER_AGENT, ...headers }, body: typeof body === "string" ? body : new Uint8Array(body), signal: AbortSignal.timeout(timeoutMs), redirect: "manual" });
    } catch (err) {
      throw new DeliveryError(`couldn't reach ${new URL(url).host}: ${err instanceof Error ? err.message : String(err)}`);
    }
    if (res.status < 200 || res.status >= 300) {
      const text = (await res.text().catch(() => "")).replace(/\s+/g, " ").slice(0, 200);
      throw new DeliveryError(`${new URL(url).host} answered ${res.status}${text ? `: ${text}` : ""}`);
    }
    await res.body?.cancel().catch(() => {});
  };
  const need = (what: string) => {
    if (!stream.secret) throw new DeliveryError(`no ${what} is stored for this stream`);
    return stream.secret;
  };

  switch (c.kind) {
    case "webhook":
      return {
        async send(events) {
          const body = webhookBody(events);
          await post(c.url, { "content-type": "application/json", [WEBHOOK_SIGNATURE_HEADER]: signWebhook(need("signing secret"), body, now()) }, body);
        },
      };
    case "splunk":
      return {
        async send(events) {
          await post(splunkEventUrl(c.url), { "content-type": "application/json", authorization: `Splunk ${need("HEC token")}` }, splunkBody(events, c, host));
        },
      };
    case "datadog":
      return {
        async send(events) {
          await post(datadogIntakeUrl(c.site), { "content-type": "application/json", "dd-api-key": need("API key") }, datadogBody(events, c, host));
        },
      };
    case "s3":
      return {
        async send(events, o) {
          await putS3(c, stream, o?.objectKey, jsonLines(events), { post, now, credentials: opts.credentials });
        },
      };
    case "gcs":
      return {
        async send(events, o) {
          await putGcs(c, stream, o?.objectKey, jsonLines(events), { post, credentials: opts.credentials });
        },
      };
    case "syslog":
      return {
        async send(events) {
          await sendSyslog(c, events.map((e) => syslogMessage(e, host)), { resolveHost: opts.resolveHost, timeoutMs });
        },
      };
  }
}

type Post = (url: string, headers: Record<string, string>, body: string | Uint8Array, method?: string) => Promise<void>;

async function putS3(c: S3StreamConfig, stream: { id: string; secret: string | null }, key: string | undefined, body: string, o: { post: Post; now: () => number; credentials?: CloudCredentials }) {
  if (!key) throw new DeliveryError("no object key for the bucket");
  const credentials = o.credentials ?? new CloudCredentials();
  let creds;
  try {
    creds = await credentials.aws(
      c.accessKeyId ? { providerId: `audit-stream:${stream.id}`, settings: { auth: "key", accessKeyId: c.accessKeyId }, apiKey: stream.secret ?? "" } : { providerId: `audit-stream:${stream.id}`, settings: { auth: "environment", region: c.region }, apiKey: "" },
    );
  } catch (err) {
    throw new DeliveryError(`no AWS credentials: ${err instanceof Error ? err.message : String(err)}`);
  }
  const url = c.endpoint ? `${c.endpoint}/${c.bucket}/${key}` : `https://${c.bucket}.s3.${c.region}.amazonaws.com/${key}`;
  const bytes = Buffer.from(body, "utf8");
  const headers = signAws({
    method: "PUT",
    url,
    headers: { "content-type": "application/x-ndjson", "x-amz-content-sha256": createHash("sha256").update(bytes).digest("hex") },
    body: bytes,
    credentials: creds,
    region: c.region,
    service: "s3",
    now: o.now(),
  });
  await o.post(url, headers, bytes, "PUT");
}

async function putGcs(c: GcsStreamConfig, stream: { id: string; secret: string | null }, key: string | undefined, body: string, o: { post: Post; credentials?: CloudCredentials }) {
  if (!key) throw new DeliveryError("no object key for the bucket");
  const credentials = o.credentials ?? new CloudCredentials();
  let token: string;
  try {
    token = await credentials.google(stream.secret ? { providerId: `audit-stream:${stream.id}`, settings: { auth: "key" }, apiKey: stream.secret } : { providerId: `audit-stream:${stream.id}`, settings: { auth: "environment" }, apiKey: "" });
  } catch (err) {
    throw new DeliveryError(`no Google Cloud credentials: ${err instanceof Error ? err.message : String(err)}`);
  }
  const url = `https://storage.googleapis.com/upload/storage/v1/b/${encodeURIComponent(c.bucket)}/o?uploadType=media&name=${encodeURIComponent(key)}`;
  await o.post(url, { authorization: `Bearer ${token}`, "content-type": "application/x-ndjson" }, body);
}

/** Largest syslog datagram sent over UDP; longer messages are cut (RFC 5426 asks receivers for at least 2048). */
const UDP_MAX = 8192;

async function sendSyslog(c: SyslogStreamConfig, messages: string[], o: { resolveHost?: (host: string) => Promise<string>; timeoutMs: number }) {
  const host = c.host.replace(/^\[|\]$/g, "");
  let address: string;
  try {
    address = o.resolveHost ? await o.resolveHost(host) : host;
  } catch (err) {
    throw new DeliveryError(`${host}: ${err instanceof Error ? err.message : String(err)}`);
  }
  if (c.protocol === "udp") {
    const socket = createSocket(address.includes(":") ? "udp6" : "udp4");
    try {
      for (const m of messages) {
        const buf = Buffer.from(m, "utf8").subarray(0, UDP_MAX);
        await new Promise<void>((resolve, reject) => socket.send(buf, c.port, address, (err) => (err ? reject(new DeliveryError(`syslog ${host}:${c.port}: ${err.message}`)) : resolve())));
      }
    } finally {
      socket.close();
    }
    return;
  }
  const data = messages.map(octetCounted).join("");
  await new Promise<void>((resolve, reject) => {
    let settled = false;
    const done = (err?: Error) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (err) {
        socket.destroy();
        reject(new DeliveryError(`syslog ${host}:${c.port}: ${err.message}`));
      } else resolve();
    };
    // Syslog has no acknowledgement: sent means every byte was handed to the connection (`finish`).
    const write = () =>
      socket.end(data, () => {
        done();
        socket.destroySoon?.();
      });
    const socket: Socket =
      c.protocol === "tls" ? tlsConnect({ host: address, port: c.port, servername: /^[\d.]+$|:/.test(host) ? undefined : host }, write) : netConnect({ host: address, port: c.port }, write);
    const timer = setTimeout(() => done(new Error("timed out")), o.timeoutMs);
    socket.on("error", (err) => done(err));
    socket.on("close", () => done(new Error("the connection closed before everything was sent")));
    socket.resume();
  });
}

export type { AuditJson };
