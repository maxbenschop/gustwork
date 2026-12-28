import { describe, expect, it } from "vitest";
import { checkFrom, checkSmtpServer, DEFAULT_EMAIL_FROM, effectiveSmtp, parseSmtpUrl, scrubSmtpError, smtpAuditFields, smtpSummary, SmtpSettingsError, type SmtpSettings } from "../src/index";

const saved: SmtpSettings = { host: "smtp.saved.example", port: 587, security: "starttls", username: "apikey", password: "s3cret-Pa55", from: "Gustwork <gustwork@acme.com>" };

describe("parseSmtpUrl", () => {
  it("reads smtps:// as TLS on 465 and smtp:// as STARTTLS on 587", () => {
    expect(parseSmtpUrl("smtps://user:pass@smtp.example.com")).toEqual({ host: "smtp.example.com", port: 465, security: "tls", username: "user", password: "pass" });
    expect(parseSmtpUrl("smtp://smtp.example.com")).toEqual({ host: "smtp.example.com", port: 587, security: "starttls", username: null, password: null });
  });

  it("reads the security options nodemailer reads from the query, so the summary matches the connection", () => {
    expect(parseSmtpUrl("smtp://relay.internal?ignoreTLS=true")).toMatchObject({ port: 587, security: "none" });
    expect(parseSmtpUrl("smtp://relay.internal:25?ignoreTLS=true")).toMatchObject({ port: 25, security: "none" });
    expect(parseSmtpUrl("smtp://smtp.example.com?secure=true")).toMatchObject({ port: 465, security: "tls" });
    expect(parseSmtpUrl("smtps://smtp.example.com?ignoreTLS=true")).toMatchObject({ security: "tls" });
    expect(parseSmtpUrl("smtp://smtp.example.com?ignoreTLS=false&requireTLS=true")).toMatchObject({ security: "starttls" });
    expect(smtpSummary(parseSmtpUrl("smtp://apikey:x@127.0.0.1:2525?ignoreTLS=true"))).not.toMatch(/STARTTLS/);
  });

  it("keeps an explicit port and decodes the user name and password", () => {
    expect(parseSmtpUrl("smtp://me%40acme.com:p%40ss%3Aword@mail.acme.com:2525")).toMatchObject({ port: 2525, username: "me@acme.com", password: "p@ss:word" });
  });

  it("refuses anything that isn't an SMTP URL, naming the field", () => {
    for (const bad of ["not a url", "https://smtp.example.com", "smtp://"]) {
      expect(() => parseSmtpUrl(bad)).toThrow(SmtpSettingsError);
      try {
        parseSmtpUrl(bad);
      } catch (e) {
        expect((e as SmtpSettingsError).field).toBe("url");
      }
    }
  });
});

describe("checkSmtpServer", () => {
  it("fills in the usual port for the security chosen", () => {
    expect(checkSmtpServer({ host: " smtp.example.com ", port: "", security: "tls", username: "" })).toEqual({ host: "smtp.example.com", port: 465, security: "tls", username: null });
    expect(checkSmtpServer({ host: "smtp.example.com", port: "", security: "starttls", username: "u" }).port).toBe(587);
    expect(checkSmtpServer({ host: "relay.internal", port: "", security: "none", username: "" }).port).toBe(25);
  });

  it("says which field is wrong", () => {
    const field = (input: Parameters<typeof checkSmtpServer>[0]) => {
      try {
        checkSmtpServer(input);
      } catch (e) {
        return (e as SmtpSettingsError).field;
      }
    };
    expect(field({ host: "", port: "", security: "tls", username: "" })).toBe("host");
    expect(field({ host: "smtp://smtp.example.com", port: "", security: "tls", username: "" })).toBe("host");
    expect(field({ host: "smtp.example.com", port: "70000", security: "tls", username: "" })).toBe("port");
    expect(field({ host: "smtp.example.com", port: "", security: "ssl", username: "" })).toBe("security");
  });
});

describe("checkFrom", () => {
  it("takes an address or a name and an address", () => {
    expect(checkFrom(" gustwork@acme.com ")).toBe("gustwork@acme.com");
    expect(checkFrom("Gustwork <gustwork@acme.com>")).toBe("Gustwork <gustwork@acme.com>");
  });
  it("refuses anything else, and header injection", () => {
    for (const bad of ["", "gustwork", "Gustwork <gustwork>", "a@acme.com\r\nBcc: x@evil.com"]) expect(() => checkFrom(bad)).toThrow(SmtpSettingsError);
  });
});

describe("effectiveSmtp", () => {
  it("uses the environment when GUSTWORK_SMTP_URL is set, whatever is saved", () => {
    const env = { GUSTWORK_SMTP_URL: "smtps://u:p@smtp.env.example:465", GUSTWORK_EMAIL_FROM: "Ops <ops@acme.com>" };
    expect(effectiveSmtp(env, saved)).toEqual({
      source: "env",
      url: env.GUSTWORK_SMTP_URL,
      settings: { host: "smtp.env.example", port: 465, security: "tls", username: "u", password: "p", from: "Ops <ops@acme.com>" },
    });
  });

  it("falls back to the default sender with the environment's URL", () => {
    expect(effectiveSmtp({ GUSTWORK_SMTP_URL: "smtp://smtp.env.example" }, null)?.settings.from).toBe(DEFAULT_EMAIL_FROM);
  });

  it("uses the saved settings when the environment sets none, and nothing without either", () => {
    expect(effectiveSmtp({ GUSTWORK_SMTP_URL: "  " }, saved)).toEqual({ source: "stored", settings: saved });
    expect(effectiveSmtp({}, null)).toBeNull();
  });

  it("still counts an unreadable GUSTWORK_SMTP_URL as set, so the form stays read-only", () => {
    expect(effectiveSmtp({ GUSTWORK_SMTP_URL: "nonsense" }, saved)?.source).toBe("env");
  });
});

describe("never shows the password", () => {
  it("summarises a server without it", () => {
    expect(smtpSummary(saved)).toBe("smtp.saved.example:587, STARTTLS, as apikey");
  });

  it("audits whether a password is set or changed, never its value", () => {
    const before = smtpAuditFields(saved);
    const after = smtpAuditFields({ ...saved, password: "an0ther-Secret" }, true);
    expect(JSON.stringify([before, after])).not.toMatch(/s3cret-Pa55|an0ther-Secret/);
    expect(before.Password).toBe("Set");
    expect(after.Password).toBe("Set (changed)");
    expect(smtpAuditFields({ ...saved, username: null, password: null }).Password).toBe("Not set");
  });

  it("scrubs the password from a mail server's error, however it is encoded", () => {
    const pw = "p@ss word!";
    const plain = Buffer.from(`\u0000apikey\u0000${pw}`).toString("base64");
    const message = `Invalid login: 535 rejected ${pw} ${encodeURIComponent(pw)} ${Buffer.from(pw).toString("base64")} AUTH PLAIN ${plain} at smtps://apikey:${encodeURIComponent(pw)}@smtp.example.com`;
    const scrubbed = scrubSmtpError(message, pw, "apikey");
    expect(scrubbed).not.toContain(pw);
    expect(scrubbed).not.toContain(encodeURIComponent(pw));
    expect(scrubbed).not.toContain(Buffer.from(pw).toString("base64"));
    expect(scrubbed).not.toContain(plain);
    expect(scrubbed).toContain("Invalid login: 535 rejected");
    expect(scrubbed).toContain("smtps://***@smtp.example.com");
  });
});
