import {
  buildPackageIndex,
  parseModule,
  parsePackageManifest,
  type ModuleRecord,
  type PackageIndex,
  type PackageManifest,
} from "@freecorps/prunae-core";
import { ArchiveError, readArchive } from "./tar.ts";

const MAX_FILE_BYTES = 1024 * 1024;
const MAX_ARCHIVE_BYTES = 1024 * 1024 * 1024;
const MAX_FILES = 20_000;

const SOURCE = /\.[cm]?[jt]sx?$/;
const MANIFEST = /(?:^|\/)package\.json$/;
/** Other people's code. A committed `dist/` stays: it can be the only thing an entry point names. */
const VENDORED = /(?:^|\/)(?:node_modules|vendor|third_party)\/|\.min\.[cm]?js$/;

/** Whether a file counts for the index. */
export const isIndexed = (path: string): boolean => !VENDORED.test(path) && (SOURCE.test(path) || MANIFEST.test(path));

/** The index as stored in R2. */
export interface StoredIndex extends PackageIndex {
  /** Files left out: too large, or not readable. */
  skipped: string[];
}

export interface IndexCounts {
  files: number;
  packages: number;
  names: number;
  uses: number;
  skipped: number;
}

/** Reads a repository's source archive into its package index. */
export async function indexArchive(
  archive: ReadableStream<Uint8Array>,
  options: { sha: string; exports: boolean; imports: boolean; maxFiles?: number },
): Promise<{ index: StoredIndex; counts: IndexCounts }> {
  const modules: ModuleRecord[] = [];
  const manifests: PackageManifest[] = [];
  const skipped: string[] = [];
  const decoder = new TextDecoder("utf-8", { fatal: true, ignoreBOM: false });
  let files = 0;
  for await (const { path, bytes } of readArchive(archive, { want: isIndexed, maxFileBytes: MAX_FILE_BYTES, maxTotalBytes: MAX_ARCHIVE_BYTES })) {
    if (++files > (options.maxFiles ?? MAX_FILES)) throw new ArchiveError("too_large", "the repository has too many files to index");
    let source: string | null = null;
    try {
      source = bytes && decoder.decode(bytes);
    } catch {
      // Not UTF-8.
    }
    const manifest = source !== null && MANIFEST.test(path) ? parsePackageManifest(source, path) : null;
    const module = source !== null && !MANIFEST.test(path) ? parseModule(source, path) : null;
    if (manifest) manifests.push(manifest);
    // Copied: a name cut out of the source would keep the whole source in memory (V8 slices share their parent).
    else if (module) modules.push(JSON.parse(JSON.stringify(module)) as ModuleRecord);
    else skipped.push(path);
  }
  const index = buildPackageIndex({ sha: options.sha, modules, manifests, exports: options.exports, imports: options.imports });
  return {
    index: { ...index, skipped: skipped.sort() },
    counts: {
      files,
      packages: index.packages?.length ?? 0,
      names: (index.packages ?? []).reduce((sum, p) => sum + p.entries.reduce((n, e) => n + e.names.length, 0), 0),
      uses: index.uses?.length ?? 0,
      skipped: skipped.length,
    },
  };
}
