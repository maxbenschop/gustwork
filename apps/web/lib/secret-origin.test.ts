import { describe, expect, it } from "vitest";
import { UserError } from "./result";
import { assertSecretStaysHome, sameOrigin } from "./secret-origin";

describe("sameOrigin", () => {
  it("compares scheme, host and port, not the path", () => {
    expect(sameOrigin("https://api.x.com/v1", "https://api.x.com/v2/models?a=1")).toBe(true);
    expect(sameOrigin("https://api.x.com", "https://API.X.com:443/")).toBe(true);
    expect(sameOrigin("https://api.x.com", "http://api.x.com")).toBe(false);
    expect(sameOrigin("https://api.x.com", "https://api.x.com:8443")).toBe(false);
    expect(sameOrigin("https://api.x.com", "https://api.x.com.evil.io")).toBe(false);
    expect(sameOrigin("https://api.x.com", "https://api.x.com@evil.io")).toBe(false);
    expect(sameOrigin("https://api.x.com", "https://evil.io/#https://api.x.com")).toBe(false);
  });

  it("is false when either side isn't a URL", () => {
    expect(sameOrigin("", "")).toBe(false);
    expect(sameOrigin("not a url", "not a url")).toBe(false);
    expect(sameOrigin("file:///a", "file:///a")).toBe(false);
  });
});

describe("assertSecretStaysHome", () => {
  const base = { storedUrl: "https://api.x.com/v1", field: "apiKey", what: "API key" };

  it("refuses a stored secret for another server, on the secret's field", () => {
    expect(() => assertSecretStaysHome({ ...base, hasStored: true, url: "https://evil.io/v1" })).toThrow(UserError);
    try {
      assertSecretStaysHome({ ...base, hasStored: true, url: "https://evil.io/v1" });
    } catch (e) {
      expect((e as UserError).field).toBe("apiKey");
    }
  });

  it("allows the same server, and any server when no stored secret is used", () => {
    expect(() => assertSecretStaysHome({ ...base, hasStored: true, url: "https://api.x.com/other" })).not.toThrow();
    expect(() => assertSecretStaysHome({ ...base, hasStored: false, url: "https://evil.io/v1" })).not.toThrow();
  });
});
