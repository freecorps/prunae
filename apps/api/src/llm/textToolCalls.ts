/**
 * Recovers tool calls that a provider streamed as DSML text instead of structured `tool_calls`.
 *
 * Some DeepSeek-compatible gateways pass the model's native tool-call markup through as content:
 *
 *   <｜DSML｜function_calls>
 *   <｜DSML｜invoke name="read_file">
 *   <｜DSML｜parameter name="path" string="true">src/a.ts</｜DSML｜parameter>
 *   <｜DSML｜parameter name="startLine" string="false">10</｜DSML｜parameter>
 *   </｜DSML｜invoke>
 *   </｜DSML｜function_calls>
 *
 * Tokenizer variants (`｜｜DSML｜｜ calls`, ASCII bars, spaces) are accepted. `string="true"` values are raw strings;
 * any other value is read as JSON when it parses and kept as a string otherwise.
 */
import type { LlmToolCall } from "./types.ts";

const TAG = String.raw`[｜|]+\s*DSML\s*[｜|]+\s*`;
const MARKUP = new RegExp(`<\\/?${TAG}`, "i");
const INVOKE = new RegExp(`<${TAG}invoke\\s+name\\s*=\\s*"([^"]+)"\\s*>([\\s\\S]*?)<\\/${TAG}invoke\\s*>`, "gi");
const PARAMETER = new RegExp(
  `<${TAG}parameter\\s+name\\s*=\\s*"([^"]+)"(?:\\s+string\\s*=\\s*"(true|false)")?\\s*>([\\s\\S]*?)<\\/${TAG}parameter\\s*>`,
  "gi",
);
const BLOCK = new RegExp(`<${TAG}(?:function_|tool_)?calls\\s*>[\\s\\S]*?<\\/${TAG}(?:function_|tool_)?calls\\s*>`, "gi");

/** `true` when `text` contains DSML tool-call markup. */
export function hasDsmlMarkup(text: string): boolean {
  return MARKUP.test(text);
}

function parameterValue(raw: string, isString: string | undefined): unknown {
  if (isString === "true") return raw;
  const trimmed = raw.trim();
  try {
    return JSON.parse(trimmed);
  } catch {
    return raw;
  }
}

export interface RecoveredToolCalls {
  toolCalls: LlmToolCall[];
  /** `text` without the recovered markup. */
  text: string;
}

/**
 * The tool calls written as DSML markup in `text`, and the text that remains around them. `null` when the text holds
 * no complete `invoke` block, so malformed markup is left for the caller to reject.
 */
export function recoverDsmlToolCalls(text: string): RecoveredToolCalls | null {
  if (!hasDsmlMarkup(text)) return null;
  const toolCalls: LlmToolCall[] = [];
  for (const invoke of text.matchAll(INVOKE)) {
    const [, name = "", body = ""] = invoke;
    const args: Record<string, unknown> = {};
    for (const parameter of body.matchAll(PARAMETER)) {
      const [, key = "", isString, value = ""] = parameter;
      if (key) args[key] = parameterValue(value, isString);
    }
    toolCalls.push({ id: `dsml_${toolCalls.length}`, name: name.trim(), arguments: JSON.stringify(args) });
  }
  if (!toolCalls.length) return null;
  const rest = text.replace(BLOCK, "").replace(INVOKE, "").trim();
  return { toolCalls, text: rest };
}
