/** Disk layout of the eval. Node/Bun only: never imported by the Worker. */
import { mkdirSync, readdirSync, readFileSync, writeFileSync, existsSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { gunzipSync, gzipSync } from "node:zlib";
import type { EvalFixture, LabelFile } from "./types.ts";

export const EVAL_DIR = resolve(dirname(fileURLToPath(import.meta.url)), "..");
export const LABELS_DIR = join(EVAL_DIR, "labels");
export const FIXTURES_DIR = join(EVAL_DIR, "fixtures");
/** Defects planted on purpose, apart from the real pull requests: `run --fixtures` picks them. */
export const PLANTED_DIR = join(EVAL_DIR, "planted");
export const RESULTS_DIR = join(EVAL_DIR, "results");
export const CACHE_DIR = join(EVAL_DIR, ".cache");

export function readJson<T>(path: string): T {
  return JSON.parse(readFileSync(path, "utf8")) as T;
}

export function writeJson(path: string, value: unknown): void {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, JSON.stringify(value, null, 2) + "\n");
}

export function fixtureFileName(id: string): string {
  return `${id.replace("#", "-")}.json.gz`;
}

/** Gzip with a zero mtime so rebuilding identical input yields identical bytes. */
export function writeFixture(dir: string, fixture: EvalFixture): string {
  mkdirSync(dir, { recursive: true });
  const path = join(dir, fixtureFileName(fixture.id));
  writeFileSync(path, gzipSync(Buffer.from(JSON.stringify(fixture)), { level: 9 }));
  return path;
}

export function readFixture(path: string): EvalFixture {
  return JSON.parse(gunzipSync(readFileSync(path)).toString("utf8")) as EvalFixture;
}

/** Every fixture in `dir`, ordered by repository then PR number. */
export function loadFixtures(dir = FIXTURES_DIR): EvalFixture[] {
  if (!existsSync(dir)) return [];
  return readdirSync(dir)
    .filter((f) => f.endsWith(".json.gz"))
    .map((f) => readFixture(join(dir, f)))
    .sort((a, b) => a.repo.localeCompare(b.repo) || a.bundle.prNumber - b.bundle.prNumber);
}

export function loadLabelFiles(dir = LABELS_DIR): { path: string; file: LabelFile }[] {
  if (!existsSync(dir)) return [];
  return readdirSync(dir)
    .filter((f) => f.endsWith(".json"))
    .sort()
    .map((f) => ({ path: join(dir, f), file: readJson<LabelFile>(join(dir, f)) }));
}
