import { createServer, type AddressInfo, type Server } from "node:net";
import type { SmtpSettings } from "@gustwork/core";
import nodemailer from "nodemailer";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { SMTP_TIMEOUTS, sendMail, transportOptions } from "../src/smtp";

/**
 * A mail server just good enough for nodemailer: AUTH PLAIN takes `apikey` / `right-password`
 * and answers anything else with a 535 that echoes the AUTH line back, as some servers do.
 */
let server: Server;
let port = 0;
const received: string[] = [];

beforeAll(async () => {
  server = createServer((socket) => {
    let data = false;
    let body = "";
    const say = (line: string) => socket.write(`${line}\r\n`);
    say("220 test ESMTP");
    let buffer = "";
    socket.on("data", (chunk) => {
      buffer += chunk.toString("utf8");
      let i: number;
      while ((i = buffer.indexOf("\r\n")) >= 0) {
        const line = buffer.slice(0, i);
        buffer = buffer.slice(i + 2);
        if (data) {
          if (line === ".") {
            data = false;
            received.push(body);
            say("250 queued");
          } else body += `${line}\n`;
          continue;
        }
        const [verb] = line.split(" ");
        switch (verb!.toUpperCase()) {
          case "EHLO":
            say("250-test");
            say("250 AUTH PLAIN LOGIN");
            break;
          case "AUTH": {
            const token = line.split(" ")[2] ?? "";
            const ok = Buffer.from(token, "base64").toString("utf8") === "\u0000apikey\u0000right-password";
            say(ok ? "235 accepted" : `535 5.7.8 Authentication failed for ${line}`);
            break;
          }
          case "DATA":
            data = true;
            body = "";
            say("354 go ahead");
            break;
          case "QUIT":
            say("221 bye");
            socket.end();
            break;
          default:
            say("250 ok");
        }
      }
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  port = (server.address() as AddressInfo).port;
});
afterAll(() => new Promise<void>((resolve) => server.close(() => resolve())));

const settings = (password: string): SmtpSettings => ({ host: "127.0.0.1", port, security: "none", username: "apikey", password, from: "Gustwork <gustwork@acme.com>" });

describe("sendMail with saved settings", () => {
  it("sends through the saved server, from the saved address", async () => {
    await sendMail({ source: "stored", settings: settings("right-password") }, { to: "ana@acme.com", subject: "Test email", text: "Hello" }, { env: {} });
    expect(received.at(-1)).toMatch(/From: Gustwork <gustwork@acme.com>/);
    expect(received.at(-1)).toMatch(/Subject: Test email/);
  });

  it("reports a wrong password with the server's answer, and never the password", async () => {
    const err = await sendMail({ source: "stored", settings: settings("wrong-password") }, { to: "ana@acme.com", subject: "Test", text: "Hi" }, { env: {} }).catch((e: Error) => e);
    expect(err).toBeInstanceOf(Error);
    expect((err as Error).message).toMatch(/535 5\.7\.8 Authentication failed/);
    expect((err as Error).message).not.toContain("wrong-password");
    expect((err as Error).message).not.toContain(Buffer.from("\u0000apikey\u0000wrong-password").toString("base64"));
  });
});

describe("sendMail with GUSTWORK_SMTP_URL", () => {
  afterEach(() => vi.restoreAllMocks());
  /** The options of the transport the last send made, as nodemailer merged them. */
  const lastTransportOptions = (spy: { mock: { results: { value: unknown }[] } }) => (spy.mock.results.at(-1)!.value as { transporter: { options: Record<string, unknown> } }).transporter.options;

  it("sends through the URL with the same timeouts as saved settings, so an unreachable server fails fast", async () => {
    const spy = vi.spyOn(nodemailer, "createTransport");
    const url = `smtp://apikey:right-password@127.0.0.1:${port}?ignoreTLS=true`;
    await sendMail({ source: "env", url, settings: settings("right-password") }, { to: "ana@acme.com", subject: "From the environment", text: "Hi" }, { env: {} });
    expect(received.at(-1)).toMatch(/Subject: From the environment/);
    expect(lastTransportOptions(spy)).toMatchObject({ host: "127.0.0.1", ignoreTLS: true, ...SMTP_TIMEOUTS });
  });

  it("lets the URL's own options override the timeouts", async () => {
    const spy = vi.spyOn(nodemailer, "createTransport");
    const url = `smtp://apikey:right-password@127.0.0.1:${port}?ignoreTLS=true&connectionTimeout=500`;
    await sendMail({ source: "env", url, settings: settings("right-password") }, { to: "ana@acme.com", subject: "Hi", text: "Hi" }, { env: {} });
    expect(lastTransportOptions(spy)).toMatchObject({ connectionTimeout: 500, greetingTimeout: SMTP_TIMEOUTS.greetingTimeout });
  });
});

describe("transportOptions", () => {
  it("maps the security choice onto the connection", async () => {
    expect(await transportOptions({ ...settings("x"), security: "tls", port: 465 }, { env: {} })).toMatchObject({ host: "127.0.0.1", port: 465, secure: true, requireTLS: false });
    expect(await transportOptions({ ...settings("x"), security: "starttls" }, { env: {} })).toMatchObject({ secure: false, requireTLS: true, ignoreTLS: false });
    expect(await transportOptions({ ...settings("x"), username: null }, { env: {} })).toMatchObject({ auth: undefined });
    expect(await transportOptions(settings("x"), { env: {} })).toMatchObject(SMTP_TIMEOUTS);
  });

  it("on hosted Gustwork, refuses a private server and connects to the checked address by name", async () => {
    await expect(transportOptions(settings("x"), { env: { GUSTWORK_HOSTED: "1" } })).rejects.toThrow();
    const lookup = async () => [{ address: "93.184.216.34", family: 4 }];
    expect(await transportOptions({ ...settings("x"), host: "smtp.example.com" }, { env: { GUSTWORK_HOSTED: "1" }, lookup })).toMatchObject({ host: "93.184.216.34", tls: { servername: "smtp.example.com" } });
  });

  it("says why a private server is refused when sending", async () => {
    const err = await sendMail({ source: "stored", settings: settings("right-password") }, { to: "ana@acme.com", subject: "Test", text: "Hi" }, { env: { GUSTWORK_HOSTED: "1" } }).catch((e: Error) => e);
    expect((err as Error).message).toBe("127.0.0.1 can't be used: it is, or resolves to, a private or reserved address.");
  });
});
