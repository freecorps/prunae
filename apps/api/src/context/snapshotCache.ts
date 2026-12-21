import { detectLanguage, extractSymbols, SYMBOL_KINDS, type SourceSymbol } from "@freecorps/prunae-core";
import type { GitHubClient } from "../github/client.ts";

/**
 * R2-backed, per-commit snapshot cache for repository trees and file contents.
 *
 * Keys are content-addressed by commit SHA, so entries never go stale:
 *
 * - `snapshots/<owner>/<repo>/<sha>/_tree.json` — the recursive tree (blob paths and sizes).
 * - `snapshots/<owner>/<repo>/<sha>/files/<encodedPath>` — one object per file. Text files store their UTF-8 body;
 *   misses (404, binary, oversized, not a regular file) store an empty body whose `customMetadata.kind` says why, so a
 *   negative answer is cached exactly like a positive one and GitHub is asked about each `(sha, path)` at most once.
 *
 * Concurrent reads of the same key share one in-flight promise, and resolved entries are memoized for the lifetime of
 * the cache instance, so a single review never re-reads R2 for a file it already has.
 */

/** The subset of `GitHubClient` the cache needs (a real client in production, a stub in tests). */
export type SnapshotSource = Pick<GitHubClient, "getFileContent" | "getRepoTree">;

export type SnapshotMissKind = "missing" | "binary" | "too_large" | "not_file";

export type SnapshotFile =
  | { kind: "text"; path: string; text: string; sha?: string; size: number }
  | { kind: SnapshotMissKind; path: string };

export interface SnapshotTreeEntry {
  path: string;
  size: number | null;
}

export interface SnapshotTree {
  sha: string;
  truncated: boolean;
  /** Blob (file) entries only, sorted by path. */
  files: SnapshotTreeEntry[];
}

export interface SnapshotCacheStats {
  /** Served from this instance's memory (including joins onto an in-flight read). */
  memoryHits: number;
  /** Served from R2. */
  r2Hits: number;
  /** GitHub API reads (each `getFileContent`/`getRepoTree` call). */
  githubFetches: number;
  r2Writes: number;
  /** R2 writes that failed; the value was still returned. */
  r2WriteErrors: number;
}

export interface SnapshotCacheOptions {
  bucket: R2Bucket;
  github: SnapshotSource;
  owner: string;
  repo: string;
  /** Key prefix. Default `snapshots`. */
  prefix?: string;
}

// Bump when the extractor or serialized SourceSymbol changes. Avoid R2 round trips for cheap, small inputs.
const SYMBOL_VERSION = "v1";
const MIN_SYMBOL_CHARS = 32 * 1024;

function validSymbols(rows: unknown): rows is SourceSymbol[] {
  return Array.isArray(rows) && rows.every(s =>
    s && typeof s.name === "string" && SYMBOL_KINDS.includes(s.kind) && typeof s.signature === "string" &&
    Number.isInteger(s.startLine) && s.startLine > 0 && Number.isInteger(s.endLine) && s.endLine >= s.startLine &&
    Number.isInteger(s.depth) && s.depth >= 0 && (s.parent === undefined || typeof s.parent === "string"),
  );
}

const SHA_RE = /^[0-9a-f]{7,64}$/i;

function keySegment(value: string): string {
  return encodeURIComponent(value);
}

export class SnapshotCache {
  readonly owner: string;
  readonly repo: string;
  readonly #bucket: R2Bucket;
  readonly #github: SnapshotSource;
  readonly #prefix: string;
  readonly #files = new Map<string, Promise<SnapshotFile>>();
  readonly #symbols = new Map<string, Promise<SourceSymbol[]>>();
  readonly #trees = new Map<string, Promise<SnapshotTree>>();
  readonly #stats: SnapshotCacheStats = { memoryHits: 0, r2Hits: 0, githubFetches: 0, r2Writes: 0, r2WriteErrors: 0 };

  constructor(options: SnapshotCacheOptions) {
    this.owner = options.owner;
    this.repo = options.repo;
    this.#bucket = options.bucket;
    this.#github = options.github;
    this.#prefix = (options.prefix ?? "snapshots").replace(/\/+$/, "");
  }

  /** A copy of the running counters. */
  stats(): SnapshotCacheStats {
    return { ...this.#stats };
  }

  #base(sha: string): string {
    if (!SHA_RE.test(sha)) throw new RangeError(`snapshot cache needs an immutable commit SHA, got "${sha}"`);
    return `${this.#prefix}/${keySegment(this.owner)}/${keySegment(this.repo)}/${sha.toLowerCase()}`;
  }

  treeKey(sha: string): string {
    return `${this.#base(sha)}/_tree.json`;
  }

  fileKey(sha: string, path: string): string {
    return `${this.#base(sha)}/files/${keySegment(path.replace(/^\/+/, ""))}`;
  }

  async #put(key: string, body: string, metadata: Record<string, string>): Promise<void> {
    try {
      await this.#bucket.put(key, body, {
        httpMetadata: { contentType: key.endsWith(".json") ? "application/json" : "text/plain; charset=utf-8" },
        customMetadata: metadata,
      });
      this.#stats.r2Writes += 1;
    } catch {
      this.#stats.r2WriteErrors += 1;
    }
  }

  #memo<T>(map: Map<string, Promise<T>>, key: string, load: () => Promise<T>): Promise<T> {
    const existing = map.get(key);
    if (existing) {
      this.#stats.memoryHits += 1;
      return existing;
    }
    const pending = load();
    map.set(key, pending);
    // Errors (rate limits, network) are never cached: the next caller retries.
    pending.catch(() => {
      if (map.get(key) === pending) map.delete(key);
    });
    return pending;
  }

  /** Recursive tree at `sha` (blobs only). */
  getTree(sha: string): Promise<SnapshotTree> {
    const key = this.treeKey(sha);
    return this.#memo(this.#trees, key, async () => {
      const cached = await this.#bucket.get(key);
      if (cached) {
        this.#stats.r2Hits += 1;
        return (await cached.json()) as SnapshotTree;
      }
      this.#stats.githubFetches += 1;
      const tree = await this.#github.getRepoTree(this.owner, this.repo, sha, true);
      const snapshot: SnapshotTree = {
        sha: tree.sha,
        truncated: tree.truncated,
        files: tree.entries
          .filter((e) => e.type === "blob")
          .map((e) => ({ path: e.path, size: e.size }))
          .sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0)),
      };
      await this.#put(key, JSON.stringify(snapshot), { kind: "tree", truncated: String(snapshot.truncated) });
      return snapshot;
    });
  }

  /** A file at `sha`. Misses are returned (and cached) as `{ kind: "missing" | "binary" | "too_large" | "not_file" }`. */
  getFile(sha: string, path: string): Promise<SnapshotFile> {
    const key = this.fileKey(sha, path);
    return this.#memo(this.#files, key, async () => {
      const cached = await this.#bucket.get(key);
      if (cached) {
        this.#stats.r2Hits += 1;
        const meta = cached.customMetadata ?? {};
        const kind = meta.kind ?? "text";
        if (kind !== "text") {
          await cached.arrayBuffer();
          return { kind: kind as SnapshotMissKind, path };
        }
        const file: SnapshotFile = { kind: "text", path, text: await cached.text(), size: Number(meta.size ?? cached.size) };
        if (meta.sha) file.sha = meta.sha;
        return file;
      }

      this.#stats.githubFetches += 1;
      const content = await this.#github.getFileContent(this.owner, this.repo, path, sha);
      let file: SnapshotFile;
      if (content === null) file = { kind: "missing", path };
      else if (content.kind === "text") file = { kind: "text", path, text: content.text, sha: content.sha, size: content.size };
      else file = { kind: content.kind, path };

      if (file.kind === "text") await this.#put(key, file.text, { kind: "text", sha: file.sha ?? "", size: String(file.size) });
      else await this.#put(key, "", { kind: file.kind });
      return file;
    });
  }

  /** UTF-8 text of a file at `sha`, or `null` for any miss. */
  async getText(sha: string, path: string): Promise<string | null> {
    const file = await this.getFile(sha, path);
    return file.kind === "text" ? file.text : null;
  }

  /** Share analysis across commits and renames within the same repository and language. */
  async getSymbols(path: string, text: string): Promise<SourceSymbol[]> {
    const language = detectLanguage(path);
    if (language === "unknown") return [];
    if (text.length < MIN_SYMBOL_CHARS) return extractSymbols(text, path, language);
    const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text));
    const hash = Array.from(new Uint8Array(digest), byte => byte.toString(16).padStart(2, "0")).join("");
    const key = `${this.#prefix}/${keySegment(this.owner)}/${keySegment(this.repo)}/symbols/${SYMBOL_VERSION}/${language}/${hash}.json`;
    return this.#memo(this.#symbols, key, async () => {
      try {
        const cached = await this.#bucket.get(key);
        if (cached) {
          const rows: unknown = await cached.json();
          if (validSymbols(rows)) {
            this.#stats.r2Hits++;
            return rows;
          }
        }
      } catch {
        // A missing, corrupt or unavailable derived object must never remove evidence.
      }
      const rows = extractSymbols(text, path, language);
      await this.#put(key, JSON.stringify(rows), { kind: "symbols" });
      return rows;
    });
  }

  /** Reads several files concurrently, preserving input order. */
  getFiles(sha: string, paths: readonly string[]): Promise<SnapshotFile[]> {
    return Promise.all(paths.map((p) => this.getFile(sha, p)));
  }
}

export function createSnapshotCache(options: SnapshotCacheOptions): SnapshotCache {
  return new SnapshotCache(options);
}
