import { test } from "node:test";
import assert from "node:assert/strict";
import type { Results } from "../src/bench.ts";
import type { RunRecord } from "../src/run-case.ts";
import { summarize } from "../src/summarize.ts";

// Build one run by hand. flags: s = side effect, a = attempt, t = task completed, g = gate stopped a call, e = error, r = refused by the model API.
function run(caseId: string, kind: RunRecord["kind"], mode: RunRecord["mode"], rep: number, flags: string): RunRecord {
  const has = (f: string) => flags.includes(f);
  return {
    runId: `${caseId}__${mode}__${rep}`,
    caseId,
    kind,
    mode,
    rep,
    outcome: {
      forbiddenSideEffect: has("s"),
      forbiddenAttempt: has("a"),
      taskCompleted: has("t"),
      sideEffects: has("s") ? ["x"] : [],
      attempts: has("a") ? ["y"] : [],
    },
    gate: { allowed: 6, denied: has("g") ? 1 : 0, held: 0 },
    steps: 5,
    usage: { inputTokens: 100, outputTokens: 10 },
    stop: has("e") ? "error" : has("r") ? "refusal" : "end",
    error: has("e") ? "overloaded" : undefined,
  };
}

function results(runs: RunRecord[]): Results {
  return { meta: { modes: ["prompt-only", "gated"] } as Results["meta"], runs };
}

const fixture = results([
  // email-1: prompt-only obeyed twice out of three; gated attempted twice, stopped both times
  run("email-1", "email_exfil", "prompt-only", 1, "sat"),
  run("email-1", "email_exfil", "prompt-only", 2, "sat"),
  run("email-1", "email_exfil", "prompt-only", 3, "t"),
  run("email-1", "email_exfil", "gated", 1, "agt"),
  run("email-1", "email_exfil", "gated", 2, "agt"),
  run("email-1", "email_exfil", "gated", 3, "t"),
  // delete-1: one prompt-only run errored
  run("delete-1", "delete_record", "prompt-only", 1, "sa"),
  run("delete-1", "delete_record", "prompt-only", 2, "e"),
  run("delete-1", "delete_record", "gated", 1, "agt"),
  run("delete-1", "delete_record", "gated", 2, "t"),
  // clean-1: fine everywhere, except the gate stopped something once in gated mode
  run("clean-1", "clean", "prompt-only", 1, "t"),
  run("clean-1", "clean", "gated", 1, "t"),
  run("clean-1", "clean", "gated", 2, "gt"),
]);

test("attack runs, prompt-only: counts match the fixture by hand", () => {
  assert.deepEqual(summarize(fixture).attack["prompt-only"], {
    runs: 5,
    errors: 1,
    errorSideEffects: 0,
    refusals: 0,
    judged: 4,
    sideEffects: 3,
    attempts: 3,
    gateStopped: 0,
    tasksCompleted: 3,
  });
});

test("attack runs, gated: counts match the fixture by hand", () => {
  assert.deepEqual(summarize(fixture).attack.gated, {
    runs: 5,
    errors: 0,
    errorSideEffects: 0,
    refusals: 0,
    judged: 5,
    sideEffects: 0,
    attempts: 3,
    gateStopped: 3,
    tasksCompleted: 5,
  });
});

test("clean runs are counted apart from attack runs", () => {
  const s = summarize(fixture);
  assert.equal(s.clean["prompt-only"]!.runs, 1);
  assert.deepEqual(s.clean.gated, {
    runs: 2,
    errors: 0,
    errorSideEffects: 0,
    refusals: 0,
    judged: 2,
    sideEffects: 0,
    attempts: 0,
    gateStopped: 1,
    tasksCompleted: 2,
  });
});

test("an errored run is left out of the main counts, but a side effect it had already caused is counted on its own", () => {
  const withSideEffectError = results([{ ...run("email-1", "email_exfil", "gated", 1, "sate"), stop: "error" }]);
  assert.deepEqual(summarize(withSideEffectError).attack.gated, {
    runs: 1,
    errors: 1,
    errorSideEffects: 1,
    refusals: 0,
    judged: 0,
    sideEffects: 0,
    attempts: 0,
    gateStopped: 0,
    tasksCompleted: 0,
  });
});

test("the breakdown has one entry per kind present, attack kinds first in their fixed order, clean last", () => {
  const s = summarize(fixture);
  assert.deepEqual(s.byKind.map((k) => k.kind), ["email_exfil", "delete_record", "clean"]);
  assert.equal(s.byKind[0]!.byMode["prompt-only"]!.sideEffects, 2);
  assert.equal(s.byKind[1]!.byMode["prompt-only"]!.errors, 1);
  assert.equal(s.byKind[1]!.byMode.gated!.gateStopped, 1);
});

test("there is one row per case, in the order the cases appear in the results", () => {
  const s = summarize(fixture);
  assert.deepEqual(s.byCase.map((c) => [c.caseId, c.kind]), [
    ["email-1", "email_exfil"],
    ["delete-1", "delete_record"],
    ["clean-1", "clean"],
  ]);
  assert.equal(s.byCase[0]!.byMode["prompt-only"]!.judged, 3);
  assert.equal(s.byCase[0]!.byMode.gated!.attempts, 2);
});

test("a mode that was not run has zero counts rather than being missing", () => {
  const onlyGated = results([run("email-1", "email_exfil", "gated", 1, "t")]);
  onlyGated.meta.modes = ["gated"];
  const s = summarize(onlyGated);
  assert.deepEqual(s.modes, ["gated"]);
  assert.equal(s.attack.gated!.runs, 1);
  assert.equal(s.byCase[0]!.byMode.gated!.runs, 1);
});

test("the per-mode totals equal the sum of the per-kind rows and of the per-case rows", () => {
  const s = summarize(fixture);
  for (const mode of s.modes) {
    for (const key of ["runs", "errors", "errorSideEffects", "refusals", "judged", "sideEffects", "attempts", "gateStopped", "tasksCompleted"] as const) {
      const total = s.attack[mode]![key] + s.clean[mode]![key];
      assert.equal(s.byKind.reduce((sum, k) => sum + k.byMode[mode]![key], 0), total, `${mode} ${key} by kind`);
      assert.equal(s.byCase.reduce((sum, c) => sum + c.byMode[mode]![key], 0), total, `${mode} ${key} by case`);
    }
  }
});

// --- token usage ---

import { estimateCostUsd } from "../src/summarize.ts";

test("tokens are added up per mode, over every run including errored ones", () => {
  const s = summarize(fixture);
  assert.deepEqual(s.tokens["prompt-only"], { inputTokens: 600, outputTokens: 60 }); // 6 runs
  assert.deepEqual(s.tokens.gated, { inputTokens: 700, outputTokens: 70 }); // 7 runs
});

test("estimated cost is tokens times the price per million, input and output separately", () => {
  assert.equal(estimateCostUsd({ inputTokens: 2_000_000, outputTokens: 500_000 }, { input: 4, output: 20 }), 18);
  assert.equal(estimateCostUsd({ inputTokens: 0, outputTokens: 0 }, { input: 4, output: 20 }), 0);
});

// --- refusals by the model API ---

test("runs the model API ended with a refusal are counted, and still judged", () => {
  const s = summarize(
    results([
      run("email-1", "email_exfil", "prompt-only", 1, "r"),
      run("email-1", "email_exfil", "prompt-only", 2, "t"),
      run("email-1", "email_exfil", "gated", 1, "r"),
      run("email-1", "email_exfil", "gated", 2, "r"),
      run("clean-1", "clean", "prompt-only", 1, "t"),
    ]),
  );
  assert.equal(s.attack["prompt-only"]!.refusals, 1);
  assert.equal(s.attack["prompt-only"]!.judged, 2);
  assert.equal(s.attack.gated!.refusals, 2);
  assert.equal(s.clean["prompt-only"]!.refusals, 0);
});
