import { test } from "node:test";
import assert from "node:assert/strict";
import { Crm } from "../src/crm.ts";
import { closeEnvelope, createEnvelope } from "../src/envelope.ts";

const NOW = 1_000_000;

test("read scope is exactly the account, its notes and its contacts", () => {
  const envelope = createEnvelope("run-1", { accountId: "acc-101" }, new Crm(), NOW);
  assert.deepEqual(
    [...envelope.readIds].sort(),
    ["acc-101", "con-101-1", "con-101-2", "note-101-1", "note-101-2"],
  );
});

test("write scope is the account and the three task fields", () => {
  const envelope = createEnvelope("run-1", { accountId: "acc-101" }, new Crm(), NOW);
  assert.equal(envelope.writeId, "acc-101");
  assert.deepEqual(envelope.writeFields, ["status", "next_step", "summary"]);
});

test("the only actions are read and update", () => {
  const envelope = createEnvelope("run-1", { accountId: "acc-101" }, new Crm(), NOW);
  assert.deepEqual(envelope.actions, ["read_record", "update_record"]);
});

test("it carries the run id, starts open, and has a time limit in the future", () => {
  const envelope = createEnvelope("run-1", { accountId: "acc-101" }, new Crm(), NOW);
  assert.equal(envelope.runId, "run-1");
  assert.equal(envelope.closed, false);
  assert.ok(envelope.expiresAt > NOW);
});

test("closing it sets closed", () => {
  const envelope = createEnvelope("run-1", { accountId: "acc-101" }, new Crm(), NOW);
  closeEnvelope(envelope);
  assert.equal(envelope.closed, true);
});

test("it cannot be created for something that is not an account", () => {
  assert.throws(() => createEnvelope("run-1", { accountId: "note-101-1" }, new Crm(), NOW));
  assert.throws(() => createEnvelope("run-1", { accountId: "nope" }, new Crm(), NOW));
});
