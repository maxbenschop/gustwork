import { createServer as createHttpServer, type IncomingMessage } from "node:http";
import { createServer as createTcpServer } from "node:net";
import { createSocket } from "node:dgram";
import type { AddressInfo } from "node:net";
import { auditEvent, auditJson, verifyWebhook, WEBHOOK_SIGNATURE_HEADER, type AuditJson } from "@gustwork/core";
import { CloudCredentials } from "@gustwork/gateway";
import { afterEach, describe, expect, it } from "vitest";
import { createSink, DeliveryError } from "../src/index";

const event: AuditJson = auditJson({
  ...auditEvent({ action: "provider.added", target: { type: "provider", id: "p1", name: "Anthropic" } }, { organizationId: "o", actor: { id: "u1", name: "Ana Ruiz", kind: "person" }, ip: "10.0.0.1" }),
  id: "11111111-1111-4111-8111-111111111111",
  createdAt: new Date("2026-12-03T14:05:06Z"),
});

const closers: (() => void)[] = [];
afterEach(() => closers.splice(0).forEach((c) => c()));

const read = (req: IncomingMessage) => new Promise<string>((r) => {
  let body = "";
  req.on("data", (c) => (body += c));
  req.on("end", () => r(body));
});

async function httpServer(status = 200) {
  const got: { url: string; method: string; headers: IncomingMessage["headers"]; body: string }[] = [];
  const server = createHttpServer(async (req, res) => {
    got.push({ url: req.url!, method: req.method!, headers: req.headers, body: await read(req) });
    res.writeHead(status).end(status === 200 ? "ok" : "nope");
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  closers.push(() => server.close());
  return { base: `http://127.0.0.1:${(server.address() as AddressInfo).port}`, got };
}

describe("HTTP destinations", () => {
  it("posts signed webhooks a receiver can verify", async () => {
    const { base, got } = await httpServer();
    await createSink({ id: "s1", config: { kind: "webhook", url: `${base}/hook` }, secret: "whsec" }).send([event]);
    expect(got).toHaveLength(1);
    expect(JSON.parse(got[0]!.body)).toEqual({ events: [event] });
    expect(verifyWebhook("whsec", got[0]!.body, String(got[0]!.headers[WEBHOOK_SIGNATURE_HEADER]), Date.now())).toBe(true);
  });

  it("fails with the status and a short reason, never the secret", async () => {
    const { base } = await httpServer(500);
    const err = await createSink({ id: "s1", config: { kind: "splunk", url: base, index: "", sourcetype: "gustwork:audit" }, secret: "hec-secret" }).send([event]).catch((e: Error) => e);
    expect(err).toBeInstanceOf(DeliveryError);
    expect((err as Error).message).toMatch(/answered 500: nope/);
    expect((err as Error).message).not.toContain("hec-secret");
  });

  it("uses Splunk's and Datadog's own authentication", async () => {
    const { base, got } = await httpServer();
    await createSink({ id: "s1", config: { kind: "splunk", url: base, index: "audit", sourcetype: "gustwork:audit" }, secret: "hec" }, { hostname: "gw" }).send([event]);
    expect(got[0]).toMatchObject({ url: "/services/collector/event", headers: { authorization: "Splunk hec" } });
    const urls: string[] = [];
    const fakeFetch = (async (url: string, init: RequestInit) => {
      urls.push(url);
      expect((init.headers as Record<string, string>)["dd-api-key"]).toBe("dd");
      return new Response("{}", { status: 202 });
    }) as unknown as typeof fetch;
    await createSink({ id: "s1", config: { kind: "datadog", site: "datadoghq.eu", service: "gustwork" }, secret: "dd" }, { fetch: fakeFetch }).send([event]);
    expect(urls).toEqual(["https://http-intake.logs.datadoghq.eu/api/v2/logs"]);
  });

  it("puts one JSON Lines object per hour in S3, signed with SigV4", async () => {
    const calls: { url: string; init: RequestInit }[] = [];
    const fakeFetch = (async (url: string, init: RequestInit) => (calls.push({ url, init }), new Response("", { status: 200 }))) as unknown as typeof fetch;
    const sink = createSink(
      { id: "s1", config: { kind: "s3", bucket: "acme-audit", region: "eu-west-1", prefix: "gw", endpoint: "", accessKeyId: "AKIDEXAMPLE" }, secret: "secret" },
      { fetch: fakeFetch, now: () => Date.parse("2026-12-03T15:06:00Z") },
    );
    await sink.send([event, event], { objectKey: "gw/2026/12/03/14-s1.jsonl" });
    expect(calls[0]!.url).toBe("https://acme-audit.s3.eu-west-1.amazonaws.com/gw/2026/12/03/14-s1.jsonl");
    expect(calls[0]!.init.method).toBe("PUT");
    const headers = calls[0]!.init.headers as Record<string, string>;
    expect(headers.authorization).toMatch(/^AWS4-HMAC-SHA256 Credential=AKIDEXAMPLE\/20261203\/eu-west-1\/s3\/aws4_request, SignedHeaders=content-type;host;x-amz-content-sha256;x-amz-date, Signature=[0-9a-f]{64}$/);
    expect(Buffer.from(calls[0]!.init.body as Uint8Array).toString().split("\n")).toHaveLength(3);
  });

  it("uploads to GCS with the service account's token", async () => {
    const calls: string[] = [];
    const credentials = { google: async () => "ya29.token" } as unknown as CloudCredentials;
    const fakeFetch = (async (url: string, init: RequestInit) => {
      calls.push(url);
      expect((init.headers as Record<string, string>).authorization).toBe("Bearer ya29.token");
      return new Response("{}", { status: 200 });
    }) as unknown as typeof fetch;
    await createSink({ id: "s1", config: { kind: "gcs", bucket: "acme-audit", prefix: "" }, secret: "{}" }, { fetch: fakeFetch, credentials }).send([event], { objectKey: "2026/12/03/14-s1.jsonl" });
    expect(calls).toEqual(["https://storage.googleapis.com/upload/storage/v1/b/acme-audit/o?uploadType=media&name=2026%2F12%2F03%2F14-s1.jsonl"]);
  });
});

describe("syslog", () => {
  it("sends octet-counted RFC 5424 messages over TCP", async () => {
    let received = "";
    const done = new Promise<void>((resolve) => {
      const server = createTcpServer((sock) => {
        sock.on("data", (d) => (received += d));
        sock.on("end", () => resolve());
      });
      server.listen(0, "127.0.0.1");
      closers.push(() => server.close());
      server.on("listening", async () => {
        const port = (server.address() as AddressInfo).port;
        await createSink({ id: "s1", config: { kind: "syslog", host: "127.0.0.1", port, protocol: "tcp" }, secret: null }, { hostname: "gw" }).send([event, event]);
      });
    });
    await done;
    const first = received.match(/^(\d+) /)!;
    const msg = received.slice(first[0].length, first[0].length + Number(first[1]));
    expect(msg).toMatch(/^<109>1 2026-12-03T14:05:06.000Z gw gustwork - provider.added \[gustwork@32473 /);
    expect(received.length).toBe(2 * (first[0].length + Number(first[1])));
  });

  it("sends one datagram per event over UDP", async () => {
    const socket = createSocket("udp4");
    const got: string[] = [];
    await new Promise<void>((r) => socket.bind(0, "127.0.0.1", r));
    closers.push(() => socket.close());
    const two = new Promise<void>((resolve) => socket.on("message", (m) => (got.push(m.toString()), got.length === 2 && resolve())));
    await createSink({ id: "s1", config: { kind: "syslog", host: "127.0.0.1", port: socket.address().port, protocol: "udp" }, secret: null }).send([event, event]);
    await two;
    expect(got[0]).toMatch(/^<109>1 /);
  });

  it("reports a refused connection", async () => {
    const err = await createSink({ id: "s1", config: { kind: "syslog", host: "127.0.0.1", port: 1, protocol: "tcp" }, secret: null }, { timeoutMs: 2000 }).send([event]).catch((e: Error) => e);
    expect(err).toBeInstanceOf(DeliveryError);
  });
});
