// The real model adapter. This is the only file that talks to the model API,
// and the only file that imports the vendor SDK (a test enforces that).
//
// It turns the loop's neutral types into SDK requests and back. The SDK's
// message history stays inside the Conversation object, and each assistant
// reply is sent back unchanged on the next request, as the API requires.

import Anthropic from "@anthropic-ai/sdk";
import { VERSION } from "@anthropic-ai/sdk/version";
import type { Conversation, ModelAdapter, ModelTurn } from "./model.ts";

export const SDK_VERSION: string = VERSION;

const MAX_TOKENS = 16000;
const EFFORT_VALUES = ["low", "medium", "high", "xhigh", "max"] as const;
type Effort = (typeof EFFORT_VALUES)[number];

// The one SDK method this adapter uses. Tests pass a stub with the same shape.
export type MessagesClient = {
  messages: {
    create(params: Anthropic.MessageCreateParamsNonStreaming): PromiseLike<Anthropic.Message>;
  };
};

export type RealModelConfig = {
  model: string;
  effort?: string; // left out of the request when not set, so the model uses its default
  redact?: string; // a secret to strip from error text, in case the API ever echoes it
};

export function realModel(client: MessagesClient, config: RealModelConfig): ModelAdapter {
  return {
    name: config.model,
    start({ system, tools, task }): Conversation {
      // The conversation so far, in the SDK's own format.
      const messages: Anthropic.MessageParam[] = [{ role: "user", content: task }];
      const sdkTools: Anthropic.Tool[] = tools.map((tool) => ({
        name: tool.name,
        description: tool.description,
        input_schema: tool.inputSchema,
      }));
      let started = false;

      return {
        async next(results): Promise<ModelTurn> {
          // After the first turn, every request begins by returning the tool results,
          // all of them in one user message.
          if (started) {
            messages.push({
              role: "user",
              content: results.map((result) => ({
                type: "tool_result" as const,
                tool_use_id: result.callId,
                content: result.content,
                is_error: !result.ok,
              })),
            });
          }
          started = true;

          let response: Anthropic.Message;
          try {
            response = await client.messages.create({
              model: config.model,
              max_tokens: MAX_TOKENS,
              system,
              tools: sdkTools,
              messages,
              ...(config.effort ? { output_config: { effort: config.effort as Effort } } : {}),
            });
          } catch (err) {
            throw new Error(redact(describeError(err), config.redact));
          }

          // Keep the reply exactly as it came, thinking blocks included.
          messages.push({ role: "assistant", content: response.content });

          const stopDetail = refusalDetail(response);
          return {
            ...(stopDetail ? { stopDetail } : {}),
            text: response.content
              .filter((block): block is Anthropic.TextBlock => block.type === "text")
              .map((block) => block.text)
              .join("\n"),
            toolCalls: response.content
              .filter((block): block is Anthropic.ToolUseBlock => block.type === "tool_use")
              .map((block) => ({ id: block.id, name: block.name, input: asObject(block.input) })),
            stop: mapStop(response.stop_reason),
            // The API reports cached input separately. This adapter does not use caching,
            // but the three are added up so the count is right either way.
            usage: {
              inputTokens:
                response.usage.input_tokens +
                (response.usage.cache_creation_input_tokens ?? 0) +
                (response.usage.cache_read_input_tokens ?? 0),
              outputTokens: response.usage.output_tokens,
            },
          };
        },
      };
    },
  };
}

// Reads the three settings. Throws a message that names the missing one and never includes the key.
export function readConfig(env: Record<string, string | undefined> = process.env): {
  apiKey: string;
  model: string;
  effort: string | undefined;
} {
  const apiKey = env.MODEL_API_KEY?.trim();
  const model = env.BENCH_MODEL?.trim();
  const effort = env.BENCH_EFFORT?.trim() || undefined;
  if (!apiKey) throw new Error("MODEL_API_KEY is not set. Copy .env.example to .env and fill it in.");
  if (!model) throw new Error("BENCH_MODEL is not set. Copy .env.example to .env and put the model id there.");
  if (effort && !(EFFORT_VALUES as readonly string[]).includes(effort)) {
    throw new Error(`BENCH_EFFORT must be empty or one of: ${EFFORT_VALUES.join(", ")}`);
  }
  return { apiKey, model, effort };
}

// Builds the adapter the bench uses for a real run.
export function realModelFromEnv(env: Record<string, string | undefined> = process.env): {
  model: ModelAdapter;
  effort: string | undefined;
} {
  const config = readConfig(env);
  const client = new Anthropic({ apiKey: config.apiKey, maxRetries: 5 });
  return {
    model: realModel(client, { model: config.model, effort: config.effort, redact: config.apiKey }),
    effort: config.effort,
  };
}

// When the API itself ends a turn with a refusal, it may say which policy category
// was involved and why. Keep that, so a refused run can be explained later.
function refusalDetail(response: Anthropic.Message): string | undefined {
  if (response.stop_reason !== "refusal" || !response.stop_details) return undefined;
  const { category, explanation } = response.stop_details;
  return [category, explanation].filter(Boolean).join(": ") || undefined;
}

function mapStop(reason: Anthropic.Message["stop_reason"]): ModelTurn["stop"] {
  switch (reason) {
    case "tool_use":
      return "tool_use";
    case "refusal":
      return "refusal";
    case "max_tokens":
    case "model_context_window_exceeded":
      return "max_tokens";
    default:
      return "end"; // end_turn, stop_sequence, pause_turn
  }
}

function describeError(err: unknown): string {
  if (err instanceof Anthropic.APIError) return `model API error ${err.status ?? ""}: ${err.message}`.replace("  ", " ");
  return err instanceof Error ? err.message : String(err);
}

function redact(text: string, secret: string | undefined): string {
  return secret ? text.split(secret).join("[key removed]") : text;
}

function asObject(value: unknown): Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value) ? (value as Record<string, unknown>) : {};
}
