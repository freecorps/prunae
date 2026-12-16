/**
 * A small, safe YAML subset reader for `.prunae.yaml` (no anchors, tags, multi-documents or custom types).
 *
 * Supported: block mappings and sequences by indentation (sequences may sit at their key's indentation), `- key: v`
 * sequence items, plain / single- / double-quoted scalars, numbers, booleans, `null` / `~`, flow sequences and flow
 * mappings of scalars (`[a, "b"]`, `{ a: 1 }`), literal (`|`) and folded (`>`) block scalars, and `#` comments.
 * Anything it cannot read is a {@link YamlError} with the 1-based line, never a partially-understood config.
 */

export type YamlValue = string | number | boolean | null | YamlValue[] | { [key: string]: YamlValue };

export class YamlError extends Error {
  override name = "YamlError";
  readonly line: number;
  constructor(message: string, line: number) {
    super(`${message} (line ${line})`);
    this.line = line;
  }
}

interface Line {
  /** 1-based line number. */
  no: number;
  indent: number;
  /** Content without indentation and trailing comment. */
  text: string;
  raw: string;
}

/** Removes a trailing ` # comment` that is outside quotes. */
function stripComment(text: string): string {
  let quote: string | null = null;
  for (let i = 0; i < text.length; i += 1) {
    const c = text[i];
    if (quote) {
      if (c === "\\" && quote === '"') i += 1;
      else if (c === quote) quote = null;
      continue;
    }
    if (c === '"' || c === "'") quote = c;
    else if (c === "#" && (i === 0 || /\s/.test(text[i - 1] ?? ""))) return text.slice(0, i).trimEnd();
  }
  return text.trimEnd();
}

function splitFlow(inner: string, no: number): string[] {
  const items: string[] = [];
  let depth = 0;
  let quote: string | null = null;
  let current = "";
  for (let i = 0; i < inner.length; i += 1) {
    const c = inner[i] as string;
    if (quote) {
      current += c;
      if (c === "\\" && quote === '"') {
        current += inner[i + 1] ?? "";
        i += 1;
      } else if (c === quote) quote = null;
      continue;
    }
    if (c === '"' || c === "'") quote = c;
    else if (c === "[" || c === "{") depth += 1;
    else if (c === "]" || c === "}") depth -= 1;
    if (c === "," && depth === 0) {
      items.push(current.trim());
      current = "";
      continue;
    }
    current += c;
  }
  if (quote || depth !== 0) throw new YamlError("unterminated flow collection", no);
  if (current.trim() !== "") items.push(current.trim());
  return items;
}

function parseDoubleQuoted(body: string): string {
  return body.replace(/\\(["\\/bfnrt]|u[0-9a-fA-F]{4})/g, (_m, e: string) => {
    switch (e[0]) {
      case "b":
        return "\b";
      case "f":
        return "\f";
      case "n":
        return "\n";
      case "r":
        return "\r";
      case "t":
        return "\t";
      case "u":
        return String.fromCharCode(Number.parseInt(e.slice(1), 16));
      default:
        return e;
    }
  });
}

function parseScalar(text: string, no: number): YamlValue {
  const t = text.trim();
  if (t === "" || t === "~" || t === "null" || t === "Null" || t === "NULL") return null;
  if (t.startsWith('"')) {
    if (!t.endsWith('"') || t.length < 2) throw new YamlError("unterminated double-quoted string", no);
    return parseDoubleQuoted(t.slice(1, -1));
  }
  if (t.startsWith("'")) {
    if (!t.endsWith("'") || t.length < 2) throw new YamlError("unterminated single-quoted string", no);
    return t.slice(1, -1).replace(/''/g, "'");
  }
  if (t.startsWith("[")) {
    if (!t.endsWith("]")) throw new YamlError("unterminated flow sequence", no);
    return splitFlow(t.slice(1, -1), no).map((item) => parseScalar(item, no));
  }
  if (t.startsWith("{")) {
    if (!t.endsWith("}")) throw new YamlError("unterminated flow mapping", no);
    const out: Record<string, YamlValue> = {};
    for (const item of splitFlow(t.slice(1, -1), no)) {
      const kv = /^("[^"]*"|'[^']*'|[^:]+?)\s*:\s*(.*)$/.exec(item);
      if (!kv) throw new YamlError(`invalid flow mapping entry "${item}"`, no);
      out[keyOf(kv[1] ?? "", no)] = parseScalar(kv[2] ?? "", no);
    }
    return out;
  }
  if (/^(?:true|True|TRUE|yes|Yes|on|On)$/.test(t)) return true;
  if (/^(?:false|False|FALSE|no|No|off|Off)$/.test(t)) return false;
  if (/^[-+]?(?:\d+|\d*\.\d+)(?:[eE][-+]?\d+)?$/.test(t)) return Number(t);
  if (/^[&*!|>%@`]/.test(t)) throw new YamlError(`unsupported YAML syntax "${t.slice(0, 20)}"`, no);
  return t;
}

function keyOf(raw: string, no: number): string {
  const key = parseScalar(raw, no);
  if (typeof key !== "string" && typeof key !== "number" && typeof key !== "boolean") throw new YamlError("invalid mapping key", no);
  return String(key);
}

const KEY_VALUE = /^("[^"]*"|'[^']*'|[^\s"'#\-?:,[\]{}][^:#]*?|-[^\s:][^:#]*?)\s*:(?:\s+(.*)|$)/;

class Parser {
  readonly #raw: string[];
  readonly #lines: Line[];
  #pos = 0;

  constructor(source: string) {
    this.#raw = source.replace(/\r\n?/g, "\n").replace(/^﻿/, "").split("\n");
    this.#lines = [];
    this.#raw.forEach((raw, k) => {
      if (raw.includes("\t") && /^\s*\t/.test(raw)) throw new YamlError("tabs are not allowed for indentation", k + 1);
      const text = stripComment(raw.trimStart());
      if (text === "" || text === "---" || text === "...") return;
      this.#lines.push({ no: k + 1, indent: raw.length - raw.trimStart().length, text, raw });
    });
  }

  parse(): YamlValue {
    if (this.#lines.length === 0) return null;
    const first = this.#lines[0] as Line;
    const value = this.#block(first.indent);
    const extra = this.#lines[this.#pos];
    if (extra) throw new YamlError("unexpected content (check the indentation)", extra.no);
    return value;
  }

  #peek(): Line | undefined {
    return this.#lines[this.#pos];
  }

  #block(indent: number): YamlValue {
    const line = this.#peek();
    if (!line || line.indent < indent) return null;
    return line.text === "-" || line.text.startsWith("- ") ? this.#sequence(line.indent) : this.#mapping(line.indent);
  }

  #sequence(indent: number): YamlValue[] {
    const out: YamlValue[] = [];
    for (let line = this.#peek(); line && line.indent === indent && (line.text === "-" || line.text.startsWith("- ")); line = this.#peek()) {
      const content = line.text === "-" ? "" : line.text.slice(2).trimStart();
      if (content === "") {
        this.#pos += 1;
        const next = this.#peek();
        out.push(next && next.indent > indent ? this.#block(next.indent) : null);
        continue;
      }
      const offset = indent + (line.text.length - content.length);
      if (KEY_VALUE.test(content) || content === "-" || content.startsWith("- ")) {
        // `- key: value` opens a mapping (or a nested sequence) whose first line sits at the content's column.
        this.#lines[this.#pos] = { ...line, indent: offset, text: content };
        out.push(this.#block(offset));
        continue;
      }
      this.#pos += 1;
      out.push(this.#scalarOrBlock(content, line, indent));
    }
    return out;
  }

  #mapping(indent: number): Record<string, YamlValue> {
    const out: Record<string, YamlValue> = {};
    for (let line = this.#peek(); line && line.indent === indent; line = this.#peek()) {
      if (line.text === "-" || line.text.startsWith("- ")) throw new YamlError("a sequence item where a mapping key was expected", line.no);
      const kv = KEY_VALUE.exec(line.text);
      if (!kv) throw new YamlError(`expected "key: value", got "${line.text.slice(0, 40)}"`, line.no);
      const key = keyOf(kv[1] ?? "", line.no);
      if (Object.hasOwn(out, key)) throw new YamlError(`duplicate key "${key}"`, line.no);
      const rest = (kv[2] ?? "").trim();
      this.#pos += 1;
      if (rest === "") {
        const next = this.#peek();
        if (next && next.indent > indent) out[key] = this.#block(next.indent);
        else if (next && next.indent === indent && (next.text === "-" || next.text.startsWith("- "))) out[key] = this.#sequence(indent);
        else out[key] = null;
        continue;
      }
      out[key] = this.#scalarOrBlock(rest, line, indent);
    }
    return out;
  }

  /** A scalar, or a `|` / `>` block scalar made of the following more-indented raw lines. */
  #scalarOrBlock(text: string, line: Line, parentIndent: number): YamlValue {
    const header = /^([|>])([-+]?)\s*$/.exec(text);
    if (!header) return parseScalar(text, line.no);
    const folded = header[1] === ">";
    const chomp = header[2];
    const body: string[] = [];
    let k = line.no; // index of the next raw line (0-based)
    for (; k < this.#raw.length; k += 1) {
      const raw = this.#raw[k] as string;
      if (raw.trim() !== "" && raw.length - raw.trimStart().length <= parentIndent) break;
      body.push(raw);
    }
    while (this.#peek() && (this.#peek() as Line).no <= k) this.#pos += 1;
    while (body.length > 0 && (body[body.length - 1] as string).trim() === "" && chomp !== "+") body.pop();
    const pad = Math.min(...body.filter((l) => l.trim() !== "").map((l) => l.length - l.trimStart().length));
    const lines = body.map((l) => (l.trim() === "" ? "" : l.slice(Number.isFinite(pad) ? pad : 0)));
    let value = folded ? lines.reduce((acc, l, i) => (i === 0 ? l : l === "" ? `${acc}\n` : acc.endsWith("\n") || acc === "" ? acc + l : `${acc} ${l}`), "") : lines.join("\n");
    if (chomp !== "-" && value !== "") value += "\n";
    return value;
  }
}

/** Parses a YAML document of the supported subset. Throws {@link YamlError} on anything else. */
export function parseYaml(source: string): YamlValue {
  return new Parser(source).parse();
}

/** `value` when it is a mapping, else `null`. */
export function yamlObject(value: YamlValue | undefined): { [key: string]: YamlValue } | null {
  return typeof value === "object" && value !== null && !Array.isArray(value) ? value : null;
}
