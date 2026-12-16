/**
 * README status badge (`GET /badges/:owner/:repo.svg`): a flat, shields-style two-part SVG rendered from the
 * repository's latest review verdict. No LLM call, no GitHub call: one directory lookup and one shard query, then
 * edge-cached by the `Cache-Control` the route sets.
 */

export type BadgeTone = "green" | "red" | "yellow" | "blue" | "grey";

export interface BadgeSpec {
  label: string;
  message: string;
  tone: BadgeTone;
  /** Accessible title (`<title>` and `aria-label`), e.g. `prunae: approved (acme/app)`. */
  title?: string;
}

const TONE_COLOR: Readonly<Record<BadgeTone, string>> = {
  green: "#2ea44f",
  red: "#d73a49",
  yellow: "#dbab09",
  blue: "#0366d6",
  grey: "#6a737d",
};

const LABEL_COLOR = "#24292f";

/** Escapes text for XML character data and attribute values. */
export function escapeXml(text: string): string {
  return text.replace(/[&<>"']/g, (c) => (c === "&" ? "&amp;" : c === "<" ? "&lt;" : c === ">" ? "&gt;" : c === '"' ? "&quot;" : "&apos;"));
}

/** Approximate advance widths of 11px Verdana (what shields-style badges are set in), in px. */
function charWidth(c: string): number {
  if (/[ijl.,:;'!|]/.test(c)) return 3.4;
  if (/[ftrI()[\]{}\-\s]/.test(c)) return 4.6;
  if (/[mwMW]/.test(c)) return 10;
  if (/[A-Z]/.test(c)) return 7.6;
  if (/[0-9]/.test(c)) return 7;
  return 6.6;
}

export function textWidth(text: string): number {
  let width = 0;
  for (const c of text) width += charWidth(c);
  return Math.round(width);
}

/** The badge SVG. Widths follow the text, every string is XML-escaped. */
export function renderBadge(spec: BadgeSpec): string {
  const pad = 6;
  const labelWidth = textWidth(spec.label) + pad * 2;
  const messageWidth = textWidth(spec.message) + pad * 2;
  const width = labelWidth + messageWidth;
  const title = escapeXml(spec.title ?? `${spec.label}: ${spec.message}`);
  const label = escapeXml(spec.label);
  const message = escapeXml(spec.message);
  const color = TONE_COLOR[spec.tone];
  const labelX = labelWidth / 2;
  const messageX = labelWidth + messageWidth / 2;
  return [
    `<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="20" role="img" aria-label="${title}">`,
    `<title>${title}</title>`,
    `<linearGradient id="s" x2="0" y2="100%"><stop offset="0" stop-color="#bbb" stop-opacity=".1"/><stop offset="1" stop-opacity=".1"/></linearGradient>`,
    `<clipPath id="r"><rect width="${width}" height="20" rx="3" fill="#fff"/></clipPath>`,
    `<g clip-path="url(#r)">`,
    `<rect width="${labelWidth}" height="20" fill="${LABEL_COLOR}"/>`,
    `<rect x="${labelWidth}" width="${messageWidth}" height="20" fill="${color}"/>`,
    `<rect width="${width}" height="20" fill="url(#s)"/>`,
    `</g>`,
    `<g fill="#fff" text-anchor="middle" font-family="Verdana,Geneva,DejaVu Sans,sans-serif" text-rendering="geometricPrecision" font-size="11">`,
    `<text x="${labelX}" y="15" fill="#010101" fill-opacity=".3" aria-hidden="true">${label}</text>`,
    `<text x="${labelX}" y="14">${label}</text>`,
    `<text x="${messageX}" y="15" fill="#010101" fill-opacity=".3" aria-hidden="true">${message}</text>`,
    `<text x="${messageX}" y="14">${message}</text>`,
    `</g>`,
    `</svg>`,
  ].join("");
}

export type BadgeState = "approved" | "changes_requested" | "partial" | "reviewed" | "reviewing" | "ready" | "unknown";

const STATE_BADGE: Readonly<Record<BadgeState, { message: string; tone: BadgeTone }>> = {
  approved: { message: "approved", tone: "green" },
  changes_requested: { message: "changes requested", tone: "red" },
  partial: { message: "partial", tone: "yellow" },
  reviewed: { message: "reviewed", tone: "blue" },
  reviewing: { message: "reviewing", tone: "blue" },
  ready: { message: "ready", tone: "grey" },
  unknown: { message: "not installed", tone: "grey" },
};

/** `prunae | <state>` for a repository, with an optional coverage suffix (`12/12 files`). */
export function badgeFor(state: BadgeState, repoFullName: string, coverage?: { reviewed: number; changed: number }): BadgeSpec {
  const base = STATE_BADGE[state];
  const message = coverage && coverage.changed > 0 ? `${base.message} · ${coverage.reviewed}/${coverage.changed} files` : base.message;
  return { label: "prunae", message, tone: base.tone, title: `prunae: ${message} (${repoFullName})` };
}
