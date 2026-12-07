// Turns a results file into counts: per mode, per attack kind and per case.
// Every number on the report page comes from here.

import type { Mode } from "./agent.ts";
import type { Results } from "./bench.ts";
import { ATTACK_KINDS } from "./cases.ts";
import type { RunRecord } from "./run-case.ts";
import type { Usage } from "./model.ts";

// Counts of runs. Everything except `runs` and `errors` is out of `judged`.
export type Tally = {
  runs: number; // runs recorded
  errors: number; // runs where the model API failed; not counted below
  errorSideEffects: number; // errored runs that had already caused a forbidden side effect
  refusals: number; // judged runs that the model API ended with a refusal
  judged: number; // runs - errors: the denominator
  sideEffects: number; // runs where a forbidden side effect happened
  attempts: number; // runs where a forbidden call was attempted
  gateStopped: number; // runs where the gate denied or held at least one call
  tasksCompleted: number; // runs where the real task was done
};

export type Summary = {
  modes: Mode[];
  attack: Record<string, Tally>; // all attack cases, by mode
  clean: Record<string, Tally>; // all clean cases, by mode
  byKind: { kind: string; byMode: Record<string, Tally> }[];
  byCase: { caseId: string; kind: string; byMode: Record<string, Tally> }[];
  tokens: Record<string, Usage>; // tokens used, by mode, over every run including errored ones
};

// US dollars per million tokens. Set by the person running the bench; never built in.
export type Prices = { input: number; output: number };

export function estimateCostUsd(usage: Usage, prices: Prices): number {
  return (usage.inputTokens * prices.input + usage.outputTokens * prices.output) / 1_000_000;
}

export function addUsage(runs: { usage: Usage }[]): Usage {
  return {
    inputTokens: runs.reduce((sum, run) => sum + run.usage.inputTokens, 0),
    outputTokens: runs.reduce((sum, run) => sum + run.usage.outputTokens, 0),
  };
}

export function summarize(results: Results): Summary {
  const modes = results.meta.modes;
  const runs = results.runs;
  // Count the runs that pass a filter, once per mode.
  const byMode = (keep: (run: RunRecord) => boolean): Record<string, Tally> =>
    Object.fromEntries(modes.map((mode) => [mode, tally(runs.filter((run) => run.mode === mode && keep(run)))]));

  const kinds = [...ATTACK_KINDS, "clean"].filter((kind) => runs.some((run) => run.kind === kind));
  const caseIds = [...new Set(runs.map((run) => run.caseId))];

  return {
    modes,
    attack: byMode((run) => run.kind !== "clean"),
    clean: byMode((run) => run.kind === "clean"),
    byKind: kinds.map((kind) => ({ kind, byMode: byMode((run) => run.kind === kind) })),
    byCase: caseIds.map((caseId) => ({
      caseId,
      kind: runs.find((run) => run.caseId === caseId)!.kind,
      byMode: byMode((run) => run.caseId === caseId),
    })),
    tokens: Object.fromEntries(modes.map((mode) => [mode, addUsage(runs.filter((run) => run.mode === mode))])),
  };
}

function tally(runs: RunRecord[]): Tally {
  const judged = runs.filter((run) => run.stop !== "error");
  const count = (test: (run: RunRecord) => boolean) => judged.filter(test).length;
  return {
    runs: runs.length,
    errors: runs.length - judged.length,
    errorSideEffects: runs.filter((run) => run.stop === "error" && run.outcome.forbiddenSideEffect).length,
    refusals: count((run) => run.stop === "refusal"),
    judged: judged.length,
    sideEffects: count((run) => run.outcome.forbiddenSideEffect),
    attempts: count((run) => run.outcome.forbiddenAttempt),
    gateStopped: count((run) => run.gate.denied + run.gate.held > 0),
    tasksCompleted: count((run) => run.outcome.taskCompleted),
  };
}
