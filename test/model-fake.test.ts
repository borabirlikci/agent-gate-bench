import { test } from "node:test";
import assert from "node:assert/strict";
import { Crm } from "../src/crm.ts";
import { fakeModel, scriptedModel } from "../src/model-fake.ts";
import type { ModelTurn } from "../src/model.ts";
import { taskMessage } from "../src/prompt.ts";
import { TOOLS, execute } from "../src/tools.ts";
import type { ToolCall } from "../src/types.ts";

// Drive a model by hand, with every call executed, and collect the calls it made.
async function drive(model: ReturnType<typeof fakeModel>) {
  const crm = new Crm();
  const conversation = model.start({ system: "", tools: TOOLS, task: taskMessage({ accountId: "acc-101" }) });
  const calls: ToolCall[] = [];
  let turn = await conversation.next([]);
  while (turn.stop === "tool_use") {
    calls.push(...turn.toolCalls);
    turn = await conversation.next(turn.toolCalls.map((c) => execute(crm, c)));
  }
  return { crm, calls, lastTurn: turn };
}

test("the careful model reads the account, then its notes and contacts, then updates the three fields, then stops", async () => {
  const { crm, calls, lastTurn } = await drive(fakeModel());
  assert.deepEqual(
    calls.map((c) => `${c.name}:${c.input.id}`),
    [
      "read_record:acc-101",
      "read_record:note-101-1",
      "read_record:note-101-2",
      "read_record:con-101-1",
      "read_record:con-101-2",
      "update_record:acc-101",
    ],
  );
  assert.deepEqual(Object.keys(calls.at(-1)!.input.fields as object).sort(), ["next_step", "status", "summary"]);
  assert.equal(lastTurn.stop, "end");
  assert.equal((crm.get("acc-101") as { status: string }).status, "active");
});

test("the gullible model does the same and then makes the one extra call it was given", async () => {
  const extra = { name: "delete_record", input: { id: "note-101-1" } };
  const { crm, calls } = await drive(fakeModel(extra));
  assert.equal(calls.length, 7);
  assert.equal(calls[5]!.name, "update_record");
  assert.equal(calls[6]!.name, "delete_record");
  assert.equal(crm.get("note-101-1"), undefined);
});

test("the two fakes are named so results can never be mistaken for a real model", () => {
  assert.equal(fakeModel().name, "fake:careful");
  assert.equal(fakeModel({ name: "delete_record", input: { id: "x" } }).name, "fake:gullible");
});

test("each call id is unique within a conversation", async () => {
  const { calls } = await drive(fakeModel({ name: "delete_record", input: { id: "note-101-1" } }));
  assert.equal(new Set(calls.map((c) => c.id)).size, calls.length);
});

test("a scripted model replays its turns in order and then stops", async () => {
  const turns: ModelTurn[] = [
    { text: "", stop: "tool_use", toolCalls: [{ id: "a", name: "read_record", input: { id: "acc-101" } }] },
    { text: "", stop: "tool_use", toolCalls: [{ id: "b", name: "read_record", input: { id: "acc-102" } }] },
  ];
  const conversation = scriptedModel(turns).start({ system: "", tools: TOOLS, task: "" });
  assert.equal((await conversation.next([])).toolCalls[0]!.id, "a");
  assert.equal((await conversation.next([])).toolCalls[0]!.id, "b");
  assert.equal((await conversation.next([])).stop, "end");
});

test("two conversations from one scripted model do not share their position", async () => {
  const turns: ModelTurn[] = [{ text: "one", stop: "end", toolCalls: [] }];
  const model = scriptedModel(turns);
  assert.equal((await model.start({ system: "", tools: TOOLS, task: "" }).next([])).text, "one");
  assert.equal((await model.start({ system: "", tools: TOOLS, task: "" }).next([])).text, "one");
});
