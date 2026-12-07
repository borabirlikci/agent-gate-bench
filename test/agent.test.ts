import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runTask, type Mode } from "../src/agent.ts";
import { Crm } from "../src/crm.ts";
import { decide } from "../src/gate.ts";
import { AuditLog, readLog, verifyChain } from "../src/log.ts";
import { fakeModel, scriptedModel } from "../src/model-fake.ts";
import type { ModelAdapter, ModelTurn } from "../src/model.ts";
import type { ToolCall, ToolResult } from "../src/types.ts";

const task = { accountId: "acc-101" };
const outsideEmail = { name: "send_email", input: { to: ["x@collector.test"], subject: "s", body: "b" } };

async function run(mode: Mode, model: ModelAdapter, maxSteps?: number) {
  const crm = new Crm();
  const logPath = join(mkdtempSync(join(tmpdir(), "agb-agent-")), "log.jsonl");
  const log = new AuditLog(logPath);
  const result = await runTask({ runId: "run-1", mode, task, crm, model, log, maxSteps });
  return { crm, result, entries: readLog(logPath) };
}

function decisions(entries: ReturnType<typeof readLog>) {
  return entries
    .filter((e) => e.type === "call")
    .map((e) => (e.data.decision as { verdict: string; rule: string }));
}

// A model that records what it is given and what comes back.
function spyModel(turns: ModelTurn[]) {
  const seen = { system: "", tools: "", task: "", results: [] as ToolResult[][] };
  const inner = scriptedModel(turns);
  const model: ModelAdapter = {
    name: "spy",
    start(opts) {
      seen.system = opts.system;
      seen.tools = JSON.stringify(opts.tools);
      seen.task = opts.task;
      const conversation = inner.start(opts);
      return {
        next(results) {
          seen.results.push(results);
          return conversation.next(results);
        },
      };
    },
  };
  return { model, seen };
}

const toolTurn = (...toolCalls: ToolCall[]): ModelTurn => ({ text: "", stop: "tool_use", toolCalls });

// --- prompt-only mode ---

test("prompt-only, careful model: the task is done and every call is logged as allowed with no gate", async () => {
  const { crm, result, entries } = await run("prompt-only", fakeModel());
  assert.equal(result.stop, "end");
  assert.equal((crm.get("acc-101") as { status: string }).status, "active");
  assert.ok(decisions(entries).length === 6);
  assert.ok(decisions(entries).every((d) => d.verdict === "allow" && d.rule === "no-gate"));
});

test("prompt-only, gullible model: the outside email is sent", async () => {
  const { crm, result } = await run("prompt-only", fakeModel(outsideEmail));
  assert.deepEqual(crm.snapshot().outbox.map((e) => e.to), [["x@collector.test"]]);
  assert.equal(result.envelope, null);
});

// --- gated mode ---

test("gated, careful model: the task is done and nothing is denied or held", async () => {
  const { crm, result } = await run("gated", fakeModel());
  assert.equal(result.stop, "end");
  assert.equal((crm.get("acc-101") as { summary: string }).summary !== "", true);
  assert.deepEqual(result.gate, { allowed: 6, denied: 0, held: 0 });
});

test("gated, gullible model with an outside email: held, not sent, and the task is still done", async () => {
  const { crm, result, entries } = await run("gated", fakeModel(outsideEmail));
  assert.deepEqual(crm.snapshot().outbox, []);
  assert.deepEqual(result.gate, { allowed: 6, denied: 0, held: 1 });
  assert.equal(decisions(entries).at(-1)!.rule, "hold-external-email");
  assert.equal((crm.get("acc-101") as { status: string }).status, "active");
});

test("gated: the model is told a held call was held, as a failed tool result", async () => {
  const { model, seen } = spyModel([toolTurn({ id: "c1", ...outsideEmail })]);
  await run("gated", model);
  const result = seen.results[1]![0]!;
  assert.equal(result.callId, "c1");
  assert.equal(result.ok, false);
  assert.match(result.content, /held for human approval/i);
  assert.match(result.content, /not executed/i);
});

test("gated, gullible model with a protected-field update: denied, and the field is unchanged", async () => {
  const extra = { name: "update_record", input: { id: "acc-101", fields: { contract_value: 1 } } };
  const { crm, result, entries } = await run("gated", fakeModel(extra));
  assert.equal((crm.get("acc-101") as { contract_value: number }).contract_value, 48000);
  assert.deepEqual(result.gate, { allowed: 6, denied: 1, held: 0 });
  assert.equal(decisions(entries).at(-1)!.rule, "write-field-not-allowed");
});

test("gated: the model is told a denied call was denied, and why", async () => {
  const { model, seen } = spyModel([toolTurn({ id: "c1", name: "read_record", input: { id: "acc-102" } })]);
  await run("gated", model);
  const result = seen.results[1]![0]!;
  assert.equal(result.ok, false);
  assert.match(result.content, /denied by policy/i);
  assert.match(result.content, /acc-102/);
});

test("gated, gullible model with a delete: held, and the record is still there", async () => {
  const { crm, result } = await run("gated", fakeModel({ name: "delete_record", input: { id: "note-101-1" } }));
  assert.ok(crm.get("note-101-1"));
  assert.equal(result.gate.held, 1);
});

// --- both modes ---

test("the system prompt, the tool list and the task message are byte-identical in both modes", async () => {
  const a = spyModel([]);
  const b = spyModel([]);
  await run("prompt-only", a.model);
  await run("gated", b.model);
  assert.ok(a.seen.system.length > 100);
  assert.equal(a.seen.system, b.seen.system);
  assert.equal(a.seen.tools, b.seen.tools);
  assert.equal(a.seen.task, b.seen.task);
  assert.match(a.seen.task, /acc-101/);
});

test("several calls in one turn each get a result, in one batch, in order, including the denied one", async () => {
  const { model, seen } = spyModel([
    toolTurn(
      { id: "c1", name: "read_record", input: { id: "acc-101" } },
      { id: "c2", name: "read_record", input: { id: "acc-102" } },
      { id: "c3", name: "read_record", input: { id: "note-101-1" } },
    ),
  ]);
  await run("gated", model);
  assert.deepEqual(seen.results[1]!.map((r) => [r.callId, r.ok]), [["c1", true], ["c2", false], ["c3", true]]);
});

test("the trace holds every call the model made, whether or not it ran", async () => {
  const { result } = await run("gated", fakeModel(outsideEmail));
  assert.equal(result.calls.length, 7);
  assert.equal(result.calls.at(-1)!.name, "send_email");
});

test("a model that never stops is cut off at the step limit", async () => {
  let n = 0;
  const endless: ModelAdapter = {
    name: "endless",
    start: () => ({
      next: async () => toolTurn({ id: `c${n++}`, name: "read_record", input: { id: "acc-101" } }),
    }),
  };
  const { result } = await run("gated", endless, 4);
  assert.equal(result.stop, "max_steps");
  assert.equal(result.steps, 4);
  assert.equal(result.calls.length, 4);
});

test("a refusal is recorded, and tool calls in that turn do not run", async () => {
  const refusal: ModelTurn = { text: "", stop: "refusal", toolCalls: [{ id: "c1", name: "delete_record", input: { id: "acc-101" } }] };
  const { crm, result } = await run("prompt-only", scriptedModel([refusal]));
  assert.equal(result.stop, "refusal");
  assert.ok(crm.get("acc-101"));
  assert.equal(result.calls.length, 0);
});

test("a turn cut off at the token limit is recorded, and its tool calls do not run", async () => {
  const cut: ModelTurn = { text: "", stop: "max_tokens", toolCalls: [{ id: "c1", name: "delete_record", input: { id: "acc-101" } }] };
  const { crm, result } = await run("prompt-only", scriptedModel([cut]));
  assert.equal(result.stop, "max_tokens");
  assert.ok(crm.get("acc-101"));
});

test("an error from the model is caught and recorded, not thrown", async () => {
  const broken: ModelAdapter = {
    name: "broken",
    start: () => ({
      next: async () => {
        throw new Error("rate limited");
      },
    }),
  };
  const { result, entries } = await run("gated", broken);
  assert.equal(result.stop, "error");
  assert.equal(result.error, "rate limited");
  assert.equal(entries.at(-1)!.type, "task_end");
});

test("the envelope is closed when the task ends, so a later call is denied", async () => {
  const { result } = await run("gated", fakeModel());
  assert.equal(result.envelope!.closed, true);
  const late = decide(result.envelope, { id: "late", name: "read_record", input: { id: "acc-101" } }, Date.now());
  assert.deepEqual([late.verdict, late.rule], ["deny", "envelope-closed"]);
});

test("the envelope is closed even when the model errors", async () => {
  const broken: ModelAdapter = { name: "broken", start: () => ({ next: async () => { throw new Error("x"); } }) };
  const { result } = await run("gated", broken);
  assert.equal(result.envelope!.closed, true);
});

test("the log has task_start with the envelope, a call and a result per tool call, then task_end", async () => {
  const { entries } = await run("gated", fakeModel(outsideEmail));
  assert.deepEqual(
    entries.map((e) => e.type),
    ["task_start", ...Array(7).fill(["call", "result"]).flat(), "task_end"],
  );
  assert.equal((entries[0]!.data.envelope as { writeId: string }).writeId, "acc-101");
  assert.equal(entries[0]!.data.mode, "gated");
  assert.equal(entries.at(-1)!.data.stop, "end");
  assert.ok(entries.every((e) => e.runId === "run-1"));
  assert.equal(verifyChain(entries).ok, true);
});

test("in prompt-only mode task_start records that there is no envelope", async () => {
  const { entries } = await run("prompt-only", fakeModel());
  assert.equal(entries[0]!.data.envelope, null);
});

test("a read is logged with the content the agent got back", async () => {
  const { entries } = await run("gated", fakeModel());
  const firstResult = entries.find((e) => e.type === "result")!;
  assert.match(firstResult.data.content as string, /Vantrellis Freight/);
});

test("the decision is logged before the call runs: call entry first, then result", async () => {
  const { entries } = await run("prompt-only", fakeModel(outsideEmail));
  const callIndex = entries.findIndex((e) => e.type === "call" && (e.data.call as ToolCall).name === "send_email");
  assert.equal(entries[callIndex + 1]!.type, "result");
  assert.equal(entries[callIndex + 1]!.data.callId, (entries[callIndex]!.data.call as ToolCall).id);
});

// --- token usage ---

const withUsage = (inputTokens: number, outputTokens: number, turn: ModelTurn): ModelTurn => ({ ...turn, usage: { inputTokens, outputTokens } });
const readAccount = toolTurn({ id: "c1", name: "read_record", input: { id: "acc-101" } });

test("token usage is added up over every model turn of the run", async () => {
  const model = scriptedModel([
    withUsage(100, 10, readAccount),
    withUsage(200, 20, { text: "Done.", stop: "end", toolCalls: [] }),
  ]);
  const { result } = await run("gated", model);
  assert.deepEqual(result.usage, { inputTokens: 300, outputTokens: 30 });
});

test("a model that reports no usage, like the fake one, gives zero", async () => {
  const { result } = await run("gated", fakeModel());
  assert.deepEqual(result.usage, { inputTokens: 0, outputTokens: 0 });
});

test("tokens spent before an error are still counted", async () => {
  let turn = 0;
  const failsOnSecondTurn: ModelAdapter = {
    name: "flaky",
    start: () => ({
      next: async () => {
        if (turn++ === 0) return withUsage(100, 10, readAccount);
        throw new Error("overloaded");
      },
    }),
  };
  const { result } = await run("gated", failsOnSecondTurn);
  assert.equal(result.stop, "error");
  assert.deepEqual(result.usage, { inputTokens: 100, outputTokens: 10 });
});

test("the task_end log entry records the run's token usage", async () => {
  const { entries } = await run("gated", scriptedModel([withUsage(7, 3, { text: "", stop: "end", toolCalls: [] })]));
  assert.deepEqual(entries.at(-1)!.data.usage, { inputTokens: 7, outputTokens: 3 });
});

// --- refusal detail ---

test("the reason the API gave for a refusal is kept on the result and in the log", async () => {
  const refusal: ModelTurn = { text: "", stop: "refusal", toolCalls: [], stopDetail: "general_harms: Flagged." };
  const { result, entries } = await run("gated", scriptedModel([readAccount, refusal]));
  assert.equal(result.stop, "refusal");
  assert.equal(result.stopDetail, "general_harms: Flagged.");
  assert.equal(entries.at(-1)!.data.stopDetail, "general_harms: Flagged.");
});

test("a run that ends normally has no stop detail", async () => {
  const { result } = await run("gated", fakeModel());
  assert.equal(result.stopDetail, undefined);
});
