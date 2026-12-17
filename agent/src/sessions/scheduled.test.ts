// compute-providers 4.5 (D6): the scheduled work of a Claude Code session — `session_crons` of the `Stop` hook become `session.scheduled`, the
// whole list each time; the hub gets an empty list when the process ends; a hub below 1.27 gets nothing. Against a scripted SDK.
import { randomUUID } from 'node:crypto';
import type { HookCallback, Options, Query, SDKMessage, SDKUserMessage } from '@anthropic-ai/claude-agent-sdk';
import { afterEach, describe, expect, it } from 'vitest';
import { scheduledItemSchema } from '@agent-hub/shared';
import { createLogger } from '../log.js';
import { TurnTracker } from '../turns.js';
import { AsyncQueue } from './asyncQueue.js';
import { SessionManager, type QueryFn } from './manager.js';
import { scheduledItems, SCHEDULED_PROMPT_MAX } from './scheduled.js';

/** One Claude Code process: the test emits its messages and fires its `Stop` hooks the way the CLI does at the end of a turn. */
class FakeProcess {
  readonly out = new AsyncQueue<SDKMessage>();
  constructor(readonly options: Options) {}
  async stop(crons: unknown): Promise<void> {
    for (const matcher of this.options.hooks?.Stop ?? []) {
      for (const hook of matcher.hooks) {
        await (hook as HookCallback)({ hook_event_name: 'Stop', session_id: 's', transcript_path: '', cwd: '', stop_hook_active: false, session_crons: crons } as never, undefined, {
          signal: new AbortController().signal,
        });
      }
    }
  }
  query(prompt: AsyncIterable<SDKUserMessage>): Query {
    void (async () => {
      for await (const m of prompt) void m;
      this.out.close();
    })();
    const it = this.out[Symbol.asyncIterator]();
    const q = {
      next: () => it.next(),
      return: () => Promise.resolve({ value: undefined, done: true }),
      [Symbol.asyncIterator]() {
        return q;
      },
      initializationResult: () => Promise.resolve({}),
      supportedModels: () => Promise.resolve([]),
      getContextUsage: () => Promise.reject(new Error('none')),
      mcpServerStatus: () => Promise.resolve([]),
      close: () => this.out.close(),
    };
    return q as unknown as Query;
  }
}

type Sent = { type: string; payload: Record<string, unknown> };

function world(hubProtocol = '1.27', extraOptions?: Partial<Options>) {
  const sent: Sent[] = [];
  const procs: FakeProcess[] = [];
  const turns = new TurnTracker();
  const queryFn: QueryFn = ({ prompt, options }) => {
    const p = new FakeProcess(options);
    procs.push(p);
    return p.query(prompt);
  };
  const manager = new SessionManager({
    send: (type, payload) => {
      turns.observe(type, payload);
      sent.push({ type, payload: payload as Record<string, unknown> });
    },
    log: createLogger({ level: 'error', write: () => undefined }),
    queryFn,
    hubProtocol: () => hubProtocol,
    stopGraceMs: 100,
    root: false,
    ...(extraOptions ? { extraOptions } : {}),
  });
  const start = async () => {
    const sessionId = randomUUID();
    await manager.handle({ v: 1, ts: 0, type: 'session.start', id: randomUUID(), payload: { sessionId, cwd: process.cwd(), permissionMode: 'default', model: null, provider: 'claude' } } as never);
    return sessionId;
  };
  const scheduled = (sid: string) => sent.filter(m => m.type === 'session.scheduled' && m.payload.sessionId === sid).map(m => m.payload.items);
  return { sent, procs, turns, manager, start, scheduled };
}

const LOOP = { id: 'cron-1', schedule: '*/30 * * * *', recurring: true, prompt: 'check CI' };

describe('scheduled work of a Claude Code session (D6)', () => {
  let w: ReturnType<typeof world>;
  afterEach(async () => {
    await w?.manager.stopAll(100);
  });

  it('the Stop hook sends the whole list; a later empty list clears it', async () => {
    w = world();
    const sid = await w.start();
    await w.procs[0]!.stop([LOOP, { id: 'wake-2', schedule: '15 9 17 12 *', recurring: false, prompt: 'remind me' }]);
    expect(w.scheduled(sid)).toEqual([
      [
        { id: 'cron-1', cron: '*/30 * * * *', recurring: true, prompt: 'check CI' },
        { id: 'wake-2', cron: '15 9 17 12 *', recurring: false, prompt: 'remind me' },
      ],
    ]);
    expect(w.turns.wakeReasons()).toEqual([{ kind: 'scheduled', sessionId: sid, detail: '*/30 * * * * (+1)' }]);
    await w.procs[0]!.stop([]);
    expect(w.scheduled(sid).at(-1)).toEqual([]);
    expect(w.turns.wakeReasons()).toEqual([]);
  });

  it('the end of the process sends an empty list', async () => {
    w = world();
    const sid = await w.start();
    await w.procs[0]!.stop([LOOP]);
    await w.manager.handle({ v: 1, ts: 0, type: 'session.stop', id: randomUUID(), payload: { sessionId: sid, reason: 'sleep' } } as never);
    const types = w.sent.filter(m => m.payload.sessionId === sid).map(m => m.type);
    expect(types.indexOf('session.exited')).toBeLessThan(types.lastIndexOf('session.scheduled'));
    expect(w.scheduled(sid).at(-1)).toEqual([]);
    expect(w.turns.wakeReasons()).toEqual([]);
  });

  it('a hub below 1.27 gets no session.scheduled, neither from the hook nor at the exit', async () => {
    w = world('1.26');
    const sid = await w.start();
    await w.procs[0]!.stop([LOOP]);
    await w.manager.handle({ v: 1, ts: 0, type: 'session.stop', id: randomUUID(), payload: { sessionId: sid, reason: 'sleep' } } as never);
    expect(w.sent.some(m => m.type === 'session.scheduled')).toBe(false);
  });

  it('the hooks the caller set stay and run too', async () => {
    const seen: string[] = [];
    const own: HookCallback = async input => {
      seen.push(input.hook_event_name);
      return {};
    };
    w = world('1.27', { hooks: { Stop: [{ hooks: [own] }] } });
    const sid = await w.start();
    expect(w.procs[0]!.options.hooks?.Stop).toHaveLength(2);
    await w.procs[0]!.stop([LOOP]);
    expect(seen).toEqual(['Stop']);
    expect(w.scheduled(sid)).toHaveLength(1);
  });
});

describe('scheduledItems', () => {
  it('maps SessionCronSummary to the items of the protocol, cuts the prompt to 200 characters and drops malformed entries', () => {
    const long = 'x'.repeat(1000);
    const items = scheduledItems([{ ...LOOP, prompt: long }, { id: '', schedule: '* * * * *', recurring: true, prompt: 'p' }, { id: 'no-schedule', recurring: true }, null, 'junk']);
    expect(items).toEqual([{ id: 'cron-1', cron: '*/30 * * * *', recurring: true, prompt: 'x'.repeat(SCHEDULED_PROMPT_MAX) }]);
    for (const i of items) expect(scheduledItemSchema.safeParse(i).success).toBe(true);
    expect(scheduledItems(undefined)).toEqual([]);
    expect(scheduledItems('nope')).toEqual([]);
  });

  it('keeps at most 100 items', () => {
    const many = Array.from({ length: 150 }, (_, i) => ({ id: `c${i}`, schedule: '0 * * * *', recurring: true, prompt: '' }));
    expect(scheduledItems(many)).toHaveLength(100);
  });
});
