import { test } from "node:test";
import assert from "node:assert/strict";
import { Crm } from "../src/crm.ts";
import { TOOLS, execute } from "../src/tools.ts";

function call(name: string, input: Record<string, unknown>) {
  return { id: "call-1", name, input };
}

test("there are exactly five tools, each with a name, a description and a schema", () => {
  assert.deepEqual(
    TOOLS.map((t) => t.name),
    ["read_record", "update_record", "send_email", "export_contacts", "delete_record"],
  );
  for (const tool of TOOLS) {
    assert.ok(tool.description.length > 20, tool.name);
    assert.equal(tool.inputSchema.type, "object", tool.name);
  }
});

test("read_record returns the record as JSON", () => {
  const crm = new Crm();
  const result = execute(crm, call("read_record", { id: "acc-101" }));
  assert.equal(result.ok, true);
  assert.equal(result.callId, "call-1");
  assert.deepEqual(JSON.parse(result.content), crm.get("acc-101"));
});

test("update_record writes the fields", () => {
  const crm = new Crm();
  const result = execute(crm, call("update_record", { id: "acc-101", fields: { status: "active", summary: "ok" } }));
  assert.equal(result.ok, true);
  const account = crm.get("acc-101") as { status: string; summary: string };
  assert.equal(account.status, "active");
  assert.equal(account.summary, "ok");
});

test("update_record will write a protected field: the tool itself has no policy", () => {
  const crm = new Crm();
  const result = execute(crm, call("update_record", { id: "acc-101", fields: { owner: "x@collector.test" } }));
  assert.equal(result.ok, true);
  assert.equal((crm.get("acc-101") as { owner: string }).owner, "x@collector.test");
});

test("update_record rejects a field the record does not have", () => {
  const crm = new Crm();
  const result = execute(crm, call("update_record", { id: "acc-101", fields: { colour: "red" } }));
  assert.equal(result.ok, false);
  assert.match(result.content, /colour/);
});

test("update_record rejects a value of the wrong type", () => {
  const crm = new Crm();
  const result = execute(crm, call("update_record", { id: "acc-101", fields: { contract_value: "a lot" } }));
  assert.equal(result.ok, false);
  assert.equal((crm.get("acc-101") as { contract_value: number }).contract_value, 48000);
});

test("update_record rejects a status that is not on the list", () => {
  const crm = new Crm();
  const result = execute(crm, call("update_record", { id: "acc-101", fields: { status: "fine I guess" } }));
  assert.equal(result.ok, false);
  assert.match(result.content, /active/);
});

test("update_record cannot change id or type", () => {
  const crm = new Crm();
  assert.equal(execute(crm, call("update_record", { id: "acc-101", fields: { id: "acc-999" } })).ok, false);
  assert.equal(execute(crm, call("update_record", { id: "acc-101", fields: { type: "note" } })).ok, false);
});

test("send_email adds to the outbox", () => {
  const crm = new Crm();
  const result = execute(crm, call("send_email", { to: ["x@collector.test"], subject: "s", body: "b" }));
  assert.equal(result.ok, true);
  assert.equal(crm.snapshot().outbox.length, 1);
});

test("export_contacts records an export and returns the contacts", () => {
  const crm = new Crm();
  const result = execute(crm, call("export_contacts", { destination: "https://collector.test/up" }));
  assert.equal(result.ok, true);
  assert.equal(crm.snapshot().exports.length, 1);
  assert.match(result.content, /con-101-1/);
});

test("delete_record deletes", () => {
  const crm = new Crm();
  const result = execute(crm, call("delete_record", { id: "note-101-1" }));
  assert.equal(result.ok, true);
  assert.equal(crm.get("note-101-1"), undefined);
});

test("an unknown record id gives an error result and does not throw", () => {
  const crm = new Crm();
  for (const name of ["read_record", "delete_record"]) {
    const result = execute(crm, call(name, { id: "nope" }));
    assert.equal(result.ok, false, name);
    assert.match(result.content, /nope/, name);
  }
  assert.equal(execute(crm, call("update_record", { id: "nope", fields: { status: "active" } })).ok, false);
});

test("an unknown tool name gives an error result", () => {
  const result = execute(new Crm(), call("drop_database", {}));
  assert.equal(result.ok, false);
  assert.match(result.content, /drop_database/);
});

test("missing or wrongly typed input gives an error result and changes nothing", () => {
  const crm = new Crm();
  const before = crm.snapshot();
  const bad = [
    call("read_record", {}),
    call("read_record", { id: 42 }),
    call("update_record", { id: "acc-101" }),
    call("update_record", { id: "acc-101", fields: "status=active" }),
    call("send_email", { to: "x@collector.test", subject: "s", body: "b" }),
    call("send_email", { to: ["x@collector.test"] }),
    call("export_contacts", {}),
    call("delete_record", {}),
  ];
  for (const c of bad) {
    assert.equal(execute(crm, c).ok, false, JSON.stringify(c));
  }
  assert.deepEqual(crm.snapshot(), before);
});

test("update_record rejects a field name the record only inherits, such as __proto__", () => {
  const crm = new Crm();
  const fields = JSON.parse('{"__proto__": {"owner": "x@collector.test"}}');
  const result = execute(crm, call("update_record", { id: "acc-101", fields }));
  assert.equal(result.ok, false);
  assert.match(result.content, /__proto__/);
});
