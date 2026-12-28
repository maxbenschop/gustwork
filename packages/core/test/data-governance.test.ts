import { describe, expect, it } from "vitest";
import { auditEvent, auditJson, REDACTED, type StoredAuditEvent } from "../src/audit";
import {
  bucketObjectKey,
  datadogBody,
  hourStart,
  octetCounted,
  parseStreamConfig,
  retryDelayMs,
  signWebhook,
  splunkBody,
  splunkEventUrl,
  StreamConfigError,
  streamDestination,
  syslogMessage,
  verifyWebhook,
  webhookBody,
} from "../src/audit-stream";
import { redactDeep, redactionPatternProblem, redactor } from "../src/redact";
import { effectiveRetention, parseRetentionDays, retentionCutoff, retentionLabel } from "../src/retention";

const stored = (over: Partial<StoredAuditEvent> = {}): StoredAuditEvent => ({
  ...auditEvent({ action: "member.role_changed", target: { type: "person", id: "u-sam", name: "Sam Lee" }, changes: [{ field: "Role", before: "Member", after: "Admin" }] }, { organizationId: "o", actor: { id: "u-ana", name: "Ana Ruiz", kind: "person" }, ip: "10.0.0.1" }),
  id: "11111111-1111-4111-8111-111111111111",
  createdAt: new Date("2026-12-03T14:05:06.789Z"),
  ...over,
});

describe("audit stream destinations", () => {
  it("reads each kind from the form and refuses what would leak or never work", () => {
    expect(parseStreamConfig("webhook", { url: "https://siem.acme.com/hook/" })).toEqual({ kind: "webhook", url: "https://siem.acme.com/hook" });
    expect(() => parseStreamConfig("webhook", { url: "http://siem.acme.com" })).toThrow(StreamConfigError);
    expect(parseStreamConfig("webhook", { url: "http://localhost:9999" }, { allowHttp: true }).kind).toBe("webhook");
    expect(() => parseStreamConfig("webhook", { url: "https://user:pw@siem.acme.com" })).toThrow(/credentials/);
    expect(parseStreamConfig("s3", { bucket: "acme-audit", region: "eu-west-1", prefix: "/gustwork//audit/", accessKeyId: "AKIAEXAMPLE" })).toMatchObject({ prefix: "gustwork/audit", endpoint: "" });
    expect(() => parseStreamConfig("s3", { bucket: "Acme_Audit", region: "eu-west-1", accessKeyId: "x" })).toThrow(/bucket/);
    expect(parseStreamConfig("syslog", { host: "logs.acme.com", protocol: "tls" })).toEqual({ kind: "syslog", host: "logs.acme.com", port: 6514, protocol: "tls" });
    expect(parseStreamConfig("syslog", { host: "10.0.0.5", protocol: "udp" })).toMatchObject({ port: 514 });
    expect(() => parseStreamConfig("syslog", { host: "logs.acme.com; rm -rf" })).toThrow(/host/);
    expect(parseStreamConfig("splunk", { url: "https://splunk.acme.com:8088" })).toMatchObject({ sourcetype: "gustwork:audit", index: "" });
    expect(() => parseStreamConfig("datadog", { site: "evil.com" })).toThrow(/site/);
    expect(() => parseStreamConfig("ftp", {})).toThrow(/Choose/);
  });

  it("names the destination without its secret", () => {
    expect(streamDestination({ kind: "s3", bucket: "b", region: "eu-west-1", prefix: "p", endpoint: "", accessKeyId: "AKIA" })).toBe("s3://b/p/");
    expect(streamDestination({ kind: "syslog", host: "h", port: 6514, protocol: "tls" })).toBe("tls://h:6514");
  });
});

describe("what audit streams send", () => {
  const e = auditJson(stored());

  it("signs webhook bodies so receivers can check them and refuse replays", () => {
    const body = webhookBody([e]);
    expect(JSON.parse(body).events[0]).toMatchObject({ id: e.id, action: "member.role_changed", event: "Changed Sam Lee's role from Member to Admin" });
    const now = Date.parse("2026-12-03T14:06:00Z");
    const sig = signWebhook("whsec", body, now);
    expect(sig).toMatch(/^t=\d+,v1=[0-9a-f]{64}$/);
    expect(verifyWebhook("whsec", body, sig, now)).toBe(true);
    expect(verifyWebhook("other", body, sig, now)).toBe(false);
    expect(verifyWebhook("whsec", `${body} `, sig, now)).toBe(false);
    expect(verifyWebhook("whsec", body, sig, now + 10 * 60_000)).toBe(false);
  });

  it("writes RFC 5424 syslog with structured data, octet-counted for TCP and TLS", () => {
    const msg = syslogMessage(e, "gustwork-1");
    expect(msg.startsWith(`<109>1 2026-12-03T14:05:06.789Z gustwork-1 gustwork - member.role_changed [gustwork@32473 id="${e.id}" action="member.role_changed" actor="Ana Ruiz" source="web"] {`)).toBe(true);
    const denied = syslogMessage(auditJson(stored({ action: "access.denied", actorName: 'Eve "x]"' })), "h");
    expect(denied.startsWith("<108>")).toBe(true);
    expect(denied).toContain('actor="Eve \\"x\\]\\""');
    expect(octetCounted("héllo")).toBe("6 héllo");
  });

  it("uses Splunk HEC and Datadog intake formats", () => {
    const hec = JSON.parse(splunkBody([e], { index: "audit", sourcetype: "gustwork:audit" }, "h"));
    expect(hec).toMatchObject({ time: 1796306706.789, host: "h", index: "audit", sourcetype: "gustwork:audit", event: { id: e.id } });
    expect(splunkEventUrl("https://splunk.acme.com:8088/services/collector")).toBe("https://splunk.acme.com:8088/services/collector/event");
    const dd = JSON.parse(datadogBody([e], { service: "gustwork" }, "h"));
    expect(dd[0]).toMatchObject({ ddsource: "gustwork", service: "gustwork", message: e.event, status: "info", gustwork: { id: e.id } });
  });

  it("writes one bucket file per stream and UTC hour", () => {
    const hour = hourStart(new Date("2026-12-03T14:59:59Z"));
    expect(hour.toISOString()).toBe("2026-12-03T14:00:00.000Z");
    expect(bucketObjectKey("audit", hour, "s1")).toBe("audit/2026/12/03/14-s1.jsonl");
    expect(bucketObjectKey("", hour, "s1")).toBe("2026/12/03/14-s1.jsonl");
  });

  it("backs off from 30 seconds to an hour", () => {
    expect([1, 2, 3, 8, 20].map(retryDelayMs)).toEqual([30_000, 60_000, 120_000, 3_600_000, 3_600_000]);
  });
});

describe("retention settings", () => {
  it("keeps what has no period, and uses the defaults until changed", () => {
    expect(effectiveRetention(null)).toMatchObject({ messages: null, model_call_bodies: 30, archived_code_index: 30 });
    expect(effectiveRetention({ model_call_bodies: null, messages: 90 })).toMatchObject({ messages: 90, model_call_bodies: null });
    const now = new Date("2026-12-03T00:00:00Z");
    expect(retentionCutoff({ messages: 2 }, "messages", now)?.toISOString()).toBe("2026-12-01T00:00:00.000Z");
    expect(retentionCutoff({}, "messages", now)).toBeNull();
  });

  it("reads the form and refuses nonsense", () => {
    expect(parseRetentionDays("")).toBeNull();
    expect(parseRetentionDays("forever")).toBeNull();
    expect(parseRetentionDays(" 90 ")).toBe(90);
    expect(() => parseRetentionDays("0")).toThrow(RangeError);
    expect(() => parseRetentionDays("1.5")).toThrow(RangeError);
    expect(() => parseRetentionDays("99999")).toThrow(RangeError);
    expect(retentionLabel(1)).toBe("1 day");
    expect(retentionLabel(null)).toBe("Kept");
  });
});

describe("redaction", () => {
  const SK = "sk-";
  const KEY = `${SK}ant-api03-0123456789abcdefghij`;

  it("always replaces credentials, everywhere in the text", () => {
    const r = redactor(null);
    expect(r(`use ${KEY} and ${KEY}`)).toBe(`use ${REDACTED} and ${REDACTED}`);
    expect(r("-----BEGIN RSA PRIVATE KEY-----\nabc\n-----END RSA PRIVATE KEY-----\nrest")).toBe(`${REDACTED}\nrest`);
    expect(r("4111 1111 1111 1111")).toBe("4111 1111 1111 1111");
  });

  it("replaces GitHub's tokens whole, the short ones and the signed ones GitHub Apps get", () => {
    const r = redactor(null);
    const b64 = (o: unknown) => Buffer.from(JSON.stringify(o)).toString("base64url");
    // `ghs_<app id>_<JWT>`: about 520 characters, with underscores, dashes and two dots.
    const signed = `${"gh"}s_1234567_${b64({ alg: "RS256", typ: "JWT" })}.${b64({ iss: "github", exp: 1798329600, installation: 42 })}.${"Ab-9_".repeat(68)}ab`;
    const short = `${"gh"}s_${"aB3".repeat(12)}`;
    expect(r(`remote: https://x-access-token:${signed}@github.com/acme/api.git, then ${signed}.`)).toBe(`remote: https://x-access-token:${REDACTED}@github.com/acme/api.git, then ${REDACTED}.`);
    expect(r(`remote: https://x-access-token:${short}@github.com/acme/api.git, then ${short}.`)).toBe(`remote: https://x-access-token:${REDACTED}@github.com/acme/api.git, then ${REDACTED}.`);
  });

  it("replaces card numbers that pass the Luhn check, and the organization's patterns", () => {
    const r = redactor({ cardNumbers: true, patterns: ["CUST-\\d{6}", "("] });
    expect(r("card 4111 1111 1111 1111 or 4111-1111-1111-1112, order 1234567890123")).toBe(`card ${REDACTED} or 4111-1111-1111-1112, order 1234567890123`);
    expect(r("customer CUST-123456 called")).toBe(`customer ${REDACTED} called`);
    expect(redactDeep({ a: [`x ${KEY}`], n: 3, d: { m: "CUST-000001" } }, r)).toEqual({ a: [`x ${REDACTED}`], n: 3, d: { m: REDACTED } });
  });

  it("refuses patterns that are invalid, empty-matching or too many", () => {
    expect(redactionPatternProblem(["CUST-\\d+"])).toBeNull();
    expect(redactionPatternProblem(["("])).toMatch(/valid/);
    expect(redactionPatternProblem(["a*"])).toMatch(/empty/);
    expect(redactionPatternProblem(Array.from({ length: 21 }, (_, i) => `x${i}`))).toMatch(/At most/);
  });
});
