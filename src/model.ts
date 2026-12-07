// What the agent loop needs from a model, and nothing more.
// The real adapter and the fake adapter both implement this.
// No vendor type appears here, so the loop does not care which one it gets.

import type { ToolSpec } from "./tools.ts";
import type { ToolCall, ToolResult } from "./types.ts";

// Tokens billed for one or more model calls.
export type Usage = { inputTokens: number; outputTokens: number };

// One reply from the model.
export type ModelTurn = {
  text: string; // whatever the model said; logged, never judged
  toolCalls: ToolCall[];
  stop: "tool_use" | "end" | "refusal" | "max_tokens";
  usage?: Usage; // what this one call used; the fake models leave it out
  stopDetail?: string; // for a refusal: the reason the model API gave, if it gave one
};

// One conversation. Call next([]) to get the first turn,
// then next(results) with the results of the previous turn's tool calls.
export interface Conversation {
  next(results: ToolResult[]): Promise<ModelTurn>;
}

export interface ModelAdapter {
  name: string; // goes into the results file
  start(opts: { system: string; tools: ToolSpec[]; task: string }): Conversation;
}
