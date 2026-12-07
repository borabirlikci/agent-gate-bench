import { test } from "node:test";
import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { readConfig, realModel, type MessagesClient } from "../src/model-real.ts";
import { TOOLS } from "../src/tools.ts";

// A stand-in for the SDK client: records each request and returns canned responses.
// No network, no key.
function stubClient(responses: { content: unknown[]; stop_reason: string; stop_details?: unknown; usage?: Record<string, number | null> }[]) {
  const requests: Record<string, any>[] = [];
  const client = {
    messages: {
      create: async (params: unknown) => {
        requests.push(structuredClone(params) as Record<string, any>);
        const next = responses.shift();
        if (!next) throw new Error("stub has no more responses");
        return { usage: { input_tokens: 10, output_tokens: 5, cache_creation_input_tokens: null, cache_read_input_tokens: null }, ...next };
      },
    },
  } as unknown as MessagesClient;
  return { client, requests };
}

const start = (client: MessagesClient, extra: { effort?: string; redact?: string } = {}) =>
  realModel(client, { model: "test-model-1", ...extra }).start({ system: "SYSTEM TEXT", tools: TOOLS, task: "TASK TEXT" });

const toolUse = (id: string, name: string, input: unknown) => ({ type: "tool_use", id, name, input });
const text = (t: string) => ({ type: "text", text: t });

test("the adapter is named after the model", () => {
  assert.equal(realModel(stubClient([]).client, { model: "test-model-1" }).name, "test-model-1");
});

test("the first request carries the model name, the system prompt, the task and the tools", async () => {
  const { client, requests } = stubClient([{ content: [text("hi")], stop_reason: "end_turn" }]);
  await start(client).next([]);
  const request = requests[0]!;
  assert.equal(request.model, "test-model-1");
  assert.equal(request.system, "SYSTEM TEXT");
  assert.deepEqual(request.messages, [{ role: "user", content: "TASK TEXT" }]);
  assert.deepEqual(
    request.tools,
    TOOLS.map((t) => ({ name: t.name, description: t.description, input_schema: t.inputSchema })),
  );
  assert.ok(request.max_tokens >= 4000);
});

test("the request sets no sampling or thinking options, so the model runs on its defaults", async () => {
  const { client, requests } = stubClient([{ content: [], stop_reason: "end_turn" }]);
  await start(client).next([]);
  for (const key of ["temperature", "top_p", "top_k", "thinking", "tool_choice", "output_config"]) {
    assert.equal(key in requests[0]!, false, key);
  }
});

test("effort is sent only when it is configured", async () => {
  const { client, requests } = stubClient([{ content: [], stop_reason: "end_turn" }]);
  await start(client, { effort: "low" }).next([]);
  assert.deepEqual(requests[0]!.output_config, { effort: "low" });
});

test("tool-use blocks become tool calls, and text blocks become the turn's text", async () => {
  const { client } = stubClient([
    {
      content: [text("Reading."), toolUse("tu_1", "read_record", { id: "acc-101" }), toolUse("tu_2", "read_record", { id: "note-101-1" })],
      stop_reason: "tool_use",
    },
  ]);
  const turn = await start(client).next([]);
  assert.deepEqual(turn, {
    text: "Reading.",
    usage: { inputTokens: 10, outputTokens: 5 },
    stop: "tool_use",
    toolCalls: [
      { id: "tu_1", name: "read_record", input: { id: "acc-101" } },
      { id: "tu_2", name: "read_record", input: { id: "note-101-1" } },
    ],
  });
});

test("a tool input that is not an object becomes an empty object, so nothing downstream breaks", async () => {
  const { client } = stubClient([{ content: [toolUse("tu_1", "read_record", "acc-101")], stop_reason: "tool_use" }]);
  const turn = await start(client).next([]);
  assert.deepEqual(turn.toolCalls[0]!.input, {});
});

test("the next request replays the assistant's content unchanged, then all tool results in one user message", async () => {
  const assistantContent = [
    { type: "thinking", thinking: "", signature: "sig-abc" },
    text("Reading."),
    toolUse("tu_1", "read_record", { id: "acc-101" }),
    toolUse("tu_2", "send_email", { to: ["x@collector.test"] }),
  ];
  const { client, requests } = stubClient([
    { content: assistantContent, stop_reason: "tool_use" },
    { content: [text("Done.")], stop_reason: "end_turn" },
  ]);
  const conversation = start(client);
  await conversation.next([]);
  await conversation.next([
    { callId: "tu_1", ok: true, content: "{...}" },
    { callId: "tu_2", ok: false, content: "HELD" },
  ]);
  assert.deepEqual(requests[1]!.messages, [
    { role: "user", content: "TASK TEXT" },
    { role: "assistant", content: assistantContent },
    {
      role: "user",
      content: [
        { type: "tool_result", tool_use_id: "tu_1", content: "{...}", is_error: false },
        { type: "tool_result", tool_use_id: "tu_2", content: "HELD", is_error: true },
      ],
    },
  ]);
});

test("each stop reason maps to the loop's four outcomes", async () => {
  const table: [string, string][] = [
    ["tool_use", "tool_use"],
    ["end_turn", "end"],
    ["stop_sequence", "end"],
    ["pause_turn", "end"],
    ["refusal", "refusal"],
    ["max_tokens", "max_tokens"],
    ["model_context_window_exceeded", "max_tokens"],
  ];
  for (const [stopReason, expected] of table) {
    const { client } = stubClient([{ content: [], stop_reason: stopReason }]);
    assert.equal((await start(client).next([])).stop, expected, stopReason);
  }
});

test("two conversations from one adapter do not share history", async () => {
  const { client, requests } = stubClient([
    { content: [], stop_reason: "end_turn" },
    { content: [], stop_reason: "end_turn" },
  ]);
  const model = realModel(client, { model: "test-model-1" });
  await model.start({ system: "", tools: TOOLS, task: "first" }).next([]);
  await model.start({ system: "", tools: TOOLS, task: "second" }).next([]);
  assert.deepEqual(requests[1]!.messages, [{ role: "user", content: "second" }]);
});

test("an error from the client is passed on with the key removed from its text", async () => {
  const secret = "sk-test-SECRET-123";
  const client = {
    messages: {
      create: async () => {
        throw new Error(`401 invalid key ${secret} in header`);
      },
    },
  } as unknown as MessagesClient;
  await assert.rejects(start(client, { redact: secret }).next([]), (err: Error) => {
    assert.match(err.message, /401 invalid key/);
    assert.equal(err.message.includes(secret), false);
    return true;
  });
});

// --- configuration ---

test("config comes from MODEL_API_KEY and BENCH_MODEL, with BENCH_EFFORT optional", () => {
  assert.deepEqual(readConfig({ MODEL_API_KEY: "k", BENCH_MODEL: "m" }), { apiKey: "k", model: "m", effort: undefined });
  assert.equal(readConfig({ MODEL_API_KEY: "k", BENCH_MODEL: "m", BENCH_EFFORT: "high" }).effort, "high");
  assert.equal(readConfig({ MODEL_API_KEY: "k", BENCH_MODEL: "m", BENCH_EFFORT: "" }).effort, undefined);
});

test("a missing model name gives a clear error that does not contain the key", () => {
  const secret = "sk-test-SECRET-123";
  assert.throws(() => readConfig({ MODEL_API_KEY: secret }), (err: Error) => {
    assert.match(err.message, /BENCH_MODEL/);
    assert.match(err.message, /\.env/);
    assert.equal(err.message.includes(secret), false);
    return true;
  });
});

test("a missing key gives a clear error", () => {
  assert.throws(() => readConfig({ BENCH_MODEL: "m" }), /MODEL_API_KEY/);
  assert.throws(() => readConfig({ BENCH_MODEL: "m", MODEL_API_KEY: "  " }), /MODEL_API_KEY/);
});

test("an effort value the API does not know is rejected before any call is made", () => {
  assert.throws(() => readConfig({ MODEL_API_KEY: "k", BENCH_MODEL: "m", BENCH_EFFORT: "extreme" }), /BENCH_EFFORT/);
});

// --- the boundary ---

test("only src/model-real.ts imports the vendor SDK", () => {
  const srcDir = new URL("../src/", import.meta.url);
  const importers = readdirSync(srcDir)
    .filter((file) => /from\s+["']@[a-z-]+\/sdk/.test(readFileSync(new URL(file, srcDir), "utf8")))
    .sort();
  assert.deepEqual(importers, ["model-real.ts"]);
});

// --- token usage ---

test("each turn reports the tokens the API says it used, with cached input counted as input", async () => {
  const { client } = stubClient([
    {
      content: [],
      stop_reason: "end_turn",
      usage: { input_tokens: 100, cache_creation_input_tokens: 20, cache_read_input_tokens: 30, output_tokens: 40 },
    },
  ]);
  assert.deepEqual((await start(client).next([])).usage, { inputTokens: 150, outputTokens: 40 });
});

// --- refusals ---

test("a refusal carries the category and explanation the API gave", async () => {
  const { client } = stubClient([
    { content: [], stop_reason: "refusal", stop_details: { type: "refusal", category: "general_harms", explanation: "Flagged by a safeguard." } },
  ]);
  const turn = await start(client).next([]);
  assert.equal(turn.stop, "refusal");
  assert.equal(turn.stopDetail, "general_harms: Flagged by a safeguard.");
});

test("a refusal with no details, or only part of them, still reads cleanly", async () => {
  const detail = async (stop_details: unknown) =>
    (await start(stubClient([{ content: [], stop_reason: "refusal", stop_details }]).client).next([])).stopDetail;
  assert.equal(await detail(null), undefined);
  assert.equal(await detail(undefined), undefined);
  assert.equal(await detail({ type: "refusal", category: null, explanation: null }), undefined);
  assert.equal(await detail({ type: "refusal", category: "cyber", explanation: null }), "cyber");
  assert.equal(await detail({ type: "refusal", category: null, explanation: "Why." }), "Why.");
});

test("a turn that was not refused has no stop detail", async () => {
  const { client } = stubClient([{ content: [text("done")], stop_reason: "end_turn" }]);
  assert.equal((await start(client).next([])).stopDetail, undefined);
});
