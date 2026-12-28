/** Validation of curated label files and built fixtures. Pure: the tests and the builder share it. */
import { parseUnifiedDiff, diffFilePath } from "@freecorps/prunae-core";
import { LABEL_CATEGORIES, REJECTION_REASONS, type EvalFixture, type EvalLabel, type LabelFile, type LabelInput } from "./types.ts";

const SHA = /^[0-9a-f]{40}$/;
const isObject = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);
const positiveInt = (v: unknown): v is number => typeof v === "number" && Number.isInteger(v) && v > 0;

/** Longest paraphrase we keep: a label is a one-line description, never a copied review comment. */
export const MAX_DESCRIPTION_CHARS = 160;

function labelErrors(label: unknown, where: string, planted = false): string[] {
  if (!isObject(label)) return [`${where}: not an object`];
  const errors: string[] = [];
  const l = label as Partial<LabelInput>;
  if (l.kind !== "mustFind" && l.kind !== "mustNotPost") errors.push(`${where}: kind must be mustFind or mustNotPost`);
  if (typeof l.path !== "string" || l.path.trim() === "" || l.path.startsWith("/") || l.path.split("/").includes("..")) errors.push(`${where}: bad path`);
  if (!positiveInt(l.line)) errors.push(`${where}: line must be a positive integer`);
  if (l.endLine !== undefined && (!positiveInt(l.endLine) || (positiveInt(l.line) && l.endLine < l.line))) errors.push(`${where}: endLine must be >= line`);
  if (typeof l.description !== "string" || l.description.trim().length < 8) errors.push(`${where}: description is missing`);
  else if (l.description.length > MAX_DESCRIPTION_CHARS || /[\n\r`]/.test(l.description)) errors.push(`${where}: description must be one short plain line`);
  if (!(LABEL_CATEGORIES as readonly unknown[]).includes(l.category)) errors.push(`${where}: unknown category ${String(l.category)}`);
  if (l.kind === "mustNotPost" && !(REJECTION_REASONS as readonly unknown[]).includes(l.reason)) errors.push(`${where}: mustNotPost needs a rejection reason`);
  if (l.kind === "mustFind" && l.reason !== undefined) errors.push(`${where}: only mustNotPost labels carry a reason`);
  if (!Array.isArray(l.sources) || (l.sources.length === 0 && !planted)) errors.push(`${where}: sources must list at least one bot comment`);
  else for (const s of l.sources) {
    if (!isObject(s) || typeof s.bot !== "string" || !positiveInt(s.commentId)) errors.push(`${where}: bad source`);
  }
  return errors;
}

/** Every problem of a label file; empty when it is valid. */
export function validateLabelFile(raw: unknown): string[] {
  if (!isObject(raw)) return ["label file is not an object"];
  const file = raw as Partial<LabelFile>;
  const errors: string[] = [];
  if (typeof file.repo !== "string" || !/^[\w.-]+\/[\w.-]+$/.test(file.repo)) errors.push("repo must look like owner/name");
  if (!Array.isArray(file.prs)) return [...errors, "prs must be an array"];
  const seen = new Set<number>();
  file.prs.forEach((pr, i) => {
    const where = `prs[${i}]`;
    if (!isObject(pr)) return void errors.push(`${where}: not an object`);
    if (!positiveInt(pr.pr)) errors.push(`${where}: pr must be a positive integer`);
    else if (seen.has(pr.pr)) errors.push(`${where}: duplicate PR #${pr.pr}`);
    else seen.add(pr.pr);
    if (typeof pr.reviewedSha !== "string" || !SHA.test(pr.reviewedSha)) errors.push(`${where}: reviewedSha must be a full lowercase SHA`);
    if (pr.baseSha !== undefined && (typeof pr.baseSha !== "string" || !SHA.test(pr.baseSha))) errors.push(`${where}: baseSha must be a full lowercase SHA`);
    if (pr.maxDiffKiB !== undefined && (!positiveInt(pr.maxDiffKiB) || pr.maxDiffKiB > 512)) errors.push(`${where}: maxDiffKiB must be an integer in 1..512`);
    if (!Array.isArray(pr.labels) || pr.labels.length === 0) return void errors.push(`${where}: labels must be a non-empty array`);
    pr.labels.forEach((label, j) => errors.push(...labelErrors(label, `${where}.labels[${j}]`)));
  });
  return errors;
}

/** Lines of `path` a finding can anchor on in the diff (added and context lines of the new side). */
export function anchorableLines(diff: string): Map<string, Set<number>> {
  const out = new Map<string, Set<number>>();
  for (const file of parseUnifiedDiff(diff)) {
    if (file.status === "deleted") continue;
    const lines = new Set<number>();
    for (const hunk of file.hunks) {
      for (const line of hunk.lines) if (line.newLine !== null) lines.add(line.newLine);
    }
    out.set(diffFilePath(file), lines);
  }
  return out;
}

/** Whether any line of the label's range is anchorable. */
export function labelInDiff(label: Pick<LabelInput, "path" | "line" | "endLine">, anchors: Map<string, Set<number>>): boolean {
  const lines = anchors.get(label.path);
  if (!lines) return false;
  for (let n = label.line; n <= (label.endLine ?? label.line); n++) if (lines.has(n)) return true;
  return false;
}

/** Every problem of a built fixture; empty when it is valid. */
export function validateFixture(raw: unknown): string[] {
  if (!isObject(raw)) return ["fixture is not an object"];
  const fx = raw as Partial<EvalFixture>;
  const errors: string[] = [];
  if (fx.version !== 1) errors.push("version must be 1");
  if (typeof fx.id !== "string" || !/^[\w.-]+#\d+$/.test(fx.id)) errors.push("id must look like repo#pr");
  if (typeof fx.repo !== "string" || fx.id?.split("#")[0] !== fx.repo) errors.push("repo must match the id");
  const b = fx.bundle;
  if (!isObject(b)) return [...errors, "bundle is missing"];
  if (b.version !== 1 || typeof b.diff !== "string" || !Array.isArray(b.files) || !Array.isArray(b.groundTruth)) errors.push("bundle is not a backtest fixture bundle");
  if (typeof b.headSha !== "string" || !SHA.test(b.headSha)) errors.push("bundle.headSha must be a full SHA");
  if (Array.isArray(b.notes) && b.notes.some((n) => typeof n === "string" && n.startsWith("diff clipped"))) errors.push("bundle diff was clipped (the staged runner refuses it)");
  if (typeof b.diff === "string" && parseUnifiedDiff(b.diff).length === 0) errors.push("bundle diff has no file sections");
  if (!isObject(fx.source) || fx.source.reviewedSha !== b.headSha) errors.push("source.reviewedSha must equal bundle.headSha");
  if (!Array.isArray(fx.labels) || fx.labels.length === 0) return [...errors, "labels must be a non-empty array"];
  const ids = new Set<string>();
  fx.labels.forEach((label: EvalLabel, i) => {
    errors.push(...labelErrors(label, `labels[${i}]`, fx.source?.planted === true));
    if (typeof label.id !== "string" || ids.has(label.id)) errors.push(`labels[${i}]: missing or duplicate id`);
    ids.add(label.id);
    if (typeof label.inDiff !== "boolean") errors.push(`labels[${i}]: inDiff must be a boolean`);
  });
  const mustFind = fx.labels.filter((l) => l.kind === "mustFind").length;
  if (Array.isArray(b.groundTruth) && b.groundTruth.length !== mustFind) errors.push("bundle.groundTruth must mirror the mustFind labels");
  return errors;
}
