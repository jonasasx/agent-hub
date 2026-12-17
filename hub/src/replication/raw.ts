// Raw transcripts in S3 (design D4 «Сырьё в S3», D7): every accepted chunk adds a zstd segment
// raw/<runner>/<sessionId>/<relPath>/g<gen>/<from>-<to>.jsonl.zst (lines from..to, 0-based, inclusive); a nightly
// merge joins the segments of a file idle for 24 h into …/g<gen>/full.jsonl.zst. Restore concatenates them.
import { createHash } from 'node:crypto';
import zlib from 'node:zlib';
import type { ObjectStore } from '../storage/objectStore.js';

if (typeof zlib.zstdCompressSync !== 'function') throw new Error('Node.js with zstd support is required (22.15+)');

const PAD = 9;
const pad = (n: number) => String(n).padStart(PAD, '0');

export function rawPrefix(runnerId: string, providerSessionId: string, relPath: string, generation: number): string {
  return `raw/${runnerId}/${providerSessionId}/${relPath}/g${generation}/`;
}

/** The raw copy misses lines (a gap between segments): the file cannot be restored from it. */
export class RawGapError extends Error {}

export function segmentKey(prefix: string, fromLine: number, toLine: number): string {
  return `${prefix}${pad(fromLine)}-${pad(toLine)}.jsonl.zst`;
}

export function fullKey(prefix: string): string {
  return `${prefix}full.jsonl.zst`;
}

export function compress(text: string): Buffer {
  return zlib.zstdCompressSync(Buffer.from(text, 'utf8'));
}

export function decompress(b: Buffer): Buffer {
  return zlib.zstdDecompressSync(b);
}

/** Writes lines from..from+n-1 as one segment. */
export async function writeSegment(store: ObjectStore, prefix: string, fromLine: number, lines: string[]): Promise<string> {
  const key = segmentKey(prefix, fromLine, fromLine + lines.length - 1);
  await store.put(key, compress(lines.map(l => `${l}\n`).join('')), 'application/zstd');
  return key;
}

interface Part {
  key: string;
  from: number;
  to: number;
}

/** The objects of a raw copy as listed once: full.jsonl.zst and the segments in order (review A11: a restore link keeps the plan it hashed). */
export interface RawPlan {
  full: string | null;
  segments: Part[];
}

function parts(keys: string[], prefix: string): RawPlan {
  let full: string | null = null;
  const segments: Part[] = [];
  for (const key of keys) {
    const name = key.slice(prefix.length);
    if (name === 'full.jsonl.zst') full = key;
    const m = /^(\d+)-(\d+)\.jsonl\.zst$/.exec(name);
    if (m) segments.push({ key, from: Number(m[1]), to: Number(m[2]) });
  }
  segments.sort((a, b) => a.from - b.from || a.to - b.to);
  return { full, segments };
}

/**
 * The file content (lines 0..N with '\n') from full + segments. A segment that starts before the end of what is
 * assembled is trimmed, so re-sent chunks cannot duplicate lines.
 */
export async function assemble(store: ObjectStore, prefix: string): Promise<{ content: Buffer; lines: number; segments: Part[]; full: string | null }> {
  // The nightly merge may replace segments by full.jsonl.zst between list and get: then the list is read again.
  for (let attempt = 0; ; attempt++) {
    const r = await assembleOnce(store, prefix);
    if (r || attempt >= 2) {
      if (!r) throw new Error(`raw parts of ${prefix} keep disappearing`);
      return r;
    }
  }
}

async function assembleOnce(store: ObjectStore, prefix: string): Promise<{ content: Buffer; lines: number; segments: Part[]; full: string | null } | null> {
  const { full, segments } = parts(await store.list(prefix), prefix);
  const chunks: Buffer[] = [];
  let lines = 0;
  if (full) {
    const got = await store.get(full);
    if (!got) return null;
    const b = decompress(got);
    chunks.push(b);
    lines = countLines(b);
  }
  for (const s of segments) {
    if (s.to < lines) continue;
    if (s.from > lines) throw new RawGapError(`raw segments of ${prefix} have a gap at line ${lines} (next starts at ${s.from})`);
    const got = await store.get(s.key);
    if (!got) return null;
    let b = decompress(got);
    if (s.from < lines) b = dropLines(b, lines - s.from);
    chunks.push(b);
    lines = s.to + 1;
  }
  return { content: Buffer.concat(chunks), lines, segments, full };
}

/** Joins the segments into full.jsonl.zst and deletes them (nightly merge). Returns the number of merged segments. */
export async function mergeSegments(store: ObjectStore, prefix: string): Promise<number> {
  const a = await assemble(store, prefix);
  if (a.segments.length === 0) return 0;
  await store.put(fullKey(prefix), zlib.zstdCompressSync(a.content), 'application/zstd');
  await store.delete(a.segments.map(s => s.key));
  return a.segments.length;
}

/** An object of the raw copy disappeared while it was being read (the nightly merge replaced segments by full). */
export class RawMissingError extends Error {}

/**
 * The decompressed bytes of a stored object, piece by piece, without its first `skip` lines. A stream, not `get` + `decompress`: small
 * pieces keep the memory of a long read low (one buffer of a whole segment per step piles up ~64 MiB before the collector runs).
 */
async function* objectBytes(store: ObjectStore, key: string, skip: number): AsyncGenerator<Buffer> {
  const src = await store.getStream(key);
  if (!src) throw new RawMissingError(`raw object ${key} disappeared`);
  const z = zlib.createZstdDecompress();
  src.on('error', err => z.destroy(err));
  src.pipe(z);
  let left = skip;
  try {
    for await (const piece of z as AsyncIterable<Buffer>) {
      let b = piece;
      while (left > 0 && b.length > 0) {
        const nl = b.indexOf(0x0a);
        b = nl < 0 ? b.subarray(b.length) : b.subarray(nl + 1);
        if (nl >= 0) left--;
      }
      if (b.length > 0) yield b;
    }
  } finally {
    // A10 of the review: a reader that stops early (a broken download, an error) must not leave the body of the object open
    src.unpipe(z);
    src.destroy();
    z.destroy();
  }
}

/**
 * The file content in order, one piece at a time (managed-machines-polish D9 p. 3): full.jsonl.zst and the segments are read and
 * decompressed as streams, segments trimmed as in `assemble`. Memory stays at a few pieces, not the file.
 */
export async function* rawStream(store: ObjectStore, prefix: string, plan?: RawPlan): AsyncGenerator<Buffer> {
  const { full, segments } = plan ?? parts(await store.list(prefix), prefix);
  let lines = 0;
  if (full) {
    for await (const b of objectBytes(store, full, 0)) {
      lines += countLines(b);
      yield b;
    }
  }
  for (const s of segments) {
    if (s.to < lines) continue;
    if (s.from > lines) throw new RawGapError(`raw segments of ${prefix} have a gap at line ${lines} (next starts at ${s.from})`);
    yield* objectBytes(store, s.key, lines - s.from);
    lines = s.to + 1;
  }
}

/**
 * sha256, bytes and lines of the file content, read by `rawStream`; read again from the list when an object disappears meanwhile. `plan` — the objects the
 * hash was taken from (A11).
 */
export async function hashRaw(store: ObjectStore, prefix: string): Promise<{ sha256: string; bytes: number; lines: number; plan: RawPlan }> {
  for (let attempt = 0; ; attempt++) {
    const h = createHash('sha256');
    let bytes = 0;
    let lines = 0;
    const plan = parts(await store.list(prefix), prefix);
    try {
      for await (const b of rawStream(store, prefix, plan)) {
        h.update(b);
        bytes += b.length;
        lines += countLines(b);
      }
      return { sha256: h.digest('hex'), bytes, lines, plan };
    } catch (err) {
      if (!(err instanceof RawMissingError) || attempt >= 2) throw err;
    }
  }
}

/**
 * Review A11: the first `bytes` bytes of the file, read by the plan that was hashed — a segment written later is not read, and nothing past `bytes` is sent.
 * When an object of the plan disappears (the nightly merge replaced the segments by full.jsonl.zst, with the same lines), the list is read again and the
 * stream goes on after the bytes already sent, at most three passes, like `assemble`.
 */
export async function* pinnedRawStream(store: ObjectStore, prefix: string, plan: RawPlan, bytes: number): AsyncGenerator<Buffer> {
  let sent = 0;
  for (let attempt = 0; ; attempt++) {
    const pass = attempt === 0 ? plan : parts(await store.list(prefix), prefix);
    let pos = 0;
    try {
      for await (const b of rawStream(store, prefix, pass)) {
        const end = pos + b.length;
        if (end > sent && sent < bytes) {
          const piece = b.subarray(sent - pos, Math.min(b.length, bytes - pos));
          sent += piece.length;
          yield piece;
        }
        pos = end;
        if (sent >= bytes) return;
      }
      return;
    } catch (err) {
      if (!(err instanceof RawMissingError) || attempt >= 2) throw err;
    }
  }
}

function countLines(b: Buffer): number {
  let n = 0;
  for (let i = b.indexOf(0x0a); i >= 0; i = b.indexOf(0x0a, i + 1)) n++;
  return n;
}

function dropLines(b: Buffer, n: number): Buffer {
  let pos = 0;
  for (let i = 0; i < n; i++) {
    const nl = b.indexOf(0x0a, pos);
    if (nl < 0) return Buffer.alloc(0);
    pos = nl + 1;
  }
  return b.subarray(pos);
}

/** Splits buffers into '\n'-terminated lines (text without '\n'); an unfinished tail waits for the next buffer. */
async function* splitRaw(chunks: AsyncIterable<Buffer>): AsyncGenerator<string> {
  let rest: Buffer = Buffer.alloc(0);
  for await (const c of chunks) {
    const buf = rest.length ? Buffer.concat([rest, c]) : c;
    let start = 0;
    for (let nl = buf.indexOf(0x0a); nl >= 0; nl = buf.indexOf(0x0a, start)) {
      yield buf.subarray(start, nl).toString('utf8');
      start = nl + 1;
    }
    rest = Buffer.from(buf.subarray(start));
  }
}

/**
 * The first `limit` lines of a raw copy, read in order and only as far as needed (review M3c: a live copy is compared
 * with a 40 MB import without assembling it): segments are fetched one by one and dropped after use; a merged
 * full.jsonl.zst is decompressed as a stream. A gap before `limit` throws RawGapError.
 */
export async function* rawLines(store: ObjectStore, prefix: string, limit: number): AsyncGenerator<string> {
  if (limit <= 0) return;
  let lines = 0; // lines yielded so far
  // An object may disappear between list and get (the nightly merge replaces segments by full): the list is read once
  // more and reading goes on from the same line; a second loss or a real gap is a RawGapError.
  for (let relisted = false; ; relisted = true) {
    const { full, segments } = parts(await store.list(prefix), prefix);
    let at = 0; // position in this listing
    let lost: string | null = null;
    if (full) {
      const got = await store.get(full);
      if (!got) lost = full;
      else {
        const z = zlib.createZstdDecompress();
        z.end(got);
        for await (const l of splitRaw(z as AsyncIterable<Buffer>)) {
          if (at++ < lines) continue;
          yield l;
          if (++lines >= limit) {
            z.destroy();
            return;
          }
        }
      }
    }
    if (!lost) {
      for (const s of segments) {
        if (s.to < Math.max(at, lines)) {
          at = Math.max(at, s.to + 1);
          continue;
        }
        if (s.from > Math.max(at, lines)) throw new RawGapError(`raw segments of ${prefix} have a gap at line ${Math.max(at, lines)} (next starts at ${s.from})`);
        const got = await store.get(s.key);
        if (!got) {
          lost = s.key;
          break;
        }
        const skip = Math.max(at, lines) - s.from;
        let b = decompress(got);
        if (skip > 0) b = dropLines(b, skip);
        at = s.from + Math.max(skip, 0);
        for await (const l of splitRaw([b] as unknown as AsyncIterable<Buffer>)) {
          at++;
          yield l;
          if (++lines >= limit) return;
        }
      }
    }
    if (!lost) throw new RawGapError(`raw copy of ${prefix} has ${lines} lines, ${limit} expected`);
    if (relisted) throw new RawGapError(`raw object ${lost} disappeared twice`);
  }
}
