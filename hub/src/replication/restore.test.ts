// Restore links of a long transcript (managed-machines-polish D9 p. 3): the links held in memory stay under a byte budget, a file over the
// stream threshold is never assembled whole (its link reads the parts again as a stream), and the stream of the parts equals the assembled file.
import { createHash } from 'node:crypto';
import { PassThrough, type Readable } from 'node:stream';
import { describe, expect, it } from 'vitest';
import type { FastifyBaseLogger } from 'fastify';
import { MemoryStore } from '../storage/objectStore.js';
import type { Db } from '../db/db.js';
import type { AgentGateway } from '../runners/agentGateway.js';
import type { UiGateway } from '../ui/uiGateway.js';
import type { SessionBase } from '../sessions/repo.js';
import { MERGE_MAX_BYTES, Replication, RESTORE_ASSEMBLE_CONCURRENCY, RESTORE_STREAM_MIN } from './ingest.js';
import { assemble, compress, fullKey, hashRaw, mergeSegments, rawPrefix, rawStream, writeSegment } from './raw.js';

const log = { warn: () => undefined, info: () => undefined, debug: () => undefined } as unknown as FastifyBaseLogger;

function replication(store: MemoryStore, restoreLimits: { budgetBytes?: number; streamMin?: number }): Replication {
  // prepareRestore and takeRestore read only the store
  return new Replication({
    db: null as unknown as Db,
    store,
    agents: null as unknown as AgentGateway,
    ui: null as unknown as UiGateway,
    log,
    hooks: { upsert: () => Promise.resolve() },
    restoreLimits,
  });
}

type FileRow = Parameters<Replication['prepareRestore']>[1];

/** A raw copy of `n` lines of `bytes` each, in segments of 4 lines; the session and its file row as prepareRestore reads them. */
async function rawFile(store: MemoryStore, sid: string, n: number, bytes: number): Promise<{ s: SessionBase; file: FileRow; content: string }> {
  const rel = `-home-alice-work/${sid}.jsonl`;
  const prefix = rawPrefix('r1', sid, rel, 0);
  const all: string[] = [];
  for (let i = 0; i < n; i++) all.push(`{"n":${i},"t":"${'x'.repeat(bytes)}"}`);
  for (let i = 0; i < n; i += 4) await writeSegment(store, prefix, i, all.slice(i, i + 4));
  const content = all.map(l => `${l}\n`).join('');
  const s = { runner_id: 'r1', provider_session_id: sid } as SessionBase;
  const file = { rel_key: rel, generation: 0, acked_byte: String(Buffer.byteLength(content)), acked_line: String(n) } as FileRow;
  return { s, file, content };
}

async function read(body: Buffer | Readable): Promise<string> {
  if (Buffer.isBuffer(body)) return body.toString('utf8');
  const parts: Buffer[] = [];
  for await (const b of body as AsyncIterable<Buffer>) parts.push(b);
  return Buffer.concat(parts).toString('utf8');
}

const token = (url: string) => url.split('/').pop()!;
const sha = (s: string) => createHash('sha256').update(s).digest('hex');

describe('restore links (D9 p. 3)', () => {
  it('a file over the stream threshold: a streamed link with the same sha256 and content, used once', async () => {
    const store = new MemoryStore();
    const rep = replication(store, { streamMin: 1000 });
    const { s, file, content } = await rawFile(store, 'a1', 10, 300);
    const r = await rep.prepareRestore(s, file);
    expect(r.sha256).toBe(sha(content));
    expect(r.lines).toBe(10);
    const body = rep.takeRestore(token(r.url), 'r1');
    expect(Buffer.isBuffer(body)).toBe(false);
    expect(await read(body!)).toBe(content);
    expect(rep.takeRestore(token(r.url), 'r1')).toBeNull();
  });

  it('a file under the threshold keeps its content in the link; another runner gets nothing', async () => {
    const store = new MemoryStore();
    const rep = replication(store, { streamMin: 1_000_000 });
    const { s, file, content } = await rawFile(store, 'a2', 5, 100);
    const r = await rep.prepareRestore(s, file);
    expect(rep.takeRestore(token(r.url), 'r2')).toBeNull();
    const body = rep.takeRestore(token(r.url), 'r1');
    expect(Buffer.isBuffer(body)).toBe(true);
    expect(await read(body!)).toBe(content);
  });

  it('the links held together stay under the byte budget: the oldest goes first, streamed links hold nothing', async () => {
    const store = new MemoryStore();
    const rep = replication(store, { budgetBytes: 5000, streamMin: 3000 });
    const small = await rawFile(store, 'b1', 4, 500); // ~2 KB, held
    const links = [];
    for (let i = 0; i < 3; i++) links.push(await rep.prepareRestore(small.s, small.file));
    // 3 × ~2 KB > 5000: the first is gone, the other two stay
    expect(rep.takeRestore(token(links[0]!.url), 'r1')).toBeNull();
    const big = await rawFile(store, 'b2', 8, 500); // ~4 KB, streamed: no eviction
    const streamed = await rep.prepareRestore(big.s, big.file);
    expect(await read(rep.takeRestore(token(links[1]!.url), 'r1')!)).toBe(small.content);
    expect(await read(rep.takeRestore(token(links[2]!.url), 'r1')!)).toBe(small.content);
    expect(await read(rep.takeRestore(token(streamed.url), 'r1')!)).toBe(big.content);
  });
});

// review A11–A13 of managed-machines-polish
describe('restore links after the review', () => {
  it('A11: a streamed link sends the file it hashed — a segment written after the link is not sent', async () => {
    const store = new MemoryStore();
    const rep = replication(store, { streamMin: 1000 });
    const { s, file, content } = await rawFile(store, 'p1', 8, 300);
    const r = await rep.prepareRestore(s, file);
    const prefix = rawPrefix('r1', 'p1', file.rel_key, 0);
    await writeSegment(store, prefix, 8, ['{"n":8,"late":true}']);
    const got = await read(rep.takeRestore(token(r.url), 'r1')!);
    expect(got).toBe(content);
    expect(sha(got)).toBe(r.sha256);
  });

  it('A11: the nightly merge between the link and its fetch, or in the middle of the fetch: the same bytes', async () => {
    const store = new MemoryStore();
    const rep = replication(store, { streamMin: 1000 });
    const before = await rawFile(store, 'p2', 12, 300);
    const prefix = rawPrefix('r1', 'p2', before.file.rel_key, 0);
    const early = await rep.prepareRestore(before.s, before.file);
    await mergeSegments(store, prefix);
    expect(await read(rep.takeRestore(token(early.url), 'r1')!)).toBe(before.content);

    const again = await rawFile(store, 'p3', 12, 300);
    const prefix3 = rawPrefix('r1', 'p3', again.file.rel_key, 0);
    const mid = await rep.prepareRestore(again.s, again.file);
    const body = rep.takeRestore(token(mid.url), 'r1') as Readable;
    const parts: Buffer[] = [];
    let merged = false;
    for await (const b of body as AsyncIterable<Buffer>) {
      parts.push(b);
      if (!merged) {
        merged = true;
        // the segments are replaced by full.jsonl.zst while the link is being read
        await mergeSegments(store, prefix3);
      }
    }
    expect(Buffer.concat(parts).toString('utf8')).toBe(again.content);
  });

  it('A12: at most RESTORE_ASSEMBLE_CONCURRENCY files are assembled at once', async () => {
    const store = new MemoryStore();
    const rep = replication(store, { streamMin: 1_000_000 });
    const files = [];
    for (let i = 0; i < 6; i++) files.push(await rawFile(store, `q${i}`, 4, 100));
    let inFlight = 0;
    let most = 0;
    const list = store.list.bind(store);
    store.list = async (prefix: string) => {
      inFlight++;
      most = Math.max(most, inFlight);
      await new Promise(r => setTimeout(r, 20));
      const keys = await list(prefix);
      inFlight--;
      return keys;
    };
    const links = await Promise.all(files.map(f => rep.prepareRestore(f.s, f.file)));
    expect(most).toBe(RESTORE_ASSEMBLE_CONCURRENCY);
    expect(RESTORE_ASSEMBLE_CONCURRENCY).toBe(2);
    for (let i = 0; i < files.length; i++) expect(await read(rep.takeRestore(token(links[i]!.url), 'r1')!)).toBe(files[i]!.content);
  });

  it('A12, A13: a file over 32 MiB is streamed, the nightly merge leaves files over 64 MiB as segments', () => {
    expect(RESTORE_STREAM_MIN).toBe(32 * 1024 * 1024);
    expect(MERGE_MAX_BYTES).toBe(64 * 1024 * 1024);
  });
});

describe('rawStream', () => {
  it('A10: a reader that stops early destroys the stream of the object it was reading', async () => {
    const store = new MemoryStore();
    const prefix = rawPrefix('r1', 'd1', 'x/d1.jsonl', 0);
    await writeSegment(store, prefix, 0, ['{"n":0}', '{"n":1}']);
    await writeSegment(store, prefix, 2, ['{"n":2}']);
    const opened: Readable[] = [];
    // a source that never ends by itself (a slow body of the object store): only the reader can end it
    store.getStream = (key: string) => {
      const src = new PassThrough();
      src.write(store.objects.get(key)!.body);
      opened.push(src);
      return Promise.resolve(src);
    };
    for await (const b of rawStream(store, prefix)) {
      expect(b.length).toBeGreaterThan(0);
      break;
    }
    expect(opened).toHaveLength(1);
    expect(opened[0]!.destroyed).toBe(true);
  });

  it('full.jsonl.zst plus overlapping segments: the same bytes as assemble, hashRaw agrees', async () => {
    const store = new MemoryStore();
    const prefix = rawPrefix('r1', 'c1', 'x/c1.jsonl', 0);
    const lines = Array.from({ length: 9 }, (_, i) => `{"n":${i}}`);
    await store.put(
      fullKey(prefix),
      compress(
        lines
          .slice(0, 5)
          .map(l => `${l}\n`)
          .join(''),
      ),
    );
    // a re-sent chunk overlapping the merged part (lines 3..6), then the rest
    await writeSegment(store, prefix, 3, lines.slice(3, 7));
    await writeSegment(store, prefix, 7, lines.slice(7));
    const a = await assemble(store, prefix);
    const parts: Buffer[] = [];
    for await (const b of rawStream(store, prefix)) parts.push(b);
    expect(Buffer.concat(parts).toString('utf8')).toBe(a.content.toString('utf8'));
    expect(a.content.toString('utf8')).toBe(lines.map(l => `${l}\n`).join(''));
    expect(await hashRaw(store, prefix)).toMatchObject({ sha256: sha(a.content.toString('utf8')), bytes: a.content.length, lines: 9 });
  });
});
