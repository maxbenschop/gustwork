import { describe, expect, it } from "vitest";
import {
  applyScimGroupPatch,
  applyScimUserPatch,
  parseScimFilter,
  ScimError,
  scimBool,
  scimDisplayName,
  scimEmail,
  scimGroupFromResource,
  scimGroupNames,
  scimGroupResource,
  scimPage,
  scimPatchOperations,
  scimUserFromResource,
  scimUserResource,
  type ScimUser,
} from "../src/scim";

const ana: ScimUser = { userName: "ana@acme.com", externalId: "00u1", active: true, givenName: "Ana", familyName: "Lima", displayName: null, email: "ana@acme.com" };
const fails = (fn: () => unknown, type: string) => {
  try {
    fn();
  } catch (e) {
    expect(e).toBeInstanceOf(ScimError);
    expect((e as ScimError).scimType).toBe(type);
    return;
  }
  throw new Error("expected a ScimError");
};

describe("filters", () => {
  it("reads what Okta and Entra ID send", () => {
    expect(parseScimFilter('userName eq "ana@acme.com"')).toEqual([{ attr: "username", value: "ana@acme.com" }]);
    expect(parseScimFilter('externalId eq "6c1f-..."')).toEqual([{ attr: "externalid", value: "6c1f-..." }]);
    expect(parseScimFilter('displayName eq "Eng \\"Payments\\""')).toEqual([{ attr: "displayname", value: 'Eng "Payments"' }]);
    expect(parseScimFilter('userName eq "a@b.co" and externalId eq "x"')).toHaveLength(2);
    expect(parseScimFilter('emails[type eq "work"].value eq "a@b.co"')).toEqual([{ attr: "emails.value", value: "a@b.co" }]);
    expect(parseScimFilter('urn:ietf:params:scim:schemas:core:2.0:User:userName eq "a@b.co"')).toEqual([{ attr: "username", value: "a@b.co" }]);
    expect(parseScimFilter(null)).toEqual([]);
  });

  it("refuses what it can't answer exactly", () => {
    fails(() => parseScimFilter('userName sw "ana"'), "invalidFilter");
    fails(() => parseScimFilter('userName eq "a" or userName eq "b"'), "invalidFilter");
    fails(() => parseScimFilter('title eq "CTO"'), "invalidFilter");
  });
});

describe("paging", () => {
  it("is 1-based, and clamps count", () => {
    expect(scimPage(new URLSearchParams(""))).toEqual({ startIndex: 1, count: 100 });
    expect(scimPage(new URLSearchParams("startIndex=0&count=5000"))).toEqual({ startIndex: 1, count: 200 });
    expect(scimPage(new URLSearchParams("startIndex=11&count=0"))).toEqual({ startIndex: 11, count: 0 });
  });
});

describe("users", () => {
  it("reads an Okta user", () => {
    const u = scimUserFromResource({
      schemas: ["urn:ietf:params:scim:schemas:core:2.0:User"],
      userName: "ana@acme.com",
      name: { givenName: "Ana", familyName: "Lima" },
      emails: [{ primary: true, value: "ana@acme.com", type: "work" }],
      displayName: "Ana Lima",
      locale: "en-US",
      externalId: "00u1",
      groups: [],
      password: "never-stored",
      active: true,
    });
    expect(u).toEqual({ ...ana, displayName: "Ana Lima" });
    expect(scimDisplayName(u)).toBe("Ana Lima");
  });

  it("reads an Entra ID user, whose user name is a UPN and whose booleans may be strings", () => {
    const u = scimUserFromResource({ userName: "ana@acme.onmicrosoft.com", active: "False", emails: [{ type: "work", value: "Ana@Acme.com" }], externalId: "a1b2" });
    expect(u.active).toBe(false);
    expect(scimEmail(u)).toBe("ana@acme.com");
    expect(scimDisplayName(u)).toBe("ana@acme.onmicrosoft.com");
  });

  it("needs a user name", () => {
    fails(() => scimUserFromResource({ emails: [] }), "invalidValue");
    fails(() => scimUserFromResource({ userName: "a", active: "maybe" }), "invalidValue");
  });

  it("applies Okta's deactivation", () => {
    const ops = scimPatchOperations({ schemas: ["urn:ietf:params:scim:api:messages:2.0:PatchOp"], Operations: [{ op: "replace", value: { active: false } }] });
    expect(applyScimUserPatch(ana, ops).active).toBe(false);
  });

  it("applies Entra ID's capitalised operations, paths and dotted keys", () => {
    const ops = scimPatchOperations({
      Operations: [
        { op: "Replace", path: "active", value: "False" },
        { op: "Add", path: 'emails[type eq "work"].value', value: "ana.lima@acme.com" },
        { op: "Replace", path: "name.familyName", value: "Silva" },
        { op: "Add", path: "urn:ietf:params:scim:schemas:extension:enterprise:2.0:User:department", value: "Eng" },
        { op: "Replace", value: { "name.givenName": "Anna", displayName: "Anna Silva", title: "Engineer" } },
      ],
    });
    expect(applyScimUserPatch(ana, ops)).toEqual({ ...ana, active: false, email: "ana.lima@acme.com", familyName: "Silva", givenName: "Anna", displayName: "Anna Silva" });
  });

  it("refuses removing active and unknown operations", () => {
    fails(() => applyScimUserPatch(ana, scimPatchOperations({ Operations: [{ op: "remove", path: "active" }] })), "mutability");
    fails(() => scimPatchOperations({ Operations: [{ op: "move", path: "active" }] }), "invalidSyntax");
    fails(() => scimPatchOperations({ Operations: [] }), "invalidSyntax");
  });

  it("renders a user the way providers read it back", () => {
    const r = scimUserResource({ id: "u1", user: ana, created: new Date(0), lastModified: new Date(0) }, "https://g.acme.com");
    expect(r).toMatchObject({ id: "u1", userName: "ana@acme.com", externalId: "00u1", active: true, name: { givenName: "Ana", familyName: "Lima" }, emails: [{ value: "ana@acme.com", primary: true }] });
    expect(r.meta.location).toBe("https://g.acme.com/scim/v2/Users/u1");
  });

  it("booleans", () => {
    expect(scimBool("TRUE", "active")).toBe(true);
    expect(scimBool(false, "active")).toBe(false);
  });
});

describe("groups", () => {
  const g = { displayName: "eng-payments", externalId: null, members: ["u1", "u2"] };

  it("reads a group", () => {
    expect(scimGroupFromResource({ displayName: "eng-payments", members: [{ value: "u1" }, { value: "u1" }, { value: "u2", display: "Sam" }] })).toEqual(g);
    fails(() => scimGroupFromResource({ members: [] }), "invalidValue");
  });

  it("adds and removes members the way Okta does", () => {
    const ops = scimPatchOperations({
      Operations: [
        { op: "add", path: "members", value: [{ value: "u3", display: "Kim" }] },
        { op: "remove", path: 'members[value eq "u1"]' },
      ],
    });
    expect(applyScimGroupPatch(g, ops).members).toEqual(["u2", "u3"]);
  });

  it("removes members the way Entra ID does, and renames", () => {
    const ops = scimPatchOperations({
      Operations: [
        { op: "Remove", path: "members", value: [{ value: "u2" }] },
        { op: "Replace", path: "displayName", value: "eng-pay" },
        { op: "Replace", value: { externalId: "g-1" } },
      ],
    });
    expect(applyScimGroupPatch(g, ops)).toEqual({ displayName: "eng-pay", externalId: "g-1", members: ["u1"] });
  });

  it("replaces all members, or removes them all", () => {
    expect(applyScimGroupPatch(g, scimPatchOperations({ Operations: [{ op: "replace", path: "members", value: [{ value: "u9" }] }] })).members).toEqual(["u9"]);
    expect(applyScimGroupPatch(g, scimPatchOperations({ Operations: [{ op: "remove", path: "members" }] })).members).toEqual([]);
    expect(applyScimGroupPatch(g, scimPatchOperations({ Operations: [{ op: "replace", value: { displayName: "x", members: [{ value: "u4" }] } }] }))).toEqual({ displayName: "x", externalId: null, members: ["u4"] });
  });

  it("renders members, or leaves them out when asked (excludedAttributes=members)", () => {
    const row = { id: "g1", group: g, names: new Map([["u1", "Ana"]]), created: new Date(0), lastModified: new Date(0) };
    expect(scimGroupResource(row, "https://g").members?.[0]).toMatchObject({ value: "u1", display: "Ana" });
    expect(scimGroupResource(row, "https://g", { members: false })).not.toHaveProperty("members");
  });

  it("feeds group mappings with names and external ids", () => {
    expect(scimGroupNames([{ displayName: "eng-payments", externalId: "6c1f" }, { displayName: "all", externalId: null }])).toEqual(["eng-payments", "6c1f", "all"]);
  });
});
