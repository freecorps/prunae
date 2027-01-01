/**
 * What JavaScript / TypeScript modules export and import, and the package index built from it (cross-repository
 * intelligence): the names each published package of a repository offers, and the package names each file uses.
 *
 * ```text
 * file ─▶ parseModule ─▶ ModuleRecord ─┐
 * package.json ─▶ parsePackageManifest ─┴─▶ buildPackageIndex ─▶ { packages: names per entry point, uses, manifests }
 * ```
 *
 * Reads the masked text of `symbols.ts`, not a grammar. What cannot be read is reported, never guessed: an entry point
 * whose names are not all known is `partial`, and an import whose names are not visible is a use of `*`.
 * Known gap: only the first name of `export const a = 1, b = 2` is seen.
 */
import { detectLanguage, maskSource, resolveJsModule } from "./symbols.ts";

export const PACKAGE_INDEX_VERSION = 1;

// ---------------------------------------------------------------------------------------------------------------
// One module
// ---------------------------------------------------------------------------------------------------------------

export interface ModuleExport {
  readonly name: string;
  readonly line: number;
}

/** `export … from`: `name` is what the other module calls it, `as` what this one does. Both `*` for `export * from`. */
export interface ModuleReexport {
  readonly from: string;
  readonly name: string;
  readonly as: string;
  readonly line: number;
}

export interface ModuleImport {
  readonly from: string;
  /** The name in the other module; `default`; or `*` when the names used are not visible. */
  readonly name: string;
  /** What this file calls it. Absent for `*` without a binding and for names read off a namespace. */
  readonly local?: string;
  readonly line: number;
}

export interface ModuleRecord {
  readonly path: string;
  readonly exports: readonly ModuleExport[];
  readonly reexports: readonly ModuleReexport[];
  readonly imports: readonly ModuleImport[];
  /** Writes `module.exports` / `export =`: its names are not listed. */
  readonly commonjs: boolean;
  /** Lines of `import(x)` / `require(x)` whose module is not a literal. */
  readonly unresolved: readonly number[];
}

const NAME = "[A-Za-z_$][\\w$]*";
const KEYWORD = /(?<![\w$.])(?:import|export|require)(?![\w$])/g;
const LITERAL = /\s*(["'])([^"'\n]+)\1/y;
// Minified code has no space next to braces and stars: `import{a}from"x"`, `export*from"x"`.
const IMPORT_FROM = /import\s*(?:type(?=\s+[\w$]|\s*[*{])(?!\s+from\s)\s*)?([\w$*{}\s,]*?)(?<![\w$])from(?=\s)/y;
const EXPORT_FROM = new RegExp(`export\\s*(?:type\\s*)?(\\{[^{}]*\\}|\\*(?:\\s*as\\s+${NAME})?)(\\s*from(?=\\s))?`, "y");
const EXPORT_DECL = new RegExp(
  `export\\s+(?:(?:declare|abstract|async)\\s+)*(?:const\\s+enum|const|let|var|function\\s*\\*?|class|interface|type|enum|namespace|module)\\s*(?:(${NAME})|\\{([^{}]*)\\}|\\[([^[\\]]*)\\])`,
  "y",
);
const EXPORT_IMPORT = new RegExp(`export\\s+import\\s+(?:type\\s+)?(${NAME})\\s*=`, "y");
const EXPORT_DEFAULT = /export\s+default(?![\w$])/y;
const EXPORT_ASSIGN = /export\s*=/y;
const COMMONJS = /(?<![\w$.])(?:module\s*\.\s*exports|exports\s*\.\s*[\w$]+\s*=)/;
const CALL = /(?:import|require)\s*\(/y;
const NOT_A_NAME = new Set(["then", "catch", "finally"]);

function at(re: RegExp, text: string, index: number): RegExpExecArray | null {
  re.lastIndex = index;
  return re.exec(text);
}

/** `a, type B as C, default as D` → `[["a", "a"], ["B", "C"], ["default", "D"]]`. */
function specifiers(list: string): [string, string][] {
  const out: [string, string][] = [];
  for (const raw of list.split(",")) {
    const m = new RegExp(`^\\s*(?:type\\s+(?!as\\s+${NAME}\\s*$))?(${NAME})(?:\\s+as\\s+(${NAME}))?\\s*$`).exec(raw);
    if (m?.[1]) out.push([m[1], m[2] ?? m[1]]);
  }
  return out;
}

/** The imports and exports of one source file, or `null` for a file that is not JavaScript or TypeScript. */
export function parseModule(source: string, path: string): ModuleRecord | null {
  const language = detectLanguage(path);
  if (language !== "ts" && language !== "tsx" && language !== "js" && language !== "jsx") return null;
  const exports: ModuleExport[] = [];
  const reexports: ModuleReexport[] = [];
  const imports: ModuleImport[] = [];
  const unresolved: number[] = [];
  let commonjs = false;
  const record = () => ({ path, exports, reexports, imports, commonjs, unresolved });
  if (!/import|export|require/.test(source)) return record();

  const src = source.replace(/\r\n?/g, "\n");
  const masked = maskSource(src, language);
  let line = 1;
  let depth = 0;
  let cursor = 0;
  /** Moves to `index`, keeping the line and the brace depth. */
  const advance = (index: number) => {
    for (; cursor < index; cursor++) {
      const c = masked.charCodeAt(cursor);
      if (c === 10) line++;
      else if (c === 123) depth++;
      else if (c === 125 && depth > 0) depth--;
    }
  };
  const literal = (index: number) => at(LITERAL, src, index)?.[2];
  const namespaces: [string, string][] = [];

  for (const m of masked.matchAll(KEYWORD)) {
    const index = m.index;
    if (index < cursor) continue;
    advance(index);
    // A property (`{ import: 1 }`), not the keyword.
    if (/^\s*:/.test(masked.slice(index + m[0].length, index + m[0].length + 20))) continue;

    const call = at(CALL, masked, index);
    if (call) {
      const open = index + call[0].length;
      const from = literal(open);
      if (from === undefined) {
        // A method called `import` or a type signature has no argument that names a module.
        if (/^\s*[\w$`(]/.test(src.slice(open, open + 20))) unresolved.push(line);
        continue;
      }
      // `import("x").Name`, as in a type position.
      const member = new RegExp(`^\\s*,?\\s*\\)\\s*\\.\\s*(${NAME})`).exec(masked.slice(open + (at(LITERAL, src, open)?.[0].length ?? 0), open + 400))?.[1];
      imports.push({ from, name: member && !NOT_A_NAME.has(member) ? member : "*", line });
      continue;
    }
    // Statements live at the top level. Column 0 counts too: text in JSX can unbalance the braces before it.
    if (m[0] === "require" || (depth > 0 && index > 0 && masked[index - 1] !== "\n")) continue;

    if (m[0] === "import") {
      const bare = at(/import(?=\s*["'])/y, src, index);
      if (bare) {
        const from = literal(index + bare[0].length);
        if (from) imports.push({ from, name: "*", line });
        continue;
      }
      const clause = at(IMPORT_FROM, masked, index);
      const from = clause ? literal(index + clause[0].length) : undefined;
      if (!clause || !from) continue;
      // `import type from "x"`: a default import called `type`.
      const text = clause[1]?.trim() || "type";
      const braces = /\{([^{}]*)\}/.exec(text);
      const rest = text.replace(/\{[^{}]*\}/, "");
      const star = new RegExp(`\\*\\s*as\\s+(${NAME})`).exec(rest)?.[1];
      const standard = new RegExp(`^\\s*(${NAME})\\s*(?:,|$)`).exec(rest)?.[1];
      if (standard) imports.push({ from, name: "default", local: standard, line });
      if (star) {
        imports.push({ from, name: "*", local: star, line });
        namespaces.push([star, from]);
      }
      for (const [name, local] of specifiers(braces?.[1] ?? "")) imports.push({ from, name, local, line });
      continue;
    }

    const list = at(EXPORT_FROM, masked, index);
    if (list?.[1]) {
      const from = list[2] ? literal(index + list[0].length) : undefined;
      if (list[1].startsWith("*")) {
        const as = /as\s+(\S+)/.exec(list[1])?.[1];
        if (!from) continue;
        // `export * as ns` is one name of this module, whatever the other one holds.
        if (as) {
          exports.push({ name: as, line });
          imports.push({ from, name: "*", line });
        } else reexports.push({ from, name: "*", as: "*", line });
      } else {
        for (const [name, as] of specifiers(list[1].slice(1, -1))) {
          if (from) reexports.push({ from, name, as, line });
          else exports.push({ name: as, line });
        }
      }
      continue;
    }
    const declared = at(EXPORT_IMPORT, masked, index) ?? at(EXPORT_DECL, masked, index);
    if (declared) {
      if (declared[1]) exports.push({ name: declared[1], line });
      for (const part of (declared[2] ?? declared[3] ?? "").split(",")) {
        const name = new RegExp(`(?:^|:|\\.\\.\\.)\\s*(${NAME})\\s*(?:=[^=].*)?$`, "s").exec(part.trim())?.[1];
        if (name) exports.push({ name, line });
      }
    } else if (at(EXPORT_DEFAULT, masked, index)) exports.push({ name: "default", line });
    else if (at(EXPORT_ASSIGN, masked, index)) commonjs = true;
  }

  // The names used through a namespace, each at its first use.
  for (const [local, from] of namespaces) {
    const seen = new Set<string>();
    for (const m of masked.matchAll(new RegExp(`(?<![\\w$.])${local.replace(/\$/g, "\\$&")}\\s*\\??\\.\\s*(${NAME})`, "g"))) {
      const name = m[1] ?? "";
      if (seen.has(name)) continue;
      seen.add(name);
      let at = 1;
      for (let i = masked.indexOf("\n"); i !== -1 && i < m.index; i = masked.indexOf("\n", i + 1)) at++;
      imports.push({ from, name, line: at });
    }
  }
  if (exports.length === 0 && reexports.length === 0 && COMMONJS.test(masked)) commonjs = true;
  return record();
}

// ---------------------------------------------------------------------------------------------------------------
// Manifests
// ---------------------------------------------------------------------------------------------------------------

const DEPENDENCY_FIELDS = ["dependencies", "devDependencies", "peerDependencies", "optionalDependencies"] as const;

export interface PackageManifest {
  readonly path: string;
  readonly name?: string;
  readonly version?: string;
  readonly private: boolean;
  /** Files each entry point may be served from, as written: `{ ".": ["./dist/index.js"] }`. */
  readonly entries: Readonly<Record<string, readonly string[]>>;
  /** Declared ranges by the name imports use, as written (`^1.2.0`, `workspace:*`, `npm:other@1`). */
  readonly dependencies: Readonly<Record<string, string>>;
}

const DEFAULT_ENTRY = "./index.js";
const PACKAGE_NAME = /^(?:@[a-z0-9~_-][a-z0-9._~-]*\/)?[a-z0-9~_-][a-z0-9._~-]*$/i;

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function targets(value: unknown): string[] {
  if (typeof value === "string") return [value];
  if (Array.isArray(value)) return value.flatMap(targets);
  return isObject(value) ? Object.values(value).flatMap(targets) : [];
}

/** A `package.json`, or `null` when it is not a JSON object. */
export function parsePackageManifest(text: string, path: string): PackageManifest | null {
  let json: unknown;
  try {
    json = JSON.parse(text.replace(/^\uFEFF/, ""));
  } catch {
    return null;
  }
  if (!isObject(json)) return null;
  // What npm publishes: these replace the top-level fields.
  const published = { ...json, ...(isObject(json.publishConfig) ? json.publishConfig : {}) } as Record<string, unknown>;
  const entries: Record<string, string[]> = {};
  if (published.exports !== undefined && published.exports !== null) {
    const map = isObject(published.exports) && Object.keys(published.exports).some((key) => key.startsWith(".")) ? published.exports : { ".": published.exports };
    for (const [subpath, value] of Object.entries(map)) entries[subpath] = [...new Set(targets(value))];
  } else {
    const main = [json.types, json.typings, published.module, published.main].filter((t): t is string => typeof t === "string");
    entries["."] = [...new Set(main.length > 0 ? main : [DEFAULT_ENTRY])];
  }
  const dependencies: Record<string, string> = {};
  for (const field of DEPENDENCY_FIELDS) {
    const section = json[field];
    if (!isObject(section)) continue;
    for (const [name, spec] of Object.entries(section)) {
      if (typeof spec === "string" && PACKAGE_NAME.test(name)) dependencies[name] ??= withoutCredentials(spec);
    }
  }
  return {
    path,
    ...(typeof json.name === "string" && PACKAGE_NAME.test(json.name) ? { name: json.name } : {}),
    ...(typeof json.version === "string" ? { version: json.version.slice(0, 100) } : {}),
    private: json.private === true,
    entries,
    dependencies,
  };
}

/** `git+https://token@host/repo` can carry a credential. */
function withoutCredentials(spec: string): string {
  return spec.replace(/(:\/\/)[^/@\s]*@/, "$1").replace(/[?&][^#]*/, "").slice(0, 200);
}

/** `@scope/pkg/sub/path` → package and entry point. `null` for relative, aliased (`@/x`, `#x`) and built-in modules. */
export function splitSpecifier(specifier: string): { name: string; subpath: string } | null {
  const m = /^((?:@[^/]+\/)?[^/]+)(\/.+)?$/.exec(specifier);
  if (!m?.[1] || specifier.startsWith(".") || !PACKAGE_NAME.test(m[1]) || m[1] === "~") return null;
  return { name: m[1], subpath: m[2] ? `.${m[2]}` : "." };
}

// ---------------------------------------------------------------------------------------------------------------
// Index
// ---------------------------------------------------------------------------------------------------------------

export interface PublicName {
  readonly name: string;
  /** Where it is declared, or the last file it could be followed to. */
  readonly path: string;
  readonly line: number;
}

export interface PublicEntry {
  /** `.`, `./react`. */
  readonly subpath: string;
  /** Source file it was read from. Absent: no source was found for it, and `names` is empty. */
  readonly path?: string;
  readonly names: readonly PublicName[];
  /** There may be names beyond the listed ones. */
  readonly partial: boolean;
}

export interface PublicPackage {
  readonly name: string;
  readonly version?: string;
  readonly manifest: string;
  readonly entries: readonly PublicEntry[];
}

export interface PackageUse {
  readonly package: string;
  readonly subpath: string;
  /** `*`: the package is loaded, without telling which names are used. */
  readonly name: string;
  readonly local?: string;
  readonly path: string;
  readonly line: number;
}

export interface PackageIndex {
  readonly version: typeof PACKAGE_INDEX_VERSION;
  /** Commit it was read at. */
  readonly sha: string;
  /** Present when the repository is indexed as a producer. */
  readonly packages?: readonly PublicPackage[];
  /** Present when it is indexed as a consumer. */
  readonly uses?: readonly PackageUse[];
  readonly manifests?: readonly { readonly path: string; readonly dependencies: Readonly<Record<string, string>> }[];
  /** Modules loaded by a computed name. */
  readonly unresolved?: readonly { readonly path: string; readonly line: number }[];
}

export interface PackageIndexInput {
  readonly sha: string;
  readonly modules: readonly ModuleRecord[];
  readonly manifests: readonly PackageManifest[];
  readonly exports: boolean;
  readonly imports: boolean;
}

const dirOf = (path: string) => path.slice(0, path.lastIndexOf("/") + 1);
const BUILT_EXTENSION = /(?:\.d)?\.[cm]?[jt]sx?$/;
const SOURCE_EXTENSIONS = [".ts", ".tsx", ".mts", ".cts", ".js", ".jsx", ".mjs", ".cjs"];
/** `lib/index`, `./lib`, `.`: Node and TypeScript add the extension, or read the folder's `index`. */
const hasNoExtension = (target: string) => !/[^./][^/]*\.[^/]*$/.test(target);

/** The source behind a published file: itself, or its counterpart under `src/` or the package root. */
function sourceOf(dir: string, target: string, files: ReadonlySet<string>): string | undefined {
  const file = target.replace(/^\.?\//, "");
  if (file.includes("*")) return undefined;
  if (!BUILT_EXTENSION.test(file)) {
    if (!hasNoExtension(target)) return undefined;
    const bare = file.replace(/^\.$|\/+$/, "");
    const inFolder = bare ? `${bare}/index` : "index";
    const ext = [...SOURCE_EXTENSIONS, ".d.ts"];
    const own = [...(bare ? [bare] : []), inFolder].flatMap((stem) => ext.map((e) => dir + stem + e)).find((path) => files.has(path));
    return own ?? (bare ? sourceOf(dir, `${bare}.js`, files) : undefined) ?? sourceOf(dir, `${inFolder}.js`, files);
  }
  if (files.has(dir + file)) return dir + file;
  const parts = file.replace(BUILT_EXTENSION, "").split("/");
  const stems = [parts.join("/")];
  // `dist/index`, `dist/esm/index`: the build folder and at most one format folder.
  for (const cut of [1, 2]) if (parts.length > cut) stems.push(`src/${parts.slice(cut).join("/")}`, parts.slice(cut).join("/"));
  for (const stem of stems) {
    for (const ext of SOURCE_EXTENSIONS) if (files.has(dir + stem + ext)) return dir + stem + ext;
  }
  return undefined;
}

/** Builds the index of one repository from its parsed files. */
export function buildPackageIndex(input: PackageIndexInput): PackageIndex {
  const order = <T extends { path: string }>(a: T, b: T) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0);
  const modules = [...input.modules].sort(order);
  const manifests = [...input.manifests].sort(order);
  return {
    version: PACKAGE_INDEX_VERSION,
    sha: input.sha,
    ...(input.exports ? { packages: publicPackages(modules, manifests) } : {}),
    ...(input.imports ? {
      uses: modules.flatMap(packageUses),
      manifests: manifests.filter((m) => Object.keys(m.dependencies).length > 0).map(({ path, dependencies }) => ({ path, dependencies })),
      unresolved: modules.flatMap(({ path, unresolved }) => unresolved.map((line) => ({ path, line }))),
    } : {}),
  };
}

function packageUses(module: ModuleRecord): PackageUse[] {
  // A re-export needs the name as much as an import does.
  const reexported = module.reexports.map(({ from, name, line }): ModuleImport => ({ from, name, line }));
  return [...module.imports, ...reexported].sort((a, b) => a.line - b.line).flatMap(({ from, name, local, line }) => {
    const target = splitSpecifier(from);
    return target ? [{ package: target.name, subpath: target.subpath, name, ...(local !== undefined ? { local } : {}), path: module.path, line }] : [];
  });
}

function publicPackages(modules: readonly ModuleRecord[], manifests: readonly PackageManifest[]): PublicPackage[] {
  const byPath = new Map(modules.map((m) => [m.path, m]));
  const files = new Set(byPath.keys());
  const byName = new Map(manifests.flatMap((m) => (m.name ? [[m.name, m] as const] : [])));

  const entryFile = (manifest: PackageManifest, subpath: string): string | undefined => {
    for (const target of manifest.entries[subpath] ?? []) {
      const path = sourceOf(dirOf(manifest.path), target, files);
      if (path) return path;
    }
    return undefined;
  };
  const follow = (path: string, specifier: string): string | undefined => {
    const target = splitSpecifier(specifier);
    if (!target) return resolveJsModule(path, specifier, files)[0];
    const manifest = byName.get(target.name);
    return manifest ? entryFile(manifest, target.subpath) : undefined;
  };

  /** Where `name` of a module is declared, through its re-exports. */
  const locate = (path: string, name: string, seen: Set<string>): { path: string; line: number } | undefined => {
    const key = `${path}\0${name}`;
    const module = byPath.get(path);
    if (!module || seen.has(key)) return undefined;
    seen.add(key);
    const own = module.exports.find((e) => e.name === name);
    if (own) return { path, line: own.line };
    const named = module.reexports.find((r) => r.as === name && r.name !== "*");
    if (named) {
      const next = follow(path, named.from);
      return (next && locate(next, named.name, seen)) || { path, line: named.line };
    }
    if (name === "default") return undefined;
    for (const star of module.reexports) {
      const next = star.name === "*" ? follow(path, star.from) : undefined;
      const found = next && locate(next, name, seen);
      if (found) return found;
    }
    return undefined;
  };

  const namesOf = (entry: string): { names: PublicName[]; partial: boolean } => {
    const names = new Set<string>();
    const seen = new Set<string>();
    let partial = false;
    const visit = (path: string, root: boolean) => {
      const module = byPath.get(path);
      if (!module) {
        partial = true;
        return;
      }
      if (seen.has(path)) return;
      seen.add(path);
      if (module.commonjs) partial = true;
      for (const { name } of module.exports) if (root || name !== "default") names.add(name);
      for (const { name, as, from } of module.reexports) {
        if (name !== "*") {
          if (root || as !== "default") names.add(as);
          continue;
        }
        const next = follow(path, from);
        if (next) visit(next, false);
        else partial = true;
      }
    };
    visit(entry, true);
    return { names: [...names].sort().map((name) => ({ name, ...(locate(entry, name, new Set()) ?? { path: entry, line: 1 }) })), partial };
  };

  return manifests.flatMap((manifest): PublicPackage[] => {
    if (!manifest.name || manifest.private) return [];
    const entries = Object.keys(manifest.entries).flatMap((subpath): PublicEntry[] => {
      const served = manifest.entries[subpath] ?? [];
      const path = subpath.includes("*") ? undefined : entryFile(manifest, subpath);
      // Data (`./package.json`, `./LICENSE`, styles) and blocked entry points (`null`) export no names.
      if (!path && !served.some((t) => BUILT_EXTENSION.test(t) || t.includes("*") || (subpath === "." && hasNoExtension(t)))) return [];
      // Node's default for a manifest that declares no entry point: an app or a folder of scripts, not a library.
      if (!path && served.length === 1 && served[0] === DEFAULT_ENTRY) return [];
      return [path ? { subpath, path, ...namesOf(path) } : { subpath, names: [], partial: true }];
    });
    return entries.length > 0
      ? [{ name: manifest.name, ...(manifest.version !== undefined ? { version: manifest.version } : {}), manifest: manifest.path, entries }]
      : [];
  });
}

// ---------------------------------------------------------------------------------------------------------------
// What a change takes away
// ---------------------------------------------------------------------------------------------------------------

/** Something importable before a change that is not after it. Its place is the one it had before. */
export interface PackageBreak {
  readonly kind: "package" | "entry" | "name";
  readonly package: string;
  /** Absent when the whole package is gone. */
  readonly subpath?: string;
  /** Only for `name`. */
  readonly name?: string;
  /** `false`: it may still be there, somewhere that cannot be read (a wildcard, CommonJS, another package's names). */
  readonly certain: boolean;
  readonly path: string;
  readonly line: number;
}

/** What `before` offers and `after` no longer does. `unread`: files of `after` that could not be read. */
export function packageBreaks(before: readonly PublicPackage[], after: readonly PublicPackage[], unread: readonly string[] = []): PackageBreak[] {
  const packages = new Map(after.map((p) => [p.name, p]));
  return before.flatMap((old): PackageBreak[] => {
    const gone = { package: old.name, path: old.manifest, line: 1 };
    const now = packages.get(old.name);
    if (!now) return [{ kind: "package", ...gone, certain: !unread.includes(old.manifest) }];
    const entries = new Map(now.entries.map((e) => [e.subpath, e]));
    const wildcards = now.entries.filter((e) => e.subpath.includes("*")).map((e) => e.subpath.split("*", 2));
    return old.entries.flatMap((entry): PackageBreak[] => {
      const { subpath } = entry;
      // No import names a wildcard itself.
      if (subpath.includes("*")) return [];
      const current = entries.get(subpath);
      if (!current) {
        const covered = wildcards.some(([head = "", tail = ""]) =>
          subpath.length >= head.length + tail.length && subpath.startsWith(head) && subpath.endsWith(tail));
        return [{ kind: "entry", ...gone, subpath, certain: !covered }];
      }
      // Its source was known and no longer is: one doubt, not one per name.
      if (current.path === undefined) return entry.path === undefined ? [] : [{ kind: "entry", ...gone, subpath, certain: false }];
      const names = new Set(current.names.map((n) => n.name));
      return entry.names.filter(({ name }) => !names.has(name)).map(({ name, path, line }) => ({
        kind: "name" as const, package: old.name, subpath, name, certain: !current.partial, path, line,
      }));
    });
  });
}

export interface BrokenUse {
  readonly path: string;
  readonly line: number;
  /** The range declared for the package, as written. */
  readonly range: string;
}

const LOCAL_SPEC = /^(?:workspace|file|link|portal):/;
const ALIAS_SPEC = /^npm:((?:@[^/@]+\/)?[^/@]+)(?:@(.+))?$/;

/**
 * The uses in another repository of each break, in the same order, one per line of code. A use counts only when a
 * `package.json` of its folder or one above declares the package from elsewhere: a copy in the same workspace is not
 * the package that changed. A use without visible names (`*`) is hit by a lost package or entry point, never by a name.
 */
export function usesOfBreaks(breaks: readonly PackageBreak[], consumer: PackageIndex): BrokenUse[][] {
  // Nearest first.
  const manifests = (consumer.manifests ?? []).map((m) => ({ dir: dirOf(m.path), dependencies: m.dependencies }))
    .sort((a, b) => b.dir.length - a.dir.length);
  const own = new Set((consumer.packages ?? []).map((p) => p.name));
  const uses = new Map<string, (PackageUse & { range: string })[]>();
  for (const use of consumer.uses ?? []) {
    const spec = manifests.find((m) => use.path.startsWith(m.dir) && Object.hasOwn(m.dependencies, use.package))?.dependencies[use.package];
    if (spec === undefined || LOCAL_SPEC.test(spec)) continue;
    const alias = ALIAS_SPEC.exec(spec);
    const name = alias?.[1] ?? use.package;
    if (own.has(name)) continue;
    const list = uses.get(name);
    const found = { ...use, range: alias ? (alias[2] ?? "*") : spec };
    if (list) list.push(found);
    else uses.set(name, [found]);
  }
  return breaks.map((broken) => {
    const hits = new Map<string, BrokenUse>();
    for (const { path, line, range, subpath, name } of uses.get(broken.package) ?? []) {
      if (broken.kind !== "package" && subpath !== broken.subpath) continue;
      if (broken.kind === "name" && name !== broken.name) continue;
      hits.set(`${path}:${line}`, { path, line, range });
    }
    return [...hits.values()];
  });
}
