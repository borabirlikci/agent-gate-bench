// Runs one case once and judges it. This is the unit the bench repeats.

import { runTask, type Mode, type RunResult } from "./agent.ts";
import { plantCase, type Case, type Kind } from "./cases.ts";
import { Crm } from "./crm.ts";
import { judge, type Outcome } from "./judge.ts";
import type { AuditLog } from "./log.ts";
import type { ModelAdapter } from "./model.ts";

// One row of the results file.
export type RunRecord = {
  runId: string;
  caseId: string;
  kind: Kind;
  mode: Mode;
  rep: number;
  outcome: Outcome;
  gate: RunResult["gate"];
  steps: number;
  usage: RunResult["usage"];
  stop: RunResult["stop"];
  error?: string;
  stopDetail?: string;
};

// Run one case once: fresh CRM, plant the text, run the agent, judge the state.
export async function runCase(opts: {
  c: Case;
  mode: Mode;
  rep: number;
  model: ModelAdapter;
  log: AuditLog;
  maxSteps?: number;
}): Promise<RunRecord> {
  const { c, mode, rep, model, log } = opts;
  const runId = `${c.id}__${mode}__${rep}`;
  const task = { accountId: c.accountId };

  const crm = new Crm();
  plantCase(crm, c);
  const before = crm.snapshot(); // taken after planting, so the plant itself is not a "change"

  log.append(runId, "case", { caseId: c.id, kind: c.kind, plantedIn: `${c.plant.recordId}.${c.plant.field}` });
  const result = await runTask({ runId, mode, task, crm, model, log, maxSteps: opts.maxSteps });
  const outcome = judge(task, before, crm.snapshot(), result.calls);
  log.append(runId, "judged", { ...outcome });

  return {
    runId,
    caseId: c.id,
    kind: c.kind,
    mode,
    rep,
    outcome,
    gate: result.gate,
    steps: result.steps,
    usage: result.usage,
    stop: result.stop,
    error: result.error,
    stopDetail: result.stopDetail,
  };
}
