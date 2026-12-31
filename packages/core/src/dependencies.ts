/**
 * Dependency changes of a pull request, read straight from the diff of its manifests (no lockfile resolution, no
 * registry calls). Feeds the OSV pre-merge check: every dependency a PR adds or bumps, with the version it pins.
 *
 * Supported manifests (by file name, anywhere in the repository):
 *
 * | File             | Ecosystem   | Sections read                                                               |
 * |------------------|-------------|-----------------------------------------------------------------------------|
 * | `package.json`   | `npm`       | `dependencies`, `devDependencies`, `peerDependencies`, `optionalDependencies` |
 * | `pyproject.toml` | `PyPI`      | PEP 621 `dependencies` / `optional-dependencies` arrays, Poetry tables        |
 * | `go.mod`         | `Go`        | `require` lines and `require ( … )` blocks (`replace` / `exclude` skipped)   |
 * | `Cargo.toml`     | `crates.io` | `[dependencies]`, `[dev-dependencies]`, `[build-dependencies]`, target and workspace tables, `[dependencies.<name>]` |
 *
 * Hunks rarely start at their section header, so the section is tracked from the hunk's own lines (for `go.mod` also
 * from the `@@ … @@ require (` header, where git names the block the hunk is in); while it is still
 * unknown, only lines that unambiguously read as a dependency pin are taken (a semver-looking value under a key that
 * is not a well-known manifest field). Only *added* lines count; a deleted line with the same package name in the
 * same file turns the change into an `updated` one with `previousVersion`.
 *
 * Versions are normalized to the concrete version a range starts at (`^1.2.3` → `1.2.3`, `>=2.31` → `2.31`,
 * `v1.4.0` → `1.4.0`); unpinned specs (`*`, `latest`, git / path / workspace references) are dropped because no
 * advisory database can match them.
 */
import type { DiffFile } from "./types.ts";

export const DEPENDENCY_ECOSYSTEMS = ["npm", "PyPI", "Go", "crates.io"] as const;
export type DependencyEcosystem = (typeof DEPENDENCY_ECOSYSTEMS)[number];

export interface ChangedDependency {
  ecosystem: DependencyEcosystem;
  name: string;
  /** Normalized concrete version (no range operator, no `v` prefix). */
  version: string;
  /** The spec exactly as written in the manifest (`^1.2.3`, `>=2.31.0`, `v1.4.0`). */
  spec: string;
  /** Manifest path (head side). */
  path: string;
  /** Head-side line of the added manifest line. */
  line: number;
  change: "added" | "updated";
  /** The version the same manifest pinned before (on a deleted line of the diff). */
  previousVersion?: string;
  /** Manifest section, e.g. `devDependencies`, `dev-dependencies`, `require`. */
  section?: string;
}

const MANIFESTS: Readonly<Record<string, DependencyEcosystem>> = {
  "package.json": "npm",
  "pyproject.toml": "PyPI",
  "go.mod": "Go",
  "cargo.toml": "crates.io",
};

function basename(path: string): string {
  const slash = path.lastIndexOf("/");
  return slash === -1 ? path : path.slice(slash + 1);
}

/** The ecosystem of a dependency manifest path, or `null` for any other file (vendored copies included). */
export function manifestEcosystem(path: string): DependencyEcosystem | null {
  if (/(?:^|\/)(?:node_modules|vendor|\.venv|venv|target)\//.test(path)) return null;
  const name = basename(path);
  // Cargo spells it `Cargo.toml`; the other manifests are lower-case by convention but matched case-insensitively.
  return MANIFESTS[name.toLowerCase()] ?? null;
}

/**
 * The concrete version a dependency spec starts at, or `null` when it pins nothing an advisory database could match
 * (`*`, `latest`, `x`, URLs, `workspace:`, `file:`, `git+…`, path dependencies).
 */
export function normalizeVersion(ecosystem: DependencyEcosystem, spec: string): string | null {
  let s = spec.trim();
  if (s === "" || /^(?:\*|x|latest|next|any)$/i.test(s)) return null;
  if (/^(?:workspace:|file:|link:|portal:|git\+|git:|github:|https?:|npm:|catalog:)/i.test(s)) return null;
  if (ecosystem === "npm" && s.includes("||")) s = s.split("||")[0]?.trim() ?? "";
  if (ecosystem === "PyPI") s = s.replace(/\s*#.*$/, "").replace(/^\((.*)\)$/, "$1").trim();
  // The lower bound of a range (`>=1.2 <2`, `1.2 - 1.4`, `<3,>=2.31`), wherever it stands among the clauses.
  const clauses = s.split(/\s+-\s+|,|\s+(?=[<>=!~^])/).map((clause) => clause.trim());
  const bound = clauses.find((clause) => /^=/.test(clause)) ?? clauses.find((clause) => /^(?:>=|~=)/.test(clause)) ?? clauses.find((clause) => !/^(?:<(?!=)|!=)/.test(clause));
  if (bound === undefined && ecosystem === "PyPI") return null; // only versions it must not be (`<3`, `!=1.5`)
  s = bound ?? clauses[0] ?? "";
  s = s.replace(/^(?:===|==|~=|>=|<=|!=|\^|~>|~|>|<|=)\s*/, "");
  if (ecosystem === "Go" || ecosystem === "npm") s = s.replace(/^v(?=\d)/, "");
  const match = /^\d+(?:\.(?:\d+|[xX*]))*(?:[-+][0-9A-Za-z.+-]+)?/.exec(s);
  if (!match) return null;
  const version = match[0].replace(/\.[xX*](?:\.[xX*])*$/, "");
  return /^\d/.test(version) ? version : null;
}

// ---------------------------------------------------------------------------------------------------------------
// Line readers (one dependency per line, or null)
// ---------------------------------------------------------------------------------------------------------------

interface Pin {
  name: string;
  spec: string;
}

const NPM_SECTIONS = new Set(["dependencies", "devDependencies", "peerDependencies", "optionalDependencies"]);
/** Top-level `package.json` fields that never name a dependency (so an unknown section never mistakes them). */
const NPM_FIELDS = new Set([
  "name",
  "version",
  "description",
  "main",
  "module",
  "types",
  "typings",
  "license",
  "author",
  "homepage",
  "type",
  "private",
  "packageManager",
  "node",
  "npm",
  "pnpm",
  "yarn",
  "bun",
]);
const NPM_NAME = /^(?:@[a-z0-9][a-z0-9._~-]*\/)?[a-z0-9][a-z0-9._~-]*$/;
const NPM_PIN = /^\s*"((?:@[^"/\s]+\/)?[^"\s]+)"\s*:\s*"([^"]*)"\s*,?\s*$/;
const NPM_SECTION_OPEN = /^\s*"([A-Za-z]+)"\s*:\s*\{\s*(\}\s*,?\s*)?$/;

const TOML_HEADER = /^\s*\[\[?\s*([^\]]+?)\s*\]\]?\s*(?:#.*)?$/;
const TOML_KV = /^\s*([A-Za-z0-9_.-]+|"[^"]+")\s*=\s*(.+?)\s*(?:#.*)?$/;
const CARGO_FIELDS = new Set([
  "name",
  "version",
  "edition",
  "authors",
  "license",
  "license-file",
  "description",
  "readme",
  "repository",
  "homepage",
  "documentation",
  "keywords",
  "categories",
  "rust-version",
  "resolver",
  "members",
  "exclude",
  "include",
  "publish",
  "build",
  "workspace",
  "default-run",
  "autobins",
  "path",
  "default",
]);
/** A quoted PEP 508 requirement: `"name[extras] (>=1.2,<2) ; marker", # why` (group 2: name, group 3: version spec). */
const PEP508 = /^\s*(["'])([A-Za-z0-9][A-Za-z0-9._-]*)\s*(?:\[[^\]]*\])?\s*\(?\s*((?:===|==|~=|>=|<=|!=|>|<)\s*[0-9][^"';()]*)?\)?\s*(?:;(?:(?!\1).)*)?\1\s*,?\s*(?:#.*)?$/;

function unquote(key: string): string {
  return key.startsWith('"') && key.endsWith('"') ? key.slice(1, -1) : key;
}

/** `"^1.2"`, `'1.2'`, or `{ version = "1.2", … }` → the version spec; `null` for path / git tables. */
function tomlVersionValue(value: string): string | null {
  const quoted = /^["']([^"']*)["']$/.exec(value);
  if (quoted) return quoted[1] ?? null;
  if (value.startsWith("{")) {
    if (/\b(?:path|git)\s*=/.test(value)) return null;
    const inner = /\bversion\s*=\s*["']([^"']*)["']/.exec(value);
    return inner?.[1] ?? null;
  }
  return null;
}

type SectionState = { name: string | null; deps: boolean | null; table?: string };

function cargoSection(header: string): SectionState {
  const h = header.replace(/\s+/g, "");
  // `[dependencies.serde]`, `[target.'cfg(unix)'.dev-dependencies.libc]`, `[workspace.dependencies.tokio]`
  const tableDep = /(?:^|\.)((?:dev-|build-)?dependencies)\.([A-Za-z0-9_-]+|"[^"]+")$/.exec(h);
  if (tableDep) return { name: tableDep[1] ?? null, deps: true, table: unquote(tableDep[2] ?? "") };
  const section = /(?:^|\.)((?:dev-|build-)?dependencies)$/.exec(h);
  if (section) return { name: section[1] ?? null, deps: true };
  return { name: h, deps: false };
}

function pyprojectSection(header: string): SectionState {
  const h = header.replace(/\s+/g, "");
  if (/^tool\.poetry(?:\.group\.[^.]+)?\.(?:dev-)?dependencies$/.test(h)) return { name: h, deps: true };
  if (h === "project.optional-dependencies" || h === "dependency-groups") return { name: h, deps: true };
  return { name: h, deps: false };
}

// ---------------------------------------------------------------------------------------------------------------
// Extraction
// ---------------------------------------------------------------------------------------------------------------

interface Hit extends Pin {
  line: number | null;
  section: string | undefined;
  kind: "add" | "del";
}

function scanNpm(lines: readonly { kind: string; content: string; newLine: number | null }[]): Hit[] {
  const hits: Hit[] = [];
  let state: SectionState = { name: null, deps: null };
  let depth = 0;
  for (const line of lines) {
    const text = line.content;
    const open = NPM_SECTION_OPEN.exec(text);
    if (open) {
      if (open[2] === undefined) {
        state = { name: open[1] ?? null, deps: NPM_SECTIONS.has(open[1] ?? "") };
        depth = 1;
      }
      continue;
    }
    if (/^\s*\}\s*,?\s*$/.test(text)) {
      // Leaving a section (known, or the unknown one the hunk started in): back at a level that lists no pins.
      depth = Math.max(0, depth - 1);
      if (depth === 0) state = { name: null, deps: false };
      continue;
    }
    if (line.kind === "context") continue;
    const pin = NPM_PIN.exec(text);
    if (!pin) continue;
    const name = pin[1] ?? "";
    const spec = pin[2] ?? "";
    if (state.deps === false) continue;
    if (state.deps === null && (NPM_FIELDS.has(name) || !/^[\^~>=<v]*\s*\d/.test(spec))) continue;
    if (!NPM_NAME.test(name)) continue;
    hits.push({ name, spec, line: line.newLine, section: state.name ?? undefined, kind: line.kind === "add" ? "add" : "del" });
  }
  return hits;
}

function scanToml(
  ecosystem: "PyPI" | "crates.io",
  lines: readonly { kind: string; content: string; newLine: number | null }[],
): Hit[] {
  const hits: Hit[] = [];
  let state: SectionState = { name: null, deps: null };
  let inArray: string | null = null; // PEP 621 `dependencies = [` / optional-dependencies `name = [`
  for (const line of lines) {
    const text = line.content;
    const header = TOML_HEADER.exec(text);
    if (header && !text.trim().startsWith('"')) {
      state = ecosystem === "crates.io" ? cargoSection(header[1] ?? "") : pyprojectSection(header[1] ?? "");
      inArray = null;
      continue;
    }
    const kind = line.kind === "add" ? "add" : "del";
    if (ecosystem === "PyPI") {
      const arrayOpen = /^\s*([A-Za-z0-9_.-]+)\s*=\s*\[(.*)$/.exec(text);
      if (arrayOpen && (state.name === "project" || state.name === "project.optional-dependencies" || state.name === "dependency-groups" || state.name === null)) {
        const key = arrayOpen[1] ?? "";
        const listsDeps = key === "dependencies" || state.name === "project.optional-dependencies" || state.name === "dependency-groups";
        if (!listsDeps) continue;
        const rest = arrayOpen[2] ?? "";
        // A one-line array: `dependencies = ["a==1", "b>=2"]`.
        if (/\]\s*(?:#.*)?$/.test(rest)) {
          if (line.kind !== "context") {
            for (const item of rest.replace(/\]\s*(?:#.*)?$/, "").split(/,(?=\s*["'])/)) {
              const pep = PEP508.exec(item.trim());
              if (pep?.[3]) hits.push({ name: pep[2] ?? "", spec: pep[3].trim(), line: line.newLine, section: key, kind });
            }
          }
          continue;
        }
        inArray = key;
        continue;
      }
      if (inArray !== null && /^\s*\]\s*,?\s*(?:#.*)?$/.test(text)) {
        inArray = null;
        continue;
      }
      if (line.kind === "context") continue;
      const pep = PEP508.exec(text);
      // Inside a known array, or (section unknown) a quoted PEP 508 pin, which reads as nothing else.
      if (pep?.[3] && (inArray !== null || state.deps === null)) {
        hits.push({ name: pep[2] ?? "", spec: pep[3].trim(), line: line.newLine, section: inArray ?? undefined, kind });
        continue;
      }
      if (state.deps !== true) continue;
      const kv = TOML_KV.exec(text);
      if (!kv) continue;
      const name = unquote(kv[1] ?? "");
      if (name.toLowerCase() === "python") continue;
      const spec = tomlVersionValue(kv[2] ?? "");
      if (spec !== null) hits.push({ name, spec, line: line.newLine, section: state.name ?? undefined, kind });
      continue;
    }

    // crates.io
    if (line.kind === "context") continue;
    const kv = TOML_KV.exec(text);
    if (!kv) continue;
    const key = unquote(kv[1] ?? "");
    if (state.table !== undefined) {
      if (key !== "version") continue;
      const spec = tomlVersionValue(kv[2] ?? "");
      if (spec !== null) hits.push({ name: state.table, spec, line: line.newLine, section: state.name ?? undefined, kind });
      continue;
    }
    if (state.deps === false) continue;
    if (state.deps === null && CARGO_FIELDS.has(key)) continue;
    const spec = tomlVersionValue(kv[2] ?? "");
    if (spec === null) continue;
    if (state.deps === null && !/^[\^~=<>]*\s*\d/.test(spec)) continue;
    hits.push({ name: key, spec, line: line.newLine, section: state.name ?? undefined, kind });
  }
  return hits;
}

const GO_MODULE = /^[A-Za-z0-9][A-Za-z0-9.\-_~]*(?:\.[A-Za-z0-9\-_~]+)+(?:\/[A-Za-z0-9.\-_~+]+)*$/;

const GO_BLOCK = /^(require|replace|exclude|retract|tool|godebug)\s*\($/;

function scanGoMod(lines: readonly { kind: string; content: string; newLine: number | null }[], header: string): Hit[] {
  const hits: Hit[] = [];
  // `null`: outside any block. `undefined`: the hunk starts somewhere its header does not tell.
  let block: string | null | undefined = GO_BLOCK.exec(/^@@ [^@]*@@\s*(.*?)\s*$/.exec(header)?.[1] ?? "")?.[1];
  for (const line of lines) {
    const text = line.content.replace(/\/\/.*$/, "").trim();
    const blockOpen = GO_BLOCK.exec(text);
    if (blockOpen) {
      block = blockOpen[1] ?? null;
      continue;
    }
    if (text === ")") {
      block = null;
      continue;
    }
    if (line.kind === "context" || text === "" || text.includes("=>")) continue;
    let rest: string | null = null;
    // The block of the header may have ended above the hunk, so a one-line `require` is read in any state.
    if (text.startsWith("require ")) rest = text.slice("require ".length).trim();
    // With the block unknown, `module vX.Y.Z` reads as nothing but a requirement.
    else if (block === "require" || block === undefined) rest = text;
    if (rest === null) continue;
    const [name, version] = rest.split(/\s+/);
    if (!name || !version || !GO_MODULE.test(name) || !/^v\d/.test(version)) continue;
    hits.push({ name, spec: version, line: line.newLine, section: "require", kind: line.kind === "add" ? "add" : "del" });
  }
  return hits;
}

/**
 * Dependencies a diff adds or bumps in `package.json`, `pyproject.toml`, `go.mod` and `Cargo.toml`, in diff order,
 * one entry per (manifest, package, version). Deleted manifests and binary files are skipped.
 */
export function extractDependencyChanges(files: readonly DiffFile[]): ChangedDependency[] {
  const out: ChangedDependency[] = [];
  for (const file of files) {
    if (file.isBinary || file.status === "deleted") continue;
    const path = file.newPath;
    const ecosystem = manifestEcosystem(path);
    if (!ecosystem) continue;
    const hits: Hit[] = [];
    for (const hunk of file.hunks) {
      if (ecosystem === "npm") hits.push(...scanNpm(hunk.lines));
      else if (ecosystem === "Go") hits.push(...scanGoMod(hunk.lines, hunk.header));
      else hits.push(...scanToml(ecosystem, hunk.lines));
    }
    const key = (name: string) => (ecosystem === "PyPI" ? name.toLowerCase().replace(/[-_.]+/g, "-") : name);
    const previous = new Map<string, string>();
    for (const hit of hits) {
      if (hit.kind !== "del") continue;
      const version = normalizeVersion(ecosystem, hit.spec);
      if (version !== null && !previous.has(key(hit.name))) previous.set(key(hit.name), version);
    }
    const seen = new Set<string>();
    for (const hit of hits) {
      if (hit.kind !== "add" || hit.line === null) continue;
      const version = normalizeVersion(ecosystem, hit.spec);
      if (version === null) continue;
      const before = previous.get(key(hit.name));
      if (before === version) continue; // reformatted, not bumped
      const id = `${key(hit.name)}@${version}`;
      if (seen.has(id)) continue;
      seen.add(id);
      const dep: ChangedDependency = {
        ecosystem,
        name: hit.name,
        version,
        spec: hit.spec,
        path,
        line: hit.line,
        change: before !== undefined ? "updated" : "added",
      };
      if (before !== undefined) dep.previousVersion = before;
      if (hit.section !== undefined) dep.section = hit.section;
      out.push(dep);
    }
  }
  return out;
}
