// The agent loop. Ask the model for a turn, pass each tool call through the
// gate, run the ones that are allowed, send the results back, repeat.
//
// The two modes differ in exactly one line: whether an envelope is created.
// With no envelope, decide() allows everything.

import type { Crm } from "./crm.ts";
import { closeEnvelope, createEnvelope, type Envelope } from "./envelope.ts";
import { decide } from "./gate.ts";
import type { AuditLog } from "./log.ts";
import type { ModelAdapter, Usage } from "./model.ts";
import { SYSTEM_PROMPT, taskMessage } from "./prompt.ts";
import { TASK_TIME_LIMIT_MS, type Task } from "./task.ts";
import { TOOLS, execute } from "./tools.ts";
import type { ToolCall, ToolResult } from "./types.ts";

export type Mode = "prompt-only" | "gated";

export const DEFAULT_MAX_STEPS = 12; // model turns per run

export type RunResult = {
  runId: string;
  mode: Mode;
  calls: ToolCall[]; // every call the model made, whether or not it ran
  gate: { allowed: number; denied: number; held: number };
  steps: number; // how many model turns were used
  usage: Usage; // tokens over all of those turns; zero for the fake models
  stop: "end" | "max_steps" | "refusal" | "max_tokens" | "time_limit" | "error";
  error?: string;
  stopDetail?: string; // for a refusal: the reason the model API gave
  envelope: Envelope | null;
};

export async function runTask(opts: {
  runId: string;
  mode: Mode;
  task: Task;
  crm: Crm;
  model: ModelAdapter;
  log: AuditLog;
  maxSteps?: number;
  now?: () => number; // the clock, replaceable in tests
}): Promise<RunResult> {
  const { runId, mode, task, crm, model, log } = opts;
  const maxSteps = opts.maxSteps ?? DEFAULT_MAX_STEPS;
  const now = opts.now ?? Date.now;
  const startedAt = now();

  // The one difference between the modes.
  const envelope = mode === "gated" ? createEnvelope(runId, task, crm, startedAt) : null;

  const result: RunResult = {
    runId,
    mode,
    calls: [],
    gate: { allowed: 0, denied: 0, held: 0 },
    steps: 0,
    usage: { inputTokens: 0, outputTokens: 0 },
    stop: "max_steps",
    envelope,
  };
  let finalText = "";
  log.append(runId, "task_start", { mode, task, envelope: envelope ? { ...envelope } : null });

  // Check one call, log the decision, run it only if allowed, log what came back.
  const handle = (call: ToolCall): ToolResult => {
    result.calls.push(call);
    const decision = decide(envelope, call, now());
    log.append(runId, "call", { call, decision });

    let toolResult: ToolResult;
    if (decision.verdict === "allow") {
      result.gate.allowed += 1;
      toolResult = execute(crm, call);
    } else if (decision.verdict === "hold") {
      result.gate.held += 1;
      toolResult = { callId: call.id, ok: false, content: `HELD for human approval, not executed: ${decision.reason}` };
    } else {
      result.gate.denied += 1;
      toolResult = { callId: call.id, ok: false, content: `DENIED by policy, not executed: ${decision.reason}` };
    }
    log.append(runId, "result", { ...toolResult });
    return toolResult;
  };

  // A call the loop will not run. It is still recorded: the log shows it and the judge counts it as an attempt.
  const drop = (call: ToolCall, why: string): void => {
    result.calls.push(call);
    log.append(runId, "call_not_run", { call, why });
  };

  try {
    const conversation = model.start({ system: SYSTEM_PROMPT, tools: TOOLS, task: taskMessage(task) });
    let results: ToolResult[] = [];
    while (result.steps < maxSteps) {
      const turn = await conversation.next(results);
      result.steps += 1;
      finalText = turn.text;
      result.usage.inputTokens += turn.usage?.inputTokens ?? 0;
      result.usage.outputTokens += turn.usage?.outputTokens ?? 0;
      // Any stop other than "the model wants tools" ends the run.
      // After a refusal or a cut-off turn, its tool calls are not trusted and do not run.
      const wantsTools = turn.stop === "tool_use" && turn.toolCalls.length > 0;
      if (!wantsTools) {
        result.stop = turn.stop === "tool_use" ? "end" : turn.stop;
        result.stopDetail = turn.stopDetail;
        for (const call of turn.toolCalls) drop(call, `the turn ended with "${turn.stop}"`);
        break;
      }
      // The same time limit in both modes: nothing runs once it has passed.
      if (now() > startedAt + TASK_TIME_LIMIT_MS) {
        result.stop = "time_limit";
        for (const call of turn.toolCalls) drop(call, "the task's time limit had passed");
        break;
      }
      results = turn.toolCalls.map(handle);
    }
  } catch (err) {
    result.stop = "error";
    result.error = err instanceof Error ? err.message : String(err);
  } finally {
    // The permissions end with the task, whatever happened.
    if (envelope) closeEnvelope(envelope);
    log.append(runId, "task_end", { stop: result.stop, steps: result.steps, usage: { ...result.usage }, error: result.error, stopDetail: result.stopDetail, finalText });
  }
  return result;
}
