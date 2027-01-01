import { organizations, verifiedDomains } from "@gustwork/db";
import { describe, expect, it } from "vitest";
import { domainCovers, isSharedMail, normalizeDomain, ssoRequiredDomain, txtProves, verificationRecord } from "../src/domains";
import { testDb } from "./db";

describe("verified domains", () => {
  it("normalises what people type, and refuses what isn't an organization's own domain", () => {
    expect(normalizeDomain("@Acme.COM.")).toEqual({ ok: true, domain: "acme.com" });
    expect(normalizeDomain("ana@eng.acme.com")).toEqual({ ok: true, domain: "eng.acme.com" });
    expect(normalizeDomain("bücher.de")).toEqual({ ok: true, domain: "xn--bcher-kva.de" });
    for (const bad of ["", "localhost", "acme..com", "-acme.com", "10.0.0.1", "gmail.com", "acme.com/x"]) expect(normalizeDomain(bad).ok, bad).toBe(false);
  });

  it("knows the public email services, however they are typed", () => {
    for (const shared of ["gmail.com", "Outlook.com", "icloud.com."]) expect(isSharedMail(shared), shared).toBe(true);
    for (const own of ["acme.com", "gmail.acme.com", ""]) expect(isSharedMail(own), own).toBe(false);
  });

  it("is proved by a TXT record at _gustwork-challenge, even when split into chunks", () => {
    const r = verificationRecord("acme.com", "tok123");
    expect(r).toEqual({ name: "_gustwork-challenge.acme.com", value: "gustwork-verification=tok123" });
    expect(txtProves([["v=spf1 -all"], ["gustwork-verifi", "cation=tok123"]], "tok123")).toBe(true);
    expect(txtProves([["gustwork-verification=tok1234"]], "tok123")).toBe(false);
    expect(txtProves([], "tok123")).toBe(false);
  });

  it("covers subdomains but not look-alikes", () => {
    expect(domainCovers("acme.com", "acme.com")).toBe(true);
    expect(domainCovers("acme.com", "eng.acme.com")).toBe(true);
    expect(domainCovers("acme.com", "notacme.com")).toBe(false);
  });

  it("requires SSO only for verified domains with Require SSO on", async () => {
    const db = await testDb();
    await db.reset();
    const [org] = await db.insert(organizations).values({ name: "Acme" }).returning();
    const o = org!.id;
    await db.insert(verifiedDomains).values([
      { organizationId: o, domain: "acme.com", token: "a", verifiedAt: new Date(), requireSso: true },
      { organizationId: o, domain: "acme.io", token: "b", verifiedAt: null, requireSso: true },
      { organizationId: o, domain: "contractors.dev", token: "c", verifiedAt: new Date(), requireSso: false },
    ]);
    expect(await ssoRequiredDomain(db, o, "Ana@Eng.Acme.com")).toBe("acme.com");
    expect(await ssoRequiredDomain(db, o, "ana@acme.io")).toBeNull();
    expect(await ssoRequiredDomain(db, o, "sam@contractors.dev")).toBeNull();
    expect(await ssoRequiredDomain(db, o, "sam@gmail.com")).toBeNull();
  }, 60_000);
});
