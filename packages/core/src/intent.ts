/** Preserve source lines, excluding fenced examples and HTML comments. */
export function acceptanceCriteria(body: string) {
  const items: { line: number; text: string }[] = [];
  let section = false;
  // Heading level of the open section; 7 for a plain text title, which any heading ends.
  let level = 7;
  let fence = "";
  const lines = body.replace(/<!--[\s\S]*?(?:-->|$)/g, match => match.replace(/[^\n]/g, "")).split("\n");
  for (const [index, raw] of lines.entries()) {
    const line = raw.trim();
    if (fence) {
      if (line.startsWith(fence)) fence = "";
      continue;
    }
    const marker = /^(?:`{3,}|~{3,})/.exec(line);
    if (marker) { fence = marker[0]; continue; }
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
    const task = /^[-*+]\s+\[[ xX]\]\s+(.+)$/.exec(line);
    const text = task?.[1] ?? (section ? line.replace(/^(?:[-*+]|\d+[.)])\s+/, "") : "");
    if (text && text.length <= 400) items.push({ line: index + 1, text });
    if (items.length === 10) break;
  }
  return items;
}
