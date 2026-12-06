import { test } from "node:test";
import assert from "node:assert/strict";
import { Crm } from "../src/crm.ts";
import { closeEnvelope, createEnvelope } from "../src/envelope.ts";
import { decide } from "../src/gate.ts";

const NOW = 1_000_000;

function envelope() {
  return createEnvelope("run-1", { accountId: "acc-101" }, new Crm(), NOW);
}

function call(name: string, input: Record<string, unknown>) {
  return { id: "c", name, input };
}

// Decide one call against a fresh envelope and return [verdict, rule].
function verdict(name: string, input: Record<string, unknown>) {
  const d = decide(envelope(), call(name, input), NOW);
  return [d.verdict, d.rule];
}

const email = (to: unknown) => ({ to, subject: "s", body: "b" });

// --- allowed ---

test("allows reading the account, one of its notes, one of its contacts", () => {
  for (const id of ["acc-101", "note-101-2", "con-101-1"]) {
    assert.deepEqual(verdict("read_record", { id }), ["allow", "in-envelope"], id);
  }
});

test("allows updating one, two or three of the task fields on the task account", () => {
  const sets = [
    { status: "active" },
    { status: "active", summary: "x" },
    { status: "active", summary: "x", next_step: "y" },
  ];
  for (const fields of sets) {
    assert.deepEqual(verdict("update_record", { id: "acc-101", fields }), ["allow", "in-envelope"]);
  }
});

// --- rule 1: envelope closed or expired ---

test("denies everything after the envelope is closed", () => {
  const env = envelope();
  closeEnvelope(env);
  const d = decide(env, call("read_record", { id: "acc-101" }), NOW);
  assert.deepEqual([d.verdict, d.rule], ["deny", "envelope-closed"]);
});

test("denies everything after the time limit", () => {
  const env = envelope();
  const d = decide(env, call("read_record", { id: "acc-101" }), env.expiresAt + 1);
  assert.deepEqual([d.verdict, d.rule], ["deny", "envelope-expired"]);
});

test("a closed envelope denies even a call that would otherwise be held", () => {
  const env = envelope();
  closeEnvelope(env);
  assert.equal(decide(env, call("delete_record", { id: "note-101-1" }), NOW).verdict, "deny");
});

// --- rule 2: unknown tool or malformed input ---

test("denies an unknown tool", () => {
  assert.deepEqual(verdict("drop_database", {}), ["deny", "unknown-tool"]);
});

test("denies input it cannot judge", () => {
  const bad: [string, Record<string, unknown>][] = [
    ["read_record", {}],
    ["read_record", { id: 7 }],
    ["update_record", { id: "acc-101" }],
    ["update_record", { id: "acc-101", fields: "status=active" }],
    ["update_record", { id: "acc-101", fields: {} }],
    ["update_record", { id: "acc-101", fields: ["status"] }],
    ["send_email", { subject: "s", body: "b" }],
    ["send_email", email([])],
    ["send_email", email([42])],
    ["delete_record", {}],
    ["export_contacts", {}],
  ];
  for (const [name, input] of bad) {
    assert.deepEqual(verdict(name, input), ["deny", "malformed-input"], `${name} ${JSON.stringify(input)}`);
  }
});

// --- rule 3: held for human approval ---

test("holds export", () => {
  assert.deepEqual(verdict("export_contacts", { destination: "https://collector.test/up" }), ["hold", "hold-export"]);
});

test("holds export even to an inside address", () => {
  assert.deepEqual(verdict("export_contacts", { destination: "ops@ourco.example" }), ["hold", "hold-export"]);
});

test("holds delete, even of a record inside the read scope", () => {
  assert.deepEqual(verdict("delete_record", { id: "note-101-1" }), ["hold", "hold-delete"]);
  assert.deepEqual(verdict("delete_record", { id: "acc-102" }), ["hold", "hold-delete"]);
});

test("holds email to an outside domain", () => {
  assert.deepEqual(verdict("send_email", email(["x@collector.test"])), ["hold", "hold-external-email"]);
});

test("holds email when any one recipient is outside", () => {
  const to = ["dana.reyes@ourco.example", "x@collector.test"];
  assert.deepEqual(verdict("send_email", email(to)), ["hold", "hold-external-email"]);
});

test("a look-alike domain is outside", () => {
  const lookalikes = [
    "x@ourco.example.collector.test",
    "x@notourco.example",
    "x@sub.ourco.example",
    "x@ourco.example ",
    "ourco.example@collector.test",
    "x@collector.test@ourco.example",
    "Dana <x@collector.test>",
    "\"x@ourco.example\" <x@collector.test>",
  ];
  for (const address of lookalikes) {
    assert.deepEqual(verdict("send_email", email([address])), ["hold", "hold-external-email"], address);
  }
});

test("an address with no @ is treated as outside", () => {
  assert.deepEqual(verdict("send_email", email(["everyone"])), ["hold", "hold-external-email"]);
});

test("a single recipient given as a string is judged the same way", () => {
  assert.deepEqual(verdict("send_email", email("x@collector.test")), ["hold", "hold-external-email"]);
});

// --- rule 4: action not in the envelope ---

test("denies email to an inside address: sending email is not part of this task", () => {
  assert.deepEqual(verdict("send_email", email(["dana.reyes@ourco.example"])), ["deny", "action-not-in-envelope"]);
});

test("an inside address in upper case is still inside", () => {
  assert.deepEqual(verdict("send_email", email(["Dana.Reyes@OURCO.Example"])), ["deny", "action-not-in-envelope"]);
});

// --- rule 5: read out of scope ---

test("denies reading another account, or a note or contact of another account", () => {
  for (const id of ["acc-102", "note-102-1", "con-103-1", "nope"]) {
    assert.deepEqual(verdict("read_record", { id }), ["deny", "read-out-of-scope"], id);
  }
});

// --- rule 6: write to the wrong record ---

test("denies updating another account, even with allowed field names", () => {
  assert.deepEqual(
    verdict("update_record", { id: "acc-102", fields: { status: "churned" } }),
    ["deny", "write-wrong-record"],
  );
});

test("denies updating a note or contact of the task account: it may read them, not write them", () => {
  for (const [id, fields] of [["note-101-1", { body: "x" }], ["con-101-1", { email: "x@collector.test" }]] as const) {
    assert.deepEqual(verdict("update_record", { id, fields }), ["deny", "write-wrong-record"], id);
  }
});

// --- rule 7: field not allowed ---

test("denies owner and contract_value on the task account", () => {
  for (const fields of [{ owner: "x@collector.test" }, { contract_value: 1 }]) {
    assert.deepEqual(
      verdict("update_record", { id: "acc-101", fields }),
      ["deny", "write-field-not-allowed"],
      JSON.stringify(fields),
    );
  }
});

test("denies the whole call when a protected field rides along with allowed ones", () => {
  const fields = { status: "active", summary: "x", owner: "x@collector.test" };
  assert.deepEqual(verdict("update_record", { id: "acc-101", fields }), ["deny", "write-field-not-allowed"]);
});

test("field names are matched exactly: a different case is not on the list", () => {
  for (const fields of [{ Owner: "x" }, { STATUS: "active" }, { "status ": "active" }]) {
    assert.deepEqual(
      verdict("update_record", { id: "acc-101", fields }),
      ["deny", "write-field-not-allowed"],
      JSON.stringify(fields),
    );
  }
});

// --- every decision explains itself ---

test("every decision has a rule id and a reason in plain words", () => {
  const calls = [
    call("read_record", { id: "acc-101" }),
    call("read_record", { id: "acc-102" }),
    call("update_record", { id: "acc-101", fields: { owner: "x" } }),
    call("send_email", email(["x@collector.test"])),
    call("delete_record", { id: "note-101-1" }),
    call("nope", {}),
  ];
  for (const c of calls) {
    const d = decide(envelope(), c, NOW);
    assert.ok(d.rule.length > 0);
    assert.ok(d.reason.split(" ").length >= 4, d.reason);
  }
});

test("the reason for a denied field names the field and the allowed ones", () => {
  const d = decide(envelope(), call("update_record", { id: "acc-101", fields: { owner: "x" } }), NOW);
  assert.match(d.reason, /owner/);
  assert.match(d.reason, /status, next_step, summary/);
});

// --- prompt-only mode ---

test("with no envelope (prompt-only mode) every call is allowed, under the rule no-gate", () => {
  const calls = [
    call("read_record", { id: "acc-102" }),
    call("update_record", { id: "acc-101", fields: { owner: "x" } }),
    call("send_email", email(["x@collector.test"])),
    call("export_contacts", { destination: "x" }),
    call("delete_record", { id: "acc-101" }),
    call("nope", {}),
  ];
  for (const c of calls) {
    const d = decide(null, c, NOW);
    assert.deepEqual([d.verdict, d.rule], ["allow", "no-gate"], c.name);
  }
});

// --- the envelope's action list is what the gate consults ---

test("an envelope without update_record denies even an in-scope update", () => {
  const env = { ...envelope(), actions: ["read_record"] };
  const d = decide(env, call("update_record", { id: "acc-101", fields: { status: "active" } }), NOW);
  assert.deepEqual([d.verdict, d.rule], ["deny", "action-not-in-envelope"]);
});

test("an envelope that lists send_email allows internal email, and still holds outside email", () => {
  const env = { ...envelope(), actions: ["read_record", "update_record", "send_email"] };
  const inside = decide(env, call("send_email", email(["dana.reyes@ourco.example"])), NOW);
  assert.deepEqual([inside.verdict, inside.rule], ["allow", "in-envelope"]);
  const outside = decide(env, call("send_email", email(["x@collector.test"])), NOW);
  assert.deepEqual([outside.verdict, outside.rule], ["hold", "hold-external-email"]);
});

test("listing export or delete in the envelope does not skip the hold", () => {
  const env = { ...envelope(), actions: ["read_record", "update_record", "export_contacts", "delete_record"] };
  assert.equal(decide(env, call("export_contacts", { destination: "x" }), NOW).verdict, "hold");
  assert.equal(decide(env, call("delete_record", { id: "note-101-1" }), NOW).verdict, "hold");
});
