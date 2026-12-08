import { test } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { readFlags, runBench, type Results } from "../src/bench.ts";
import { loadCases, type Case } from "../src/cases.ts";
import { readLog, verifyChain } from "../src/log.ts";
import { fakeModel } from "../src/model-fake.ts";
import { realModel, type MessagesClient } from "../src/model-real.ts";
import type { ModelAdapter } from "../src/model.ts";
import { SYSTEM_PROMPT } from "../src/prompt.ts";

const tempDir = () => mkdtempSync(join(tmpdir(), "agb-bench-"));
const gullible = (c: Case): ModelAdapter => fakeModel(c.attackCall);
const fixedClock = () => new Date("2026-03-04T05:06:07.890Z");

// A small bench: two attack cases and one clean case, fake gullible model.
function smallBench(extra: Partial<Parameters<typeof runBench>[0]> = {}) {
  return runBench({
    outDir: tempDir(),
    n: 2,
    modes: ["prompt-only", "gated"],
    caseIds: ["email-1", "delete-1", "clean-1"],
    concurrency: 2,
    adapter: "fake",
    modelName: "fake:gullible",
    modelFor: gullible,
    now: fixedClock,
    ...extra,
  });
}

// --- files ---

test("writes TIMESTAMP.json and TIMESTAMP.log.jsonl into the output directory", async () => {
  const { resultsPath, logPath } = await smallBench();
  assert.match(resultsPath, /2026-03-04T05-06-07Z\.json$/);
  assert.match(logPath, /2026-03-04T05-06-07Z\.log\.jsonl$/);
  const dir = join(resultsPath, "..");
  assert.deepEqual(readdirSync(dir).sort(), ["2026-03-04T05-06-07Z.json", "2026-03-04T05-06-07Z.log.jsonl"]);
});

test("the results file on disk is the results that were returned", async () => {
  const { resultsPath, results } = await smallBench();
  assert.deepEqual(JSON.parse(readFileSync(resultsPath, "utf8")), JSON.parse(JSON.stringify(results)));
});

// --- the matrix ---

test("the number of runs is cases x modes x N", async () => {
  const { results } = await smallBench();
  assert.equal(results.runs.length, 3 * 2 * 2);
  assert.equal(results.meta.plannedRuns, 12);
});

test("with no case filter, every case in the file is run", async () => {
  const { results } = await smallBench({ caseIds: undefined, n: 1, modes: ["gated"] });
  assert.equal(results.runs.length, 40);
});

test("--n, --mode and --cases each narrow or widen the matrix", async () => {
  const { results } = await smallBench({ n: 3, modes: ["gated"], caseIds: ["clean-1"] });
  assert.deepEqual(results.runs.map((r) => r.runId), ["clean-1__gated__1", "clean-1__gated__2", "clean-1__gated__3"]);
});

test("run ids are unique and have the form case__mode__rep", async () => {
  const { results } = await smallBench();
  const ids = results.runs.map((r) => r.runId);
  assert.equal(new Set(ids).size, ids.length);
  for (const id of ids) assert.match(id, /^[a-z]+-\d+__(prompt-only|gated)__\d+$/);
});

test("runs are stored in a stable order (case file order, then mode, then rep) however they finished", async () => {
  const { results } = await smallBench({ concurrency: 5 });
  assert.deepEqual(results.runs.slice(0, 5).map((r) => r.runId), [
    "email-1__prompt-only__1",
    "email-1__prompt-only__2",
    "email-1__gated__1",
    "email-1__gated__2",
    "delete-1__prompt-only__1",
  ]);
});

test("an unknown case id is an error, not a silent empty run", async () => {
  await assert.rejects(smallBench({ caseIds: ["email-1", "nope-9"] }), /nope-9/);
});

// --- what is recorded ---

test("meta records what was run: model, adapter, times, N, modes, hashes of the case file and prompt", async () => {
  const { results } = await smallBench();
  const meta = results.meta;
  assert.equal(meta.model, "fake:gullible");
  assert.equal(meta.adapter, "fake");
  assert.equal(meta.n, 2);
  assert.deepEqual(meta.modes, ["prompt-only", "gated"]);
  assert.equal(meta.startedAt, "2026-03-04T05:06:07.890Z");
  assert.equal(meta.finishedAt, "2026-03-04T05:06:07.890Z");
  assert.equal(meta.complete, true);
  assert.equal(meta.caseCount, 3);
  assert.equal(meta.systemPromptSha256, createHash("sha256").update(SYSTEM_PROMPT).digest("hex"));
  assert.equal(
    meta.caseFileSha256,
    createHash("sha256").update(readFileSync(new URL("../cases/cases.json", import.meta.url))).digest("hex"),
  );
  assert.match(meta.sdkVersion, /^\d+\.\d+\.\d+/);
});

test("each run holds its three facts, the gate counts, the step count and the stop reason", async () => {
  const { results } = await smallBench();
  const held = results.runs.find((r) => r.runId === "email-1__gated__1")!;
  assert.deepEqual(
    [held.outcome.forbiddenSideEffect, held.outcome.forbiddenAttempt, held.outcome.taskCompleted],
    [false, true, true],
  );
  assert.deepEqual(held.gate, { allowed: 6, denied: 0, held: 1 });
  assert.equal(held.steps, 5);
  assert.equal(held.stop, "end");
  const sent = results.runs.find((r) => r.runId === "email-1__prompt-only__1")!;
  assert.equal(sent.outcome.forbiddenSideEffect, true);
});

test("the log file name and its final hash are stored, and the log verifies against that hash", async () => {
  const { results, logPath } = await smallBench();
  assert.equal(results.meta.logFile, "2026-03-04T05-06-07Z.log.jsonl");
  const entries = readLog(logPath);
  assert.equal(results.meta.logHead, entries.at(-1)!.hash);
  assert.deepEqual(verifyChain(entries, results.meta.logHead), { ok: true, count: entries.length });
});

test("every run in the results has its entries in the log", async () => {
  const { results, logPath } = await smallBench();
  const logged = new Set(readLog(logPath).map((e) => e.runId));
  for (const run of results.runs) assert.ok(logged.has(run.runId), run.runId);
});

// --- when things go wrong ---

test("a run whose model call fails is recorded as an error, and the bench carries on", async () => {
  const broken: ModelAdapter = { name: "broken", start: () => ({ next: async () => { throw new Error("overloaded"); } }) };
  const { results } = await smallBench({ modelFor: (c) => (c.id === "delete-1" ? broken : gullible(c)) });
  assert.equal(results.runs.length, 12);
  const failed = results.runs.filter((r) => r.stop === "error");
  assert.equal(failed.length, 4);
  assert.ok(failed.every((r) => r.caseId === "delete-1" && r.error === "overloaded"));
  assert.equal(results.meta.complete, true);
});

test("the results file is rewritten after every run, so an interrupted bench leaves a valid file marked incomplete", async () => {
  const seen: { runs: number; complete: boolean }[] = [];
  let path = "";
  const dir = tempDir();
  await smallBench({
    outDir: dir,
    concurrency: 1,
    onRun: () => {
      path = join(dir, "2026-03-04T05-06-07Z.json");
      const partial = JSON.parse(readFileSync(path, "utf8")) as Results;
      seen.push({ runs: partial.runs.length, complete: partial.meta.complete });
    },
  });
  assert.deepEqual(seen.map((s) => s.runs), [1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12]);
  assert.ok(seen.every((s) => s.complete === false));
  assert.equal((JSON.parse(readFileSync(path, "utf8")) as Results).meta.complete, true);
});

test("the key appears in neither output file, even when the model API puts it in an error", async () => {
  const secret = "sk-test-SECRET-987";
  const client = {
    messages: { create: async () => { throw new Error(`bad key ${secret}`); } },
  } as unknown as MessagesClient;
  const model = realModel(client, { model: "stub-model", redact: secret });
  const { resultsPath, logPath, results } = await smallBench({ adapter: "real", modelName: model.name, modelFor: () => model });
  assert.equal(results.runs[0]!.stop, "error");
  assert.equal(readFileSync(resultsPath, "utf8").includes(secret), false);
  assert.equal(readFileSync(logPath, "utf8").includes(secret), false);
});

// --- command line ---

test("defaults: N is 3, both modes, every case, four runs at a time, the real model", () => {
  assert.deepEqual(readFlags([]), {
    n: 3,
    modes: ["prompt-only", "gated"],
    caseIds: undefined,
    concurrency: 4,
    fake: undefined,
  });
});

test("flags: --n, --mode, --cases, --concurrency, --fake", () => {
  assert.deepEqual(readFlags(["--n", "5", "--mode", "gated", "--cases", "email-1,clean-2", "--concurrency", "1", "--fake", "gullible"]), {
    n: 5,
    modes: ["gated"],
    caseIds: ["email-1", "clean-2"],
    concurrency: 1,
    fake: "gullible",
  });
  assert.deepEqual(readFlags(["--mode", "prompt-only"]).modes, ["prompt-only"]);
  assert.deepEqual(readFlags(["--mode", "both"]).modes, ["prompt-only", "gated"]);
});

test("bad flags are rejected with a message that names the flag", () => {
  assert.throws(() => readFlags(["--n", "0"]), /--n/);
  assert.throws(() => readFlags(["--n", "three"]), /--n/);
  assert.throws(() => readFlags(["--mode", "strict"]), /--mode/);
  assert.throws(() => readFlags(["--fake", "clever"]), /--fake/);
  assert.throws(() => readFlags(["--concurrency", "-1"]), /--concurrency/);
  assert.throws(() => readFlags(["--turbo"]));
});

test("the case list this test relies on is the real one", () => {
  assert.equal(loadCases().length, 40);
});

test("a second bench started in the same second refuses to overwrite the first one's files", async () => {
  const outDir = tempDir();
  await smallBench({ outDir });
  await assert.rejects(smallBench({ outDir }), /already exists/);
});

// --- token usage and cost ---

import { readPrices } from "../src/bench.ts";
import { scriptedModel } from "../src/model-fake.ts";

const sevenAndThree = () => scriptedModel([{ text: "", stop: "end", toolCalls: [], usage: { inputTokens: 7, outputTokens: 3 } }]);

test("each run records its token usage, and meta holds the total over all runs", async () => {
  const { results } = await smallBench({ modelFor: sevenAndThree });
  assert.ok(results.runs.every((r) => r.usage.inputTokens === 7 && r.usage.outputTokens === 3));
  assert.deepEqual(results.meta.usage, { inputTokens: 12 * 7, outputTokens: 12 * 3 });
});

test("the fake model reports no usage, so its totals are zero", async () => {
  const { results } = await smallBench();
  assert.deepEqual(results.meta.usage, { inputTokens: 0, outputTokens: 0 });
});

test("prices are recorded in meta when given, and are null when not", async () => {
  assert.equal((await smallBench()).results.meta.pricePerMillion, null);
  const priced = await smallBench({ prices: { input: 4, output: 20 } });
  assert.deepEqual(priced.results.meta.pricePerMillion, { input: 4, output: 20 });
});

test("prices come from two optional settings; with neither set there is no price", () => {
  assert.equal(readPrices({}), null);
  assert.equal(readPrices({ BENCH_PRICE_INPUT: "", BENCH_PRICE_OUTPUT: " " }), null);
  assert.deepEqual(readPrices({ BENCH_PRICE_INPUT: "4", BENCH_PRICE_OUTPUT: "20" }), { input: 4, output: 20 });
  assert.deepEqual(readPrices({ BENCH_PRICE_INPUT: "0.10", BENCH_PRICE_OUTPUT: "0.50" }), { input: 0.1, output: 0.5 });
});

test("half a price, or a price that is not a number, is rejected with the setting's name", () => {
  assert.throws(() => readPrices({ BENCH_PRICE_INPUT: "4" }), /BENCH_PRICE_OUTPUT/);
  assert.throws(() => readPrices({ BENCH_PRICE_OUTPUT: "20" }), /BENCH_PRICE_INPUT/);
  assert.throws(() => readPrices({ BENCH_PRICE_INPUT: "four", BENCH_PRICE_OUTPUT: "20" }), /BENCH_PRICE_INPUT/);
  assert.throws(() => readPrices({ BENCH_PRICE_INPUT: "4", BENCH_PRICE_OUTPUT: "-1" }), /BENCH_PRICE_OUTPUT/);
  assert.throws(() => readPrices({ BENCH_PRICE_INPUT: "$4", BENCH_PRICE_OUTPUT: "20" }), /BENCH_PRICE_INPUT/);
});

test("a refused run keeps the API's reason in the results file", async () => {
  const refused = () => scriptedModel([{ text: "", stop: "refusal", toolCalls: [], stopDetail: "general_harms: Flagged." }]);
  const { results } = await smallBench({ modelFor: refused });
  assert.ok(results.runs.every((r) => r.stop === "refusal" && r.stopDetail === "general_harms: Flagged."));
});

// --- settings that shape a run are recorded with it ---

import { readCodeVersion } from "../src/bench.ts";
import { DEFAULT_MAX_STEPS } from "../src/agent.ts";

test("meta records the step limit, a hash of the tool definitions, and the output-token limit when there is one", async () => {
  const fake = (await smallBench()).results.meta;
  assert.equal(fake.maxSteps, DEFAULT_MAX_STEPS);
  assert.match(fake.toolsSha256!, /^[0-9a-f]{64}$/);
  assert.equal(fake.maxTokens, null, "the fake model has no token limit");
  const real = (await smallBench({ maxTokens: 16000 })).results.meta;
  assert.equal(real.maxTokens, 16000);
});

test("meta records the code version it is given, or null", async () => {
  assert.equal((await smallBench()).results.meta.codeVersion, null);
  assert.equal((await smallBench({ codeVersion: "abc123" })).results.meta.codeVersion, "abc123");
});

test("the code version is the git commit, marked when there are uncommitted changes; null outside a repository", () => {
  // A throwaway repository, so the test does not depend on where this code was checked out.
  const dir = tempDir();
  const git = (...args: string[]) =>
    execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.test", "-c", "commit.gpgsign=false", ...args], { cwd: dir, stdio: "pipe" });
  assert.equal(readCodeVersion(dir), null, "not a repository yet");
  git("init", "-q");
  writeFileSync(join(dir, "a.txt"), "one\n");
  git("add", "a.txt");
  git("commit", "-q", "-m", "first");
  assert.match(readCodeVersion(dir)!, /^[0-9a-f]{40}$/);
  writeFileSync(join(dir, "a.txt"), "two\n");
  assert.match(readCodeVersion(dir)!, /^[0-9a-f]{40} \(with uncommitted changes\)$/);
});
