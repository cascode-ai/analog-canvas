import { AsyncLocalStorage } from "node:async_hooks";
import type { AgentToolCall, AgentToolText } from "@icm/agent-client";
import type { McpToolCallResult } from "./protocol.js";

/**
 * What the site counts of MCP tool calls
 * ([agent-edit-statistics](../../../docs/specs/agent-edit-statistics.md)):
 * every relay request a tool call makes names it, and once the call is
 * answered its tool text, estimated in `o200k_base` tokens, adds to each
 * relay session it reached. The tool's name and text never leave.
 */
const calls = new AsyncLocalStorage<AgentToolCall>();

/** The tool call under way in this async context, if any. */
export function currentToolCall(): AgentToolCall | undefined {
  return calls.getStore();
}

let tokenizer: Promise<(text: string) => number> | undefined;

/** Tokens of `text` in `o200k_base`; loaded on the first call that needs it. */
function countTokens(text: string): Promise<number> {
  tokenizer ??= import("gpt-tokenizer/encoding/o200k_base").then(
    (encoding) => encoding.countTokens,
  );
  return tokenizer.then((count) => (text ? count(text) : 0));
}

/**
 * Estimated tokens of a call's tool text: the arguments the model sent, and
 * the text the result hands the model back (none if the call failed). Images
 * are not estimated.
 */
export async function toolTextTokens(
  args: unknown,
  result: McpToolCallResult | undefined,
): Promise<AgentToolText> {
  const output = (result?.content ?? [])
    .flatMap((item) =>
      item.type === "text" && typeof item.text === "string" ? [item.text] : [],
    )
    .join("\n");
  return {
    input: await countTokens(JSON.stringify(args ?? {})),
    output: await countTokens(output),
  };
}

/**
 * Run one MCP tool call under its own id, then count its tool text; a call
 * that fails still adds its arguments.
 */
export async function countedToolCall(
  args: unknown,
  run: () => Promise<McpToolCallResult>,
): Promise<McpToolCallResult> {
  const call: AgentToolCall = { id: crypto.randomUUID(), reached: new Set() };
  let result: McpToolCallResult | undefined;
  try {
    result = await calls.run(call, run);
    return result;
  } finally {
    if (call.reached.size > 0) {
      const tokens = await toolTextTokens(args, result).catch(() => undefined);
      if (tokens)
        for (const text of call.reached) {
          text.input += tokens.input;
          text.output += tokens.output;
        }
    }
  }
}
