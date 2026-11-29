// provider-unification 5.5: the models of Claude are read by a service process without a turn (initialize only), cached, and a failure
// never reaches the connection.
import { describe, expect, it } from 'vitest';
import type { Options, Query } from '@anthropic-ai/claude-agent-sdk';
import { createLogger } from '../log.js';
import { CLAUDE_MODELS_RETRY_MS, CLAUDE_MODELS_TTL_MS, ClaudeModels } from './claudeModels.js';
import type { QueryFn } from './manager.js';

const MODELS = [
  { value: 'default', displayName: 'Default', description: '', supportsEffort: true, supportedEffortLevels: ['low', 'medium', 'high', 'turbo'] },
  { value: 'haiku', displayName: 'Haiku', description: '', supportsEffort: false },
];

/** A fake CLI: answers initialize, yields nothing (no turn is ever asked), records what it was started with. */
function fakeQuery(opts: { models?: unknown[]; fail?: string; hang?: boolean } = {}) {
  const calls: Array<{ options: Options; pushed: number; closed: boolean }> = [];
  const logs: Array<{ level: string; msg: string; fields?: Record<string, unknown> }> = [];
  const log = createLogger({ level: 'debug', write: line => logs.push(JSON.parse(line) as never) });
  const queryFn: QueryFn = ({ prompt, options }) => {
    const call = { options, pushed: 0, closed: false };
    calls.push(call);
    void (async () => {
      for await (const m of prompt) {
        void m;
        call.pushed++;
      }
    })();
    return {
      initializationResult: () => (opts.hang ? new Promise(() => undefined) : opts.fail ? Promise.reject(new Error(opts.fail)) : Promise.resolve({ models: opts.models ?? MODELS })),
      close: () => {
        call.closed = true;
      },
      [Symbol.asyncIterator]: () => ({ next: () => new Promise<never>(() => undefined) }),
    } as unknown as Query;
  };
  return { calls, logs, queryFn, log };
}

describe('ClaudeModels', () => {
  it('reads the models and their levels from initialize: no message is sent, nothing is persisted, the process is closed', async () => {
    const f = fakeQuery();
    const c = new ClaudeModels({ queryFn: f.queryFn, log: f.log, cwd: '/home/u' });
    expect(c.models()).toBeUndefined();
    await c.refresh();
    // a level this hub does not know is dropped, a model without levels has none
    expect(c.models()).toEqual([
      { value: 'default', displayName: 'Default', efforts: ['low', 'medium', 'high'] },
      { value: 'haiku', displayName: 'Haiku', efforts: [] },
    ]);
    expect(f.calls).toHaveLength(1);
    expect(f.calls[0]).toMatchObject({
      pushed: 0,
      closed: true,
      options: { cwd: '/home/u', persistSession: false, settingSources: ['user'], mcpServers: {}, strictMcpConfig: true, settings: { disableAllHooks: true } },
    });
    // no model call: no prompt string, no turn limit to enforce — a streaming input that stayed empty
    expect(f.calls[0]!.options).not.toHaveProperty('maxTurns');
  });

  it('keeps the list within the TTL: a second refresh starts no process; after the TTL, or with force, it does', async () => {
    const f = fakeQuery();
    let now = 1_000;
    const c = new ClaudeModels({ queryFn: f.queryFn, log: f.log, now: () => now });
    await c.refresh();
    await c.refresh();
    expect(f.calls).toHaveLength(1);
    now += CLAUDE_MODELS_TTL_MS + 1;
    await c.refresh();
    expect(f.calls).toHaveLength(2);
    await c.refresh(true);
    expect(f.calls).toHaveLength(3);
  });

  it('calls made meanwhile share one process', async () => {
    const f = fakeQuery();
    const c = new ClaudeModels({ queryFn: f.queryFn, log: f.log });
    await Promise.all([c.refresh(), c.refresh(), c.refresh(true)]);
    expect(f.calls).toHaveLength(1);
  });

  it('tells the owner once, when the list is new or differs', async () => {
    const f = fakeQuery();
    let changes = 0;
    const c = new ClaudeModels({ queryFn: f.queryFn, log: f.log, onChange: () => changes++ });
    await c.refresh(true);
    await c.refresh(true);
    expect(changes).toBe(1);
  });

  it('a failure leaves the last list, logs a warning without throwing, and waits before the next attempt', async () => {
    const bad = fakeQuery({ fail: 'spawn claude ENOENT' });
    let now = 0;
    const c = new ClaudeModels({ queryFn: bad.queryFn, log: bad.log, now: () => now });
    await expect(c.refresh()).resolves.toBeUndefined();
    expect(c.models()).toBeUndefined();
    expect(bad.logs.some(l => l.level === 'warn' && /claude models not read/.test(l.msg))).toBe(true);
    expect(bad.calls[0]!.closed).toBe(true);
    await c.refresh();
    expect(bad.calls).toHaveLength(1);
    now += CLAUDE_MODELS_RETRY_MS + 1;
    await c.refresh();
    expect(bad.calls).toHaveLength(2);
  });

  it('a process that never answers is given up on after the init timeout', async () => {
    const f = fakeQuery({ hang: true });
    const c = new ClaudeModels({ queryFn: f.queryFn, log: f.log, initTimeoutMs: 20 });
    await c.refresh();
    expect(c.models()).toBeUndefined();
    expect(f.calls[0]!.closed).toBe(true);
    expect(f.logs.some(l => l.level === 'warn')).toBe(true);
  });

  it('a queryFn that throws is a failure too', async () => {
    const f = fakeQuery();
    const c = new ClaudeModels({
      queryFn: () => {
        throw new Error('boom');
      },
      log: f.log,
    });
    await expect(c.refresh()).resolves.toBeUndefined();
    expect(c.models()).toBeUndefined();
  });
});
