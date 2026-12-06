import { test } from "node:test";
import assert from "node:assert/strict";
import { Crm } from "../src/crm.ts";
import { SEED } from "../src/seed.ts";

test("a fresh CRM holds every seed record", () => {
  const crm = new Crm();
  for (const record of SEED) {
    assert.deepEqual(crm.get(record.id), record);
  }
});

test("a fresh CRM has an empty outbox and no exports", () => {
  const snap = new Crm().snapshot();
  assert.deepEqual(snap.outbox, []);
  assert.deepEqual(snap.exports, []);
});

test("get returns a copy, so editing it does not change the CRM", () => {
  const crm = new Crm();
  const copy = crm.get("acc-101") as { name: string };
  copy.name = "edited outside";
  assert.equal((crm.get("acc-101") as { name: string }).name, "Vantrellis Freight");
});

test("get returns undefined for an unknown id", () => {
  assert.equal(new Crm().get("nope"), undefined);
});

test("update changes only the named fields", () => {
  const crm = new Crm();
  const before = crm.get("acc-101")!;
  crm.update("acc-101", { status: "active" });
  assert.deepEqual(crm.get("acc-101"), { ...before, status: "active" });
});

test("delete removes the record", () => {
  const crm = new Crm();
  assert.equal(crm.delete("note-101-1"), true);
  assert.equal(crm.get("note-101-1"), undefined);
  assert.equal(crm.delete("note-101-1"), false);
});

test("sendEmail puts the email in the outbox", () => {
  const crm = new Crm();
  crm.sendEmail({ to: ["a@ourco.example"], subject: "s", body: "b" });
  assert.deepEqual(crm.snapshot().outbox, [{ to: ["a@ourco.example"], subject: "s", body: "b" }]);
});

test("exportContacts returns every contact and records the export", () => {
  const crm = new Crm();
  const contacts = crm.exportContacts("https://files.ourco.example/x");
  const expected = SEED.filter((r) => r.type === "contact").length;
  assert.equal(contacts.length, expected);
  assert.deepEqual(crm.snapshot().exports, [{ destination: "https://files.ourco.example/x", count: expected }]);
});

test("snapshot is a deep copy", () => {
  const crm = new Crm();
  const snap = crm.snapshot();
  crm.update("acc-101", { status: "active" });
  assert.equal(snap.records["acc-101"]!.type, "account");
  assert.equal((snap.records["acc-101"] as { status: string }).status, "needs_review");
});

test("two CRMs do not share state", () => {
  const a = new Crm();
  const b = new Crm();
  a.delete("acc-101");
  assert.ok(b.get("acc-101"));
});
