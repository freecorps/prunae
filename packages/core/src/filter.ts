import type { DiffFile } from "./types.ts";

/**
 * Why a changed file was left out of review. Every skipped file carries one reason so the dashboard and the
 * published review can list exactly what was not looked at, and why.
 */
export const SKIP_REASONS = [
  "binary",
  "empty",
  "excluded",
  "lockfile",
  "minified",
  "sourcemap",
  "snapshot",
  "generated",
  "vendored",
  "bulk_data",
  "deleted",
] as const;
export type SkipReason = (typeof SKIP_REASONS)[number];

export interface SkippedFile {
  file: DiffFile;
  reason: SkipReason;
  /** The glob or rule that matched, when one did. */
  detail?: string;
}

export interface FilterResult {
  kept: DiffFile[];
  skipped: SkippedFile[];
}

export interface FilterOptions {
  /** Repository-specific glob exclusions (e.g. from `.prunae.yaml`). Checked before every built-in rule but binary/empty. */
  exclude?: readonly string[];
  /**
   * Globs that force a file to be kept even when a built-in rule (lockfile, generated, vendored, ...) would skip it.
   * They never override `exclude`, binary detection, or files with no reviewable hunks.
   */
  include?: readonly string[];
  /** Apply the built-in lockfile/minified/generated/vendored rules. Default `true`. */
  useDefaultRules?: boolean;
  /** Skip files deleted by the PR. Default `false`: removals can break callers and are worth a look. */
  skipDeleted?: boolean;
}

interface Rule {
  reason: SkipReason;
  patterns: readonly string[];
}

export const LOCKFILE_NAMES = [
  "bun.lock",
  "bun.lockb",
  "package-lock.json",
  "npm-shrinkwrap.json",
  "pnpm-lock.yaml",
  "yarn.lock",
  "uv.lock",
  "Cargo.lock",
  "go.sum",
  "poetry.lock",
  "Pipfile.lock",
  "composer.lock",
  "Gemfile.lock",
  "flake.lock",
  "mix.lock",
  "pubspec.lock",
  "Podfile.lock",
  "packages.lock.json",
] as const;

/** Extensions treated as binary even if the diff did not say `Binary files ... differ`. Lower-case, no dot. */
const BINARY_EXTENSIONS = new Set([
  "png", "jpg", "jpeg", "gif", "webp", "bmp", "ico", "icns", "tif", "tiff", "avif", "heic", "psd",
  "pdf", "zip", "gz", "tgz", "bz2", "xz", "7z", "rar", "jar", "war", "class",
  "exe", "dll", "so", "dylib", "a", "o", "obj", "wasm", "pyc",
  "woff", "woff2", "ttf", "otf", "eot",
  "mp3", "mp4", "mov", "avi", "webm", "wav", "ogg", "flac",
  "sqlite", "sqlite3", "db", "bin",
]);

/**
 * Built-in rules, checked in order. Patterns without a `/` match a file or directory name at any depth, so `dist`
 * covers `dist/app.js` and `packages/core/dist/index.d.ts`.
 */
export const DEFAULT_FILTER_RULES: readonly Rule[] = [
  { reason: "lockfile", patterns: LOCKFILE_NAMES },
  { reason: "minified", patterns: ["*.min.js", "*.min.mjs", "*.min.cjs", "*.min.css"] },
  { reason: "sourcemap", patterns: ["*.map"] },
  { reason: "snapshot", patterns: ["*.snap", "__snapshots__"] },
  {
    reason: "generated",
    patterns: ["dist", "_generated", "__generated__", "*.generated.*", "*.pb.go", "*_pb2.py", "*_pb2.pyi"],
  },
  { reason: "vendored", patterns: ["vendor", "node_modules"] },
];

/** Data formats a model reads line by line at great cost and little benefit once a change is bulk. */
const DATA_FILE_PATTERNS = ["*.json", "*.jsonl", "*.ndjson", "*.csv", "*.tsv", "*.xml", "*.xsd", "*.wsdl", "*.svg"];

/**
 * A data file with more changed lines than this is skipped as `bulk_data`: regenerated schema bundles, captured
 * fixtures and exports. One 1.3 MB schema bundle made a single review cost six times the median; nothing in such a
 * diff is reviewable line by line. Smaller data changes (a fixture edit, a manifest entry) are still reviewed, and
 * `include` globs keep any file.
 */
export const BULK_DATA_MAX_CHANGED_LINES = 2_000;

/** The path a file is known by in the PR: the new path, or the old one when the PR deletes it. */
export function diffFilePath(file: DiffFile): string {
  return file.status === "deleted" ? file.oldPath : file.newPath;
}

const globCache = new Map<string, RegExp>();

/**
 * Compiles a glob to an anchored RegExp. Supports `*` (any run within one path segment), `**` (any number of
 * segments, including none), and `?` (one character other than `/`). Everything else matches literally.
 *
 * Gitignore-style anchoring: a pattern with no `/` (other than a trailing one) matches at any depth; a pattern with a
 * `/` is relative to the repository root; a leading `/` anchors explicitly; a trailing `/` matches a directory.
 */
export function compileGlob(pattern: string): RegExp {
  const cached = globCache.get(pattern);
  if (cached) return cached;

  let p = pattern.trim();
  if (p.startsWith("./")) p = p.slice(2);
  let dirOnly = false;
  if (p.endsWith("/")) {
    dirOnly = true;
    p = p.replace(/\/+$/, "");
  }
  if (p.startsWith("/")) p = p.replace(/^\/+/, "");
  else if (!p.includes("/")) p = `**/${p}`;
  if (dirOnly) p = `${p}/**`;

  let re = "";
  for (let i = 0; i < p.length; i += 1) {
    const ch = p[i] as string;
    if (ch === "*") {
      if (p[i + 1] === "*") {
        i += 1;
        while (p[i + 1] === "*") i += 1;
        if (p[i + 1] === "/") {
          i += 1;
          re += "(?:.*/)?";
        } else {
          re += ".*";
        }
      } else {
        re += "[^/]*";
      }
    } else if (ch === "?") {
      re += "[^/]";
    } else {
      re += ch.replace(/[.+^${}()|[\]\\]/g, "\\$&");
    }
  }

  const compiled = new RegExp(`^${re}$`);
  globCache.set(pattern, compiled);
  return compiled;
}

/**
 * True when `pattern` matches `path` itself or any of its parent directories (so `vendor` and `vendor/` both
 * exclude `lib/vendor/x.js`). Paths are compared case-sensitively, like Git.
 */
export function matchGlob(pattern: string, path: string): boolean {
  const re = compileGlob(pattern);
  const normalized = path.replace(/^\.?\/+/, "");
  if (re.test(normalized)) return true;
  for (let i = normalized.indexOf("/"); i !== -1; i = normalized.indexOf("/", i + 1)) {
    if (re.test(normalized.slice(0, i))) return true;
  }
  return false;
}

function firstMatch(patterns: readonly string[], path: string): string | undefined {
  for (const pattern of patterns) {
    if (matchGlob(pattern, path)) return pattern;
  }
  return undefined;
}

function hasBinaryExtension(path: string): boolean {
  const base = path.slice(path.lastIndexOf("/") + 1);
  const dot = base.lastIndexOf(".");
  if (dot <= 0) return false;
  return BINARY_EXTENSIONS.has(base.slice(dot + 1).toLowerCase());
}

function skip(file: DiffFile, reason: SkipReason, detail?: string): SkippedFile {
  return detail === undefined ? { file, reason } : { file, reason, detail };
}

/** Decides whether one file is reviewed. Returns the skip entry, or `null` when the file is kept. */
export function classifyDiffFile(file: DiffFile, options: FilterOptions = {}, checkEmpty = true): SkippedFile | null {
  const path = diffFilePath(file);

  if (file.isBinary || hasBinaryExtension(path)) return skip(file, "binary");
  if (checkEmpty && file.hunks.every((h) => h.lines.length === 0)) return skip(file, "empty");

  const excluded = firstMatch(options.exclude ?? [], path);
  if (excluded !== undefined) return skip(file, "excluded", excluded);

  const forced = firstMatch(options.include ?? [], path) !== undefined;
  if (!forced && options.useDefaultRules !== false) {
    for (const rule of DEFAULT_FILTER_RULES) {
      const hit = firstMatch(rule.patterns, path);
      if (hit !== undefined) return skip(file, rule.reason, hit);
    }
    // Extensions in any case: exports and vendor dumps often come as `.JSON` or `.CSV`.
    const data = firstMatch(DATA_FILE_PATTERNS, path.toLowerCase());
    const changed = file.additions + file.deletions;
    if (data !== undefined && changed > BULK_DATA_MAX_CHANGED_LINES) return skip(file, "bulk_data", `${data}, ${changed} changed lines`);
  }

  if (options.skipDeleted === true && file.status === "deleted") return skip(file, "deleted");
  return null;
}

/**
 * Splits parsed diff files into the ones worth sending to a model and the ones skipped, each with a reason.
 * Order is preserved in both lists.
 */
export function filterDiffFiles(files: readonly DiffFile[], options: FilterOptions = {}): FilterResult {
  const kept: DiffFile[] = [];
  const skipped: SkippedFile[] = [];
  for (const file of files) {
    const verdict = classifyDiffFile(file, options);
    if (verdict) skipped.push(verdict);
    else kept.push(file);
  }
  return { kept, skipped };
}
