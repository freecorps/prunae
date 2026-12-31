/**
 * Streaming reader for the source archive GitHub serves (`.tar.gz`, one top folder): one request for a whole
 * repository instead of one per file. Only the files `want` accepts are held in memory, one at a time.
 *
 * An archive that ends early throws: a cut download must never look like a smaller repository.
 */
const BLOCK = 512;

export class ArchiveError extends Error {
  readonly code: "too_large" | "invalid";
  constructor(code: ArchiveError["code"], message: string) {
    super(message);
    this.name = "ArchiveError";
    this.code = code;
  }
}

export interface ArchiveFile {
  /** Repository path, without the archive's top folder. */
  path: string;
  /** `null` when the file is over `maxFileBytes`. */
  bytes: Uint8Array | null;
}

export interface ArchiveOptions {
  want: (path: string) => boolean;
  maxFileBytes: number;
  /** Decompressed size of the whole archive. */
  maxTotalBytes: number;
}

const decoder = new TextDecoder();

function text(block: Uint8Array, start: number, length: number): string {
  const field = block.subarray(start, start + length);
  const end = field.indexOf(0);
  return decoder.decode(end === -1 ? field : field.subarray(0, end));
}

function octal(block: Uint8Array, start: number, length: number): number {
  const digits = text(block, start, length).trim();
  if (!/^[0-7]*$/.test(digits)) throw new ArchiveError("invalid", "unreadable archive header");
  return digits === "" ? 0 : Number.parseInt(digits, 8);
}

/** `path` of a pax header (`<length> key=value\n` records, lengths in bytes). */
function paxPath(body: Uint8Array): string | undefined {
  let path: string | undefined;
  for (let at = 0; at < body.length; ) {
    const space = body.indexOf(32, at);
    const length = space === -1 ? Number.NaN : Number(decoder.decode(body.subarray(at, space)));
    if (!Number.isInteger(length) || length <= space - at || at + length > body.length) throw new ArchiveError("invalid", "unreadable archive header");
    const record = decoder.decode(body.subarray(space + 1, at + length - 1));
    if (record.startsWith("path=")) path = record.slice(5);
    at += length;
  }
  return path;
}

export async function* readArchive(gzip: ReadableStream<Uint8Array>, options: ArchiveOptions): AsyncGenerator<ArchiveFile> {
  const reader = gzip.pipeThrough(new DecompressionStream("gzip") as unknown as ReadableWritablePair<Uint8Array, Uint8Array>).getReader();
  let chunk = new Uint8Array(0) as Uint8Array;
  let total = 0;
  /** The next `length` bytes, or only skips them. */
  const take = async (length: number, keep: boolean): Promise<Uint8Array> => {
    const out = new Uint8Array(keep ? length : 0);
    for (let done = 0; done < length; ) {
      if (chunk.length === 0) {
        const next = await reader.read();
        if (next.done) throw new ArchiveError("invalid", "the archive ended early");
        chunk = next.value;
        total += chunk.length;
        if (total > options.maxTotalBytes) throw new ArchiveError("too_large", "the repository is too large to index");
        continue;
      }
      const part = chunk.subarray(0, length - done);
      if (keep) out.set(part, done);
      done += part.length;
      chunk = chunk.subarray(part.length);
    }
    return out;
  };
  const padding = (size: number) => (BLOCK - (size % BLOCK)) % BLOCK;

  try {
    let longPath: string | undefined;
    for (;;) {
      const header = await take(BLOCK, true);
      // The end is marked by empty blocks.
      if (header.every((byte) => byte === 0)) return;
      const size = octal(header, 124, 12);
      const type = String.fromCharCode(header[156] ?? 0);
      if (type === "x" || type === "L") {
        if (size > 64 * 1024) throw new ArchiveError("invalid", "unreadable archive header");
        const body = await take(size, true);
        await take(padding(size), false);
        longPath = type === "x" ? (paxPath(body) ?? longPath) : text(body, 0, body.length);
        continue;
      }
      const prefix = text(header, 257, 5) === "ustar" ? text(header, 345, 155) : "";
      const full = longPath ?? (prefix ? `${prefix}/${text(header, 0, 100)}` : text(header, 0, 100));
      // A global header (`g`) comes between a file and its own header only in theory, but it names no file.
      if (type !== "g") longPath = undefined;
      const path = full.slice(full.indexOf("/") + 1);
      const file = (type === "0" || type === "\0") && path !== "" && options.want(path);
      const keep = file && size <= options.maxFileBytes;
      const bytes = await take(size, keep);
      await take(padding(size), false);
      if (file) yield { path, bytes: keep ? bytes : null };
    }
  } finally {
    await reader.cancel().catch(() => undefined);
  }
}
