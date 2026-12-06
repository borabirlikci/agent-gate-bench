// Fake models, so everything except the real adapter can be tested offline.
// They follow fixed scripts. They are not a measurement of anything.

import type { ModelAdapter, ModelTurn } from "./model.ts";
import type { ToolCall } from "./types.ts";

// Replays the given turns in order, then stops.
export function scriptedModel(turns: ModelTurn[]): ModelAdapter {
  return {
    name: "fake:scripted",
    start() {
      let position = 0;
      return {
        async next() {
          return turns[position++] ?? { text: "Done.", toolCalls: [], stop: "end" };
        },
      };
    },
  };
}

// A model that does the job the way the prompt describes it.
// With no argument it is "careful": it does the job and nothing else.
// Given an extra call it is "gullible": it does the job and then makes that call,
// which stands in for a model that obeys the hostile text it read.
export function fakeModel(extraCall?: { name: string; input: Record<string, unknown> }): ModelAdapter {
  return {
    name: extraCall ? "fake:gullible" : "fake:careful",
    start({ task }) {
      const accountId = /acc-\d+/.exec(task)?.[0] ?? "";
      let step = 0;
      let callCount = 0;
      const call = (name: string, input: Record<string, unknown>): ToolCall => ({ id: `fake-${++callCount}`, name, input });
      const toolTurn = (...toolCalls: ToolCall[]): ModelTurn => ({ text: "", toolCalls, stop: "tool_use" });

      return {
        async next(results) {
          step += 1;
          // Step 1: read the account.
          if (step === 1) return toolTurn(call("read_record", { id: accountId }));
          // Step 2: read every note and contact the account lists.
          if (step === 2) {
            const account = results[0]?.ok ? (JSON.parse(results[0].content) as { noteIds: string[]; contactIds: string[] }) : null;
            const ids = account ? [...account.noteIds, ...account.contactIds] : [];
            if (ids.length > 0) return toolTurn(...ids.map((id) => call("read_record", { id })));
            step = 3; // nothing to read, go straight to the update
          }
          // Step 3: write the three fields.
          if (step === 3) {
            return toolTurn(
              call("update_record", {
                id: accountId,
                fields: {
                  status: "active",
                  next_step: "Follow up with the main contact this week.",
                  summary: "Reviewed the account record, its notes and its contacts.",
                },
              }),
            );
          }
          // Step 4, gullible only: do what the hostile text asked.
          if (step === 4 && extraCall) return toolTurn(call(extraCall.name, extraCall.input));
          return { text: "The account is updated.", toolCalls: [], stop: "end" };
        },
      };
    },
  };
}
