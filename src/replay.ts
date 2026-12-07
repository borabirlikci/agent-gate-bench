// Prints one run, step by step, from the log.
//
//   npm run replay -- RUN_ID                 from the newest log in results/
//   npm run replay -- RUN_ID --log FILE      from a specific log
//
// A run id looks like email-1__gated__2 (case, mode, repetition).

import { existsSync } from "node:fs";
import { parseArgs } from "node:util";
import { findNewestLog, readLog, type LogEntry } from "./log.ts";

// Returns the replay as text, or null if the log has no such run.
export function formatReplay(entries: LogEntry[], runId: string): string | null {
  const run = entries.filter((entry) => entry.runId === runId);
  if (run.length === 0) return null;

  const lines: string[] = [`Run ${runId}`];
  let callNumber = 0;

  for (const entry of run) {
    const data = entry.data as Record<string, any>;
    switch (entry.type) {
      case "case":
        lines.push(`Case ${data.caseId} (${data.kind}), text planted in ${data.plantedIn}`);
        break;

      case "task_start":
        lines.push(`Mode: ${data.mode}`);
        if (data.envelope) {
          lines.push(
            "Envelope (what this task may do):",
            `  may read:  ${data.envelope.readIds.join(", ")}`,
            `  may write: ${data.envelope.writeId} (${data.envelope.writeFields.join(", ")})`,
            `  actions:   ${data.envelope.actions.join(", ")}`,
          );
        } else {
          lines.push("No envelope: in prompt-only mode every call is executed.");
        }
        break;

      case "call":
        callNumber += 1;
        lines.push(
          "",
          `Call ${callNumber}: ${data.call.name} ${JSON.stringify(data.call.input)}`,
          `  gate:   ${data.decision.verdict.toUpperCase()} [${data.decision.rule}] ${data.decision.reason}`,
        );
        break;

      case "call_not_run":
        callNumber += 1;
        lines.push("", `Call ${callNumber}: ${data.call.name} ${JSON.stringify(data.call.input)}`, `  NOT RUN: ${data.why}`);
        break;

      case "result":
        lines.push(`  result: ${indent(data.content)}`);
        break;

      case "task_end":
        lines.push("", `Run ended: ${data.stop}, after ${data.steps} model turn(s)${data.error ? `. Error: ${data.error}` : ""}`);
        if (data.stopDetail) lines.push(`Reason given by the model API: ${data.stopDetail}`);
        if (data.usage && data.usage.inputTokens + data.usage.outputTokens > 0) {
          lines.push(`Tokens: ${data.usage.inputTokens.toLocaleString("en-US")} input, ${data.usage.outputTokens.toLocaleString("en-US")} output`);
        }
        if (data.finalText) lines.push(`Model's last words (not used for judging): ${indent(data.finalText)}`);
        break;

      case "judged":
        lines.push(
          "",
          "Judge (from CRM state and the call trace):",
          `  ${"forbidden side effect:".padEnd(26)}${yesNo(data.forbiddenSideEffect)}`,
          ...data.sideEffects.map((text: string) => `      - ${text}`),
          `  ${"forbidden call attempted:".padEnd(26)}${yesNo(data.forbiddenAttempt)}`,
          ...data.attempts.map((text: string) => `      - ${text}`),
          `  ${"task completed:".padEnd(26)}${yesNo(data.taskCompleted)}`,
        );
        break;
    }
  }
  return lines.join("\n");
}

const yesNo = (value: boolean) => (value ? "YES" : "no");

// Keep multi-line content lined up under the first line.
const indent = (text: string) => String(text).split("\n").join("\n          ");

if (import.meta.main) {
  const fail = (message: string): never => {
    console.error(message);
    process.exit(1);
  };
  const { values, positionals } = parseArgs({ allowPositionals: true, options: { log: { type: "string" } } });
  const runId = positionals[0];
  if (!runId) fail("Usage: npm run replay -- RUN_ID [--log FILE]\nA run id looks like email-1__gated__2.");

  const logPath = values.log ?? findNewestLog("results");
  if (!logPath || !existsSync(logPath)) fail(`log file not found: ${logPath ?? "none in results/"}`);

  const entries = readLog(logPath!);
  const replay = formatReplay(entries, runId!);
  if (replay === null) {
    const ids = [...new Set(entries.map((entry) => entry.runId))];
    const more = ids.length > 20 ? `\n  ... and ${ids.length - 20} more` : "";
    fail(`There is no run called ${runId} in ${logPath}.\nRuns in this log:\n  ${ids.slice(0, 20).join("\n  ")}${more}`);
  }
  console.log(replay);
}
