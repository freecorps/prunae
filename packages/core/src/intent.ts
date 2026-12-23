/**
 * Drop HTML comments from one line, given whether a comment is still open from an earlier one. `<!--` in a code span or
 * after a backslash is text. Code spans are matched within the line only.
 */
function stripComments(raw: string, open: boolean) {
  if (!open && !raw.includes("<!--")) return { text: raw, open };
  // Where each backtick run length last occurs, so a run that never closes costs no scan.
  const lastRun = new Map<number, number>();
  for (const run of raw.matchAll(/`+/g)) lastRun.set(run[0].length, run.index);
  const token = /\\.|`+|<!--/g;
  let text = "";
  let at = 0;
  while (at < raw.length) {
    if (open) {
      const end = raw.indexOf("-->", at);
      if (end < 0) break;
      open = false;
      at = end + 3;
      continue;
    }
    token.lastIndex = at;
    const match = token.exec(raw);
    if (!match) { text += raw.slice(at); break; }
    let next = token.lastIndex;
    if (match[0] === "<!--") {
      text += raw.slice(at, match.index);
      open = true;
    } else {
      const size = match[0].length;
      if (match[0].startsWith("`") && (lastRun.get(size) ?? -1) > match.index) {
        const runs = /`+/g;
        runs.lastIndex = next;
        let run = runs.exec(raw);
        while (run && run[0].length !== size) run = runs.exec(raw);
        if (run) next = runs.lastIndex;
      }
      text += raw.slice(at, next);
    }
    at = next;
  }
  return { text, open };
}

/** Preserve source lines, excluding fenced examples and HTML comments. */
export function acceptanceCriteria(body: string) {
  const items: { line: number; text: string }[] = [];
  let section = false;
  // Heading level of the open section; 7 for a plain text title, which any heading ends.
  let level = 7;
  let fence = "";
  let comment = false;
  for (const [index, raw] of body.split("\n").entries()) {
    const source = raw.trim();
    if (fence) {
      // Only a run of the same character, at least as long as the opener, closes a fence.
      if (source.startsWith(fence) && !source.replaceAll(fence.charAt(0), "")) fence = "";
      continue;
    }
    // A backtick after the opening run makes it inline code, not a fence.
    const marker = comment ? null : /^(?:`{3,}(?=[^`]*$)|~{3,})/.exec(source);
    if (marker) { fence = marker[0]; continue; }
    const visible = stripComments(raw, comment);
    comment = visible.open;
    const line = visible.text.trim();
    const title = /^(#*)\s*(?:acceptance criteria|requirements|critérios de aceita(?:ção|cao)|critérios de aceite|requisitos):?$/i.exec(line);
    if (title) {
      const depth = title[1]?.length || 7;
      level = section ? Math.min(level, depth) : depth;
      section = true;
      continue;
    }
    const heading = /^#{1,6}(?=\s|$)/.exec(line);
    if (heading && heading[0].length <= level) section = false;
    if (!line || /^[>#]/.test(line)) continue;
    // Thematic breaks and setext underlines.
    if (/^(?:([-*_])(?:[ \t]*\1){2,}|=+|-+)$/.test(line)) continue;
    const task = /^[-*+]\s+\[[ xX]\]\s+(.+)$/.exec(line);
    const text = task?.[1] ?? (section ? line.replace(/^(?:[-*+]|\d+[.)])\s+/, "") : "");
    if (text && text.length <= 400) items.push({ line: index + 1, text });
    if (items.length === 10) break;
  }
  return items;
}
