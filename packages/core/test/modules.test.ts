import { describe, expect, it } from "vitest";
import { buildPackageIndex, packageBreaks, parseModule, parsePackageManifest, splitSpecifier, usesOfBreaks, type PackageManifest } from "../src/index.ts";

const read = (source: string, path = "src/a.ts") => parseModule(source, path)!;
const uses = (source: string, path?: string) => read(source, path).imports.map((i) => [i.from, i.name, i.local, i.line]);
const names = (source: string) => read(source).exports.map((e) => e.name);

function index(files: Record<string, string | object>, roles = { exports: true, imports: true }) {
  const manifests: PackageManifest[] = [];
  const modules = [];
  for (const [path, body] of Object.entries(files)) {
    if (path.endsWith("package.json")) manifests.push(parsePackageManifest(JSON.stringify(body), path)!);
    else modules.push(parseModule(body as string, path)!);
  }
  return buildPackageIndex({ sha: "a".repeat(40), modules, manifests, ...roles });
}
const offered = (files: Record<string, string | object>) =>
  index(files).packages!.flatMap((p) => p.entries.map((e) => [e.subpath, e.names.map((n) => n.name), e.partial]));

describe("imports of a module", () => {
  it("reads every form, with the name in the other module and the local one", () => {
    expect(uses([
      'import def, { a, type B as C, default as D } from "pkg";',
      "import {",
      "  one, // , ghost",
      '} from "pkg/sub";',
      'import type { T } from "types";',
      'import type from "odd";',
      'import "side";',
      'const lazy = await import("lazy");',
      'const old = require("old");',
      'type X = import("inline").Name;',
      'import("p").then(use);',
    ].join("\n"))).toEqual([
      ["pkg", "default", "def", 1], ["pkg", "a", "a", 1], ["pkg", "B", "C", 1], ["pkg", "default", "D", 1],
      ["pkg/sub", "one", "one", 2], ["types", "T", "T", 5], ["odd", "default", "type", 6], ["side", "*", undefined, 7],
      ["lazy", "*", undefined, 8], ["old", "*", undefined, 9], ["inline", "Name", undefined, 10], ["p", "*", undefined, 11],
    ]);
  });

  it("reads minified code, which has no spaces", () => {
    expect(uses('import{a,b as c}from"p";import*as n from"q";import d,{e}from"r";import"s";n.f();', "dist/a.js")).toEqual([
      ["p", "a", "a", 1], ["p", "b", "c", 1], ["q", "*", "n", 1], ["r", "default", "d", 1], ["r", "e", "e", 1], ["s", "*", undefined, 1], ["q", "f", undefined, 1],
    ]);
    expect(uses('import type{T}from"p";\nimport type D,{U}from"q";\nimport type,{V}from"r";\nimport type from"s";'))
      .toEqual([["p", "T", "T", 1], ["q", "default", "D", 2], ["q", "U", "U", 2], ["r", "default", "type", 3], ["r", "V", "V", 3], ["s", "default", "type", 4]]);
    const { exports, reexports } = read('const x=1;export{x,x as y};export*from"a";export*as z from"b";export{q}from"c";export default{};', "dist/a.js");
    expect(exports.map((e) => e.name)).toEqual(["x", "y", "z", "default"]);
    expect(reexports.map((r) => [r.from, r.name, r.as])).toEqual([["a", "*", "*"], ["c", "q", "q"]]);
  });

  it("lists the names read off a namespace, once each", () => {
    expect(uses('import * as E from "pkg";\nE.one();\nE.one();\nfoo.E.two;\nE.three;')).toEqual([
      ["pkg", "*", "E", 1], ["pkg", "one", undefined, 2], ["pkg", "three", undefined, 5],
    ]);
  });

  it("ignores comments, strings, properties and other people's methods", () => {
    expect(read('// import { a } from "x";\nconst s = `import { a } from "x"`;\nconst o = { import: 1, export: 2 };\no.import("y");\nimport.meta.url;')).toMatchObject({ imports: [], exports: [], unresolved: [] });
  });

  it("reports modules loaded by a computed name", () => {
    expect(read("const a = await import(path);\nrequire(`./${b}`);").unresolved).toEqual([1, 2]);
  });
});

describe("exports of a module", () => {
  it("reads declarations, lists and defaults", () => {
    expect(names([
      "export const a = 1;", "export async function* b() {}", "export abstract class C {}", "export interface D {}", "export type E<T> = T;",
      "export const enum F {}", "export declare function g(): void;", "export const { h, i: j, ...k } = x;", "export const [l, m = 2] = y;",
      "const n = 1; export { n, n as o, type D as P };", "export default class {}", 'export * as q from "z";',
    ].join("\n"))).toEqual(["a", "b", "C", "D", "E", "F", "g", "h", "j", "k", "l", "m", "n", "o", "P", "default", "q"]);
  });

  it("leaves out what a nested block exports, and keeps going after unbalanced JSX text", () => {
    expect(names("declare module 'x' {\n  export const hidden: 1;\n}\nnamespace N { export const inner = 1 }\nexport const seen = 1;")).toEqual(["seen"]);
    expect(parseModule("const a = <p>Don't {x ? (\n  <b/>) : null}</p>;\nexport const seen = 1;", "a.tsx")!.exports).toMatchObject([{ name: "seen", line: 3 }]);
  });
});

describe("manifests", () => {
  it("prefers what npm publishes and drops credentials from specs", () => {
    const manifest = parsePackageManifest(JSON.stringify({
      name: "@acme/ui", version: "1.2.3", exports: "./src/index.ts", publishConfig: { exports: { ".": { types: "./dist/index.d.ts", default: "./dist/index.js" } } },
      dependencies: { a: "^1.0.0", b: "git+https://user:s3cret@host.dev/b.git?token=s3cret#v1" }, devDependencies: { a: "2" },
    }), "package.json")!;
    expect(manifest.entries).toEqual({ ".": ["./dist/index.d.ts", "./dist/index.js"] });
    expect(manifest.dependencies).toEqual({ a: "^1.0.0", b: "git+https://host.dev/b.git#v1" });
    expect(parsePackageManifest("{", "package.json")).toBeNull();
    expect(parsePackageManifest("[]", "package.json")).toBeNull();
  });

  it("tells packages from relative paths, aliases and built-ins", () => {
    expect(splitSpecifier("@acme/ui/react/x")).toEqual({ name: "@acme/ui", subpath: "./react/x" });
    expect(splitSpecifier("react")).toEqual({ name: "react", subpath: "." });
    for (const other of ["./a", "../a", "@/lib/a", "~/a", "#a", "node:fs", "cloudflare:test", "/a", "@acme"]) expect(splitSpecifier(other), other).toBeNull();
  });
});

describe("package index", () => {
  it("follows re-exports to where a name is declared, across packages of the repository", () => {
    const { packages } = index({
      "packages/ui/package.json": { name: "@acme/ui", version: "2.0.0", exports: { ".": { default: "./dist/index.js" }, "./react": "./dist/esm/react.js", "./package.json": "./package.json", "./internal": null } },
      "packages/ui/src/index.ts": 'export * from "./button.js";\nexport { hidden as shown } from "./deep";\nexport * from "@acme/base";',
      "packages/ui/src/button.ts": 'export const Button = 1;\nexport default 1;\nexport * from "./index.js";',
      "packages/ui/src/deep/index.ts": "\nexport const hidden = 1;",
      "packages/ui/src/react.tsx": "export function useUi() {}",
      "packages/base/package.json": { name: "@acme/base", main: "./index.js" },
      "packages/base/index.js": "export const base = 1;",
    });
    expect(packages).toEqual([
      { name: "@acme/base", manifest: "packages/base/package.json", entries: [{ subpath: ".", path: "packages/base/index.js", partial: false, names: [{ name: "base", path: "packages/base/index.js", line: 1 }] }] },
      { name: "@acme/ui", version: "2.0.0", manifest: "packages/ui/package.json", entries: [
        { subpath: ".", path: "packages/ui/src/index.ts", partial: false, names: [
          { name: "Button", path: "packages/ui/src/button.ts", line: 1 }, { name: "base", path: "packages/base/index.js", line: 1 },
          { name: "shown", path: "packages/ui/src/deep/index.ts", line: 2 },
        ] },
        { subpath: "./react", path: "packages/ui/src/react.tsx", partial: false, names: [{ name: "useUi", path: "packages/ui/src/react.tsx", line: 1 }] },
      ] },
    ]);
  });

  it("finds an entry point written without its extension", () => {
    const entry = (main: string, file: string) => offered({ "p/package.json": { name: "a", main }, [`p/${file}`]: "export const x = 1;" });
    const found = [[".", ["x"], false]];
    for (const [main, file] of [["index", "index.js"], ["./lib/index", "lib/index.js"], ["lib", "lib/index.js"], ["./lib/", "lib/index.ts"], [".", "index.js"], ["./", "index.js"],
      ["dist/index", "src/index.ts"], ["dist", "src/index.ts"], ["lib/a", "lib/a.cjs"]] as const) expect(entry(main, file), main).toEqual(found);
    expect(offered({ "package.json": { name: "a", types: "index" }, "index.d.ts": "export declare const x: 1;" })).toEqual(found);
    // Not found is said, data is not an entry point.
    expect(entry("build/main", "other.js")).toEqual([[".", [], true]]);
    expect(entry("style.css", "other.js")).toEqual([]);
    expect(offered({ "package.json": { name: "a", exports: { ".": "./i.js", "./LICENSE": "./LICENSE" } }, "i.js": "export const x = 1;" })).toEqual(found);
  });

  it("says when names may be missing", () => {
    expect(offered({ "package.json": { name: "a", main: "index.js" }, "index.js": "module.exports = { x: 1 };" })).toEqual([[".", [], true]]);
    expect(offered({ "package.json": { name: "a", main: "index.js" }, "index.js": 'export * from "elsewhere";\nexport const x = 1;' })).toEqual([[".", ["x"], true]]);
    expect(offered({ "package.json": { name: "a", exports: { ".": "./dist/gone.js", "./*": "./src/*.ts" } }, "src/b.ts": "export const x = 1;" })).toEqual([[".", [], true], ["./*", [], true]]);
  });

  it("does not list private packages, apps or a role that was not asked for", () => {
    expect(offered({ "package.json": { name: "a", private: true, main: "i.js" }, "i.js": "export const x = 1;", "app/package.json": { name: "app" }, "app/main.ts": "export const y = 1;" })).toEqual([]);
    const files = { "package.json": { name: "a", main: "i.js", dependencies: { b: "^1" } }, "i.js": 'import { b } from "b";\nexport { c } from "b/sub";\nimport "./x";' };
    expect(index(files, { exports: true, imports: false })).not.toHaveProperty("uses");
    const consumer = index(files, { exports: false, imports: true });
    expect(consumer).not.toHaveProperty("packages");
    expect(consumer.uses).toEqual([
      { package: "b", subpath: ".", name: "b", local: "b", path: "i.js", line: 1 }, { package: "b", subpath: "./sub", name: "c", path: "i.js", line: 2 },
    ]);
    expect(consumer.manifests).toEqual([{ path: "package.json", dependencies: { b: "^1" } }]);
  });
});

describe("what a change takes away", () => {
  const LIB = { "package.json": { name: "@acme/lib", exports: { ".": "./src/index.ts", "./sub": "./src/sub.ts" } }, "src/index.ts": "export const a = 1;\nexport const b = 2;\nexport default 1;", "src/sub.ts": "export const c = 1;" };
  const gone = (after: Record<string, string | object>, unread?: string[], before: Record<string, string | object> = LIB) =>
    packageBreaks(index(before).packages!, index(after).packages!, unread).map((b) => [b.kind, b.subpath, b.name, b.certain, `${b.path}:${b.line}`]);

  it("finds removed names, entry points and packages, and nothing in a move or an addition", () => {
    expect(gone(LIB)).toEqual([]);
    expect(gone({ ...LIB, "src/index.ts": 'export * from "./moved";\nexport default 1;\nexport const extra = 1;', "src/moved.ts": "export const a = 1, z = 1;\nexport const b = 2;" })).toEqual([]);
    expect(gone({ ...LIB, "src/index.ts": "export const a = 1;\nexport const renamed = 2;" })).toEqual([
      ["name", ".", "b", true, "src/index.ts:2"], ["name", ".", "default", true, "src/index.ts:3"],
    ]);
    expect(gone({ ...LIB, "package.json": { name: "@acme/lib", exports: "./src/index.ts" } })).toEqual([["entry", "./sub", undefined, true, "package.json:1"]]);
    expect(gone({ ...LIB, "package.json": { name: "@acme/new", main: "./src/index.ts" } })).toEqual([["package", undefined, undefined, true, "package.json:1"]]);
  });

  it("does not claim what it cannot read", () => {
    expect(gone({ ...LIB, "src/index.ts": 'export * from "elsewhere";\nexport const a = 1;\nexport default 1;' })).toEqual([["name", ".", "b", false, "src/index.ts:2"]]);
    expect(gone({ ...LIB, "package.json": { name: "@acme/lib", exports: { ".": "./src/index.ts", "./*": "./src/*.ts" } } })).toEqual([["entry", "./sub", undefined, false, "package.json:1"]]);
    // One doubt for an entry point whose source is gone, not one per name.
    expect(gone({ "package.json": LIB["package.json"], "src/sub.ts": LIB["src/sub.ts"] })).toEqual([["entry", ".", undefined, false, "package.json:1"]]);
    expect(packageBreaks(index(LIB).packages!, [], ["package.json"])).toMatchObject([{ kind: "package", certain: false }]);
  });

  it("matches the uses of another repository that declares the package from elsewhere", () => {
    const breaks = packageBreaks(index(LIB).packages!, index({ ...LIB, "src/index.ts": "export const a = 1;\nexport default 1;", "package.json": { name: "@acme/lib", main: "./src/index.ts" } }).packages!);
    expect(breaks.map((b) => b.name ?? b.subpath)).toEqual(["b", "./sub"]);
    const consumer = index({
      "package.json": { private: true, dependencies: { "@acme/lib": "^2.0.0" } },
      "a.ts": 'import { a, b } from "@acme/lib";\nimport * as lib from "@acme/lib";\nlib.b();\nimport("@acme/lib");',
      "b.ts": 'import { c, type D } from "@acme/lib/sub";\nimport { b } from "other";',
      "alias/package.json": { dependencies: { old: "npm:@acme/lib@1" } }, "alias/x.ts": 'export { b } from "old";',
      "fork/package.json": { dependencies: { "@acme/lib": "workspace:*" } }, "fork/x.ts": 'import { b } from "@acme/lib";',
    });
    expect(usesOfBreaks(breaks, consumer)).toEqual([
      [{ path: "a.ts", line: 1, range: "^2.0.0" }, { path: "a.ts", line: 3, range: "^2.0.0" }, { path: "alias/x.ts", line: 1, range: "1" }],
      [{ path: "b.ts", line: 1, range: "^2.0.0" }],
    ]);
    // Undeclared, or published by the repository itself: not the package that changed.
    expect(usesOfBreaks(breaks, index({ "a.ts": 'import { b } from "@acme/lib";' }))).toEqual([[], []]);
    expect(usesOfBreaks(breaks, index({ ...LIB, "app/package.json": { dependencies: { "@acme/lib": "*" } }, "app/a.ts": 'import { b } from "@acme/lib";' }))).toEqual([[], []]);
  });
});
