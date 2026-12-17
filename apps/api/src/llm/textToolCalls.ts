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
const WRAPPER = new RegExp(`<\\/?${TAG}(?:function_|tool_)?calls\\s*>`, "gi");

/** `true` when `text` contains DSML tool-call markup. */
export function hasDsmlMarkup(text: string): boolean {
  return MARKUP.test(text);
}

/** A trailing `<…` that could still grow into a DSML tag once more text arrives. */
const PARTIAL_OPENER = /<\/?(?:[｜|]+\s*(?:D(?:S(?:M(?:L\s*[｜|]*)?)?)?)?)?$/i;

/**
 * How much of streamed `text` can be shown live: everything before the first DSML tag, minus a trailing fragment
 * that may be the start of one. Text after markup is never safe, since `recoverDsmlToolCalls` decides its fate.
 */
export function streamableLength(text: string): { length: number; markup: boolean } {
  const markup = FIRST_MARKUP.exec(text);
  if (markup) return { length: markup.index, markup: true };
  const partial = PARTIAL_OPENER.exec(text);
  return { length: partial ? partial.index : text.length, markup: false };
}

function parameterValue(raw: string, isString: string | undefined): unknown {
  if (isString === "true") return raw;
  const trimmed = raw.trim();
  // Untyped values stay text unless they are clearly structured or numeric, so prose like "true" is never coerced.
  if (isString === undefined && !/^(?:[[{]|-?\d+(?:\.\d+)?$)/.test(trimmed)) return raw;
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
  return { toolCalls, text: stripDsmlCalls(text).trim() };
}

/** `text` without its complete DSML calls; a wrapper whose closing tag never arrived must not leave markup behind. */
export function stripDsmlCalls(text: string): string {
  return text.replace(BLOCK, "").replace(INVOKE, "").replace(WRAPPER, "");
}

// ---------------------------------------------------------------------------------------------------------------
// DeepSeek's native tool-call tokens
// ---------------------------------------------------------------------------------------------------------------

/**
 * DeepSeek chat templates write tool calls with special tokens. A gateway that detokenizes them passes them through as
 * text, in two layouts:
 *
 *   <｜tool▁calls▁begin｜><｜tool▁call▁begin｜>function<｜tool▁sep｜>read_file
 *   ```json
 *   {"path":"a.ts"}
 *   ```<｜tool▁call▁end｜><｜tool▁calls▁end｜>
 *
 *   <｜tool▁call▁begin｜>read_file<｜tool▁sep｜>{"path":"a.ts"}<｜tool▁call▁end｜>
 */
const NATIVE_TOKEN = (name: string) => String.raw`<[｜|]\s*tool[▁_ ]${name}[｜|]>`;
const NATIVE_MARKUP = new RegExp(NATIVE_TOKEN(String.raw`(?:calls?[▁_ ](?:begin|end)|call[▁_ ](?:begin|end)|sep|outputs?[▁_ ](?:begin|end))`), "i");
const NATIVE_CALL = new RegExp(String.raw`${NATIVE_TOKEN(String.raw`call[▁_ ]begin`)}([\s\S]*?)${NATIVE_TOKEN(String.raw`call[▁_ ]end`)}`, "gi");
const NATIVE_SEP = new RegExp(NATIVE_TOKEN("sep"), "i");
const NATIVE_BLOCK = new RegExp(
  String.raw`${NATIVE_TOKEN(String.raw`calls[▁_ ]begin`)}[\s\S]*?${NATIVE_TOKEN(String.raw`calls[▁_ ]end`)}`,
  "gi",
);
const NATIVE_ANY = new RegExp(NATIVE_MARKUP.source, "gi");

/** The tool calls written with DeepSeek's native tokens, or `null` when the text holds no complete one. */
export function recoverNativeToolCalls(text: string): RecoveredToolCalls | null {
  if (!NATIVE_MARKUP.test(text)) return null;
  const toolCalls: LlmToolCall[] = [];
  for (const match of text.matchAll(NATIVE_CALL)) {
    const pieces = (match[1] ?? "").split(NATIVE_SEP).map((p) => p.trim());
    if (pieces[0] === "function" || pieces[0] === "") pieces.shift();
    const [head = "", ...rest] = pieces;
    // `name` may share a piece with its arguments when the layout has no second separator.
    const named = /^([\w.-]+)\s*([\s\S]*)$/.exec(head);
    const name = named?.[1] ?? "";
    let args = [named?.[2] ?? "", ...rest].join("").trim();
    args = args.replace(/^```[a-zA-Z]*\s*/, "").replace(/\s*```$/, "").trim();
    if (!name) continue;
    toolCalls.push({ id: `dsml_${toolCalls.length}`, name, arguments: args === "" ? "{}" : args });
  }
  if (!toolCalls.length) return null;
  return { toolCalls, text: text.replace(NATIVE_BLOCK, "").replace(NATIVE_CALL, "").replace(NATIVE_ANY, "").trim() };
}

/** Tool calls written as text in any known provider layout (DSML first, then DeepSeek's native tokens). */
export function recoverTextToolCalls(text: string): RecoveredToolCalls | null {
  return recoverDsmlToolCalls(text) ?? recoverNativeToolCalls(text);
}

/** `true` when `text` contains raw tool-call markup in any known layout (complete or not). */
export function hasToolMarkup(text: string): boolean {
  return MARKUP.test(text) || NATIVE_MARKUP.test(text);
}

const FIRST_MARKUP = new RegExp(`${MARKUP.source}|${NATIVE_MARKUP.source}`, "i");
/** Fenced code blocks and inline code spans: quoted markup there is content (e.g. a finding about a parser), not a call. */
const CODE = /```[\s\S]*?(?:```|$)|`[^`\n]+`/g;

function stripOutsideCode(text: string, strip: (prose: string) => string): string {
  let out = "";
  let last = 0;
  for (const match of text.matchAll(CODE)) {
    out += strip(text.slice(last, match.index)) + match[0];
    last = match.index + match[0].length;
  }
  return out + strip(text.slice(last));
}

/** `text` without its complete tool calls in any known layout (no trimming, unclosed markup left in place). */
export function removeTextToolCalls(text: string): string {
  return stripDsmlCalls(text).replace(NATIVE_BLOCK, "").replace(NATIVE_CALL, "");
}

function stripProse(prose: string): string {
  if (!hasToolMarkup(prose)) return prose;
  let out = removeTextToolCalls(prose);
  // Whatever markup is left never closed: everything from its first tag on is unreadable.
  const open = FIRST_MARKUP.exec(out);
  if (open) out = out.slice(0, open.index);
  return out;
}

/**
 * `text` without raw tool-call markup: complete calls are removed, and an unclosed call drops everything after its
 * first tag. Markup quoted inside code (fenced blocks or inline spans) is kept. Collapses the blank lines left behind.
 */
export function stripToolMarkup(text: string): string {
  if (!hasToolMarkup(text)) return text;
  return stripOutsideCode(text, stripProse).replace(/\n{3,}/g, "\n\n").trim();
}
