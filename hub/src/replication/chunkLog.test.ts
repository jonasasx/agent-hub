// Change `replication-backpressure`: a repl.chunk that stalls on the hub shows in the log (the agent only sees a missing repl.ack).
import { afterEach, describe, expect, it, vi } from 'vitest';
import { Replication, SLOW_CHUNK_MS } from './ingest.js';

vi.mock('../runners/repo.js', () => ({ getRunner: vi.fn(() => Promise.resolve(undefined)) }));

type Chunk = Parameters<Replication['onChunk']>[1];

const chunk: Chunk = { relPath: 'c--Users-alice-vault/s.jsonl', kind: 'main', sessionId: 's', generation: 0, fromLine: 0, fromByte: 100, lines: ['{}', '{}'], endByte: 600 };

function setup(apply: () => Promise<void>) {
  const log = { warn: vi.fn(), debug: vi.fn() };
  const ingest = new Replication({ log } as unknown as ConstructorParameters<typeof Replication>[0]);
  // spyOn throws at once if applyChunk is renamed, a plain assignment would only fail at run time inside onChunk
  vi.spyOn(Replication.prototype as unknown as { applyChunk: () => Promise<void> }, 'applyChunk').mockImplementation(apply);
  return { ingest, log };
}

describe('repl.chunk log', () => {
  afterEach(() => vi.restoreAllMocks());

  it('a fast chunk goes to debug with relPath, lines, bytes and ms', async () => {
    const { ingest, log } = setup(() => Promise.resolve());
    await ingest.onChunk('hp', chunk);
    expect(log.warn).not.toHaveBeenCalled();
    expect(log.debug).toHaveBeenCalledWith(expect.objectContaining({ runnerId: 'hp', relPath: chunk.relPath, lines: 2, bytes: 500 }), 'repl.chunk applied');
  });

  it('a chunk handled for ≥2 s is a warning with the time', async () => {
    vi.useFakeTimers();
    try {
      const { ingest, log } = setup(() => new Promise<void>(res => setTimeout(res, SLOW_CHUNK_MS + 1000)));
      const done = ingest.onChunk('hp', chunk);
      await vi.advanceTimersByTimeAsync(SLOW_CHUNK_MS + 1000);
      await done;
      expect(log.warn).toHaveBeenCalledWith(
        expect.objectContaining({ relPath: chunk.relPath, lines: 2, bytes: 500, ms: expect.any(Number) as number, rssMb: expect.any(Number) as number }),
        'slow repl.chunk',
      );
      const ms = (log.warn.mock.calls[0]![0] as { ms: number }).ms;
      expect(ms).toBeGreaterThanOrEqual(SLOW_CHUNK_MS);
    } finally {
      vi.useRealTimers();
    }
  });

  it('a failing chunk is a warning with the error and relPath, and the error reaches the caller', async () => {
    const { ingest, log } = setup(() => Promise.reject(new Error('db down')));
    await expect(ingest.onChunk('hp', chunk)).rejects.toThrow('db down');
    expect(log.debug).not.toHaveBeenCalled();
    expect(log.warn).toHaveBeenCalledWith(expect.objectContaining({ relPath: chunk.relPath, err: expect.any(Error) as Error }), 'repl.chunk failed');
  });

  it('a chunk from a runner the hub does not know is not acked and says why', async () => {
    const log = { warn: vi.fn(), debug: vi.fn() };
    const ingest = new Replication({ log, db: {}, agents: { get: () => undefined } } as unknown as ConstructorParameters<typeof Replication>[0]);
    await ingest.onChunk('ghost', chunk);
    expect(log.warn).toHaveBeenCalledWith({ runnerId: 'ghost', relPath: chunk.relPath, reason: 'unknown_runner' }, 'repl.chunk not acked');
  });
});
