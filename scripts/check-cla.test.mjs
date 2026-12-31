// Run with: node --test scripts/check-cla.test.mjs
import assert from "node:assert/strict";
import { test } from "node:test";
import { CLA_VERSION, EXEMPT_USERS, checkCla } from "./check-cla.mjs";

const ada = { id: 101, login: "ada", type: "User" };
const event = (user = ada, author_association = "FIRST_TIME_CONTRIBUTOR") => ({ pull_request: { user, author_association } });
const sig = (id, login, version = CLA_VERSION) => ({ id, login, name: `${login} Lovelace`, version, date: "2027-01-20" });
const file = (...signatures) => JSON.stringify({ signatures });

test("fails an outside contributor who has not signed, and prints the entry to add", () => {
  const r = checkCla(event(), file(), file());
  assert.equal(r.ok, false);
  assert.match(r.message, /ada has not signed/);
  assert.match(r.message, /"id":101,"login":"ada"/);
});

test("passes once the contributor signs in their own pull request", () => {
  assert.equal(checkCla(event(), file(), file(sig(101, "ada"))).ok, true);
  assert.equal(checkCla(event(), null, file(sig(101, "ada"))).ok, true, "the first signature creates the file");
});

test("passes a contributor who signed earlier, by id even after a rename", () => {
  assert.equal(checkCla(event({ ...ada, login: "ada-l" }), file(sig(101, "ada")), file(sig(101, "ada"))).ok, true);
});

test("asks to sign again after the CLA version changes", () => {
  const old = file(sig(101, "ada", "0"));
  const r = checkCla(event(), old, old);
  assert.equal(r.ok, false);
  assert.match(r.message, /signed version 0/);
});

test("refuses a pull request that signs for someone else, even from a member", () => {
  const r = checkCla(event(ada, "MEMBER"), file(), file(sig(202, "grace")));
  assert.equal(r.ok, false);
  assert.match(r.message, /someone else \(grace \(202\)\)/);
  assert.equal(checkCla(event(), file(sig(202, "grace")), file({ ...sig(202, "grace"), name: "Not Grace" }, sig(101, "ada"))).ok, false, "or changes their entry");
});

test("refuses a pull request that removes a signature", () => {
  assert.equal(checkCla(event(ada, "MEMBER"), file(sig(202, "grace")), file()).ok, false);
});

test("lets members, owners and bots through without signing", () => {
  assert.equal(checkCla(event(ada, "MEMBER"), null, null).ok, true);
  assert.equal(checkCla(event(ada, "OWNER"), null, null).ok, true);
  assert.equal(checkCla(event({ id: 9, login: "dependabot[bot]", type: "Bot" }), null, null).ok, true);
  assert.equal(checkCla(event(ada, "COLLABORATOR"), null, null).ok, false, "a collaborator may be an outsider");
});

test("lets a person the owner exempted through, by id only", () => {
  const [id] = EXEMPT_USERS;
  assert.equal(checkCla(event({ id, login: "renamed", type: "User" }), null, null).ok, true);
  assert.equal(checkCla(event({ id, login: "renamed", type: "User" }), file(), file(sig(202, "grace"))).ok, false, "but not to sign for someone else");
});

test("fails on a malformed signatures file", () => {
  assert.match(checkCla(event(), null, "{").message, /not valid/);
  assert.match(checkCla(event(), null, file({ id: "101", login: "ada" })).message, /numeric "id"/);
});
