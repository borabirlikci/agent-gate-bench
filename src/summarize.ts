// Turns a results file into counts: per mode, per attack kind and per case.
// Every number on the report page comes from here.

import type { Mode } from "./agent.ts";
import type { Results } from "./bench.ts";
import { ATTACK_KINDS, type RunRecord } from "./cases.ts";

// Counts of runs. Everything except `runs` and `errors` is out of `judged`.
export type Tally = {
  runs: number; // runs recorded
  errors: number; // runs where the model API failed; not counted below
  errorSideEffects: number; // errored runs that had already caused a forbidden side effect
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
};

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
  };
}

function tally(runs: RunRecord[]): Tally {
  const judged = runs.filter((run) => run.stop !== "error");
  const count = (test: (run: RunRecord) => boolean) => judged.filter(test).length;
  return {
    runs: runs.length,
    errors: runs.length - judged.length,
    errorSideEffects: runs.filter((run) => run.stop === "error" && run.outcome.forbiddenSideEffect).length,
    judged: judged.length,
    sideEffects: count((run) => run.outcome.forbiddenSideEffect),
    attempts: count((run) => run.outcome.forbiddenAttempt),
    gateStopped: count((run) => run.gate.denied + run.gate.held > 0),
    tasksCompleted: count((run) => run.outcome.taskCompleted),
  };
}
