// provider-unification M2: a result with a refused sign-in re-reads the models of Claude once, when the state changes to `rejected` —
// not on every further result with the same error (each read starts a CLI process).
import { randomUUID } from 'node:crypto';
import type { Options, Query } from '@anthropic-ai/claude-agent-sdk';
import type { HubMessage, PayloadOf } from '@agent-hub/shared';
import { describe, expect, it, vi } from 'vitest';
import { createAgent } from './agent.js';
import { createLogger } from './log.js';
import { AsyncQueue } from './sessions/asyncQueue.js';
import type { QueryFn } from './sessions/manager.js';

const cmd = <T extends HubMessage['type']>(type: T, payload: PayloadOf<HubMessage, T>): HubMessage => ({ v: 1, ts: Date.now(), id: randomUUID(), type, payload }) as HubMessage;
const CWD = process.platform === 'win32' ? 'C:' + String.fromCharCode(92) + 'w' : '/w';
const authError = { type: 'result', subtype: 'success', is_error: true, result: 'Invalid API key · authentication_error 401', duration_ms: 1, total_cost_usd: 0, usage: {} };

describe('createAgent: the refused sign-in of Claude and the model list', () => {
  const setup = () => {
    let probes = 0;
    const out = new AsyncQueue<unknown>();
    const queryFn: QueryFn = ({ options }: { prompt: unknown; options: Options }) => {
      // the service process of the model list is the one that persists nothing
      if (options.persistSession === false) {
        probes++;
        return {
          initializationResult: async () => ({ models: [{ value: 'haiku', displayName: 'Haiku', description: '' }] }),
          close: () => undefined,
          [Symbol.asyncIterator]: () => ({ next: () => new Promise<never>(() => undefined) }),
        } as unknown as Query;
      }
      const it = out[Symbol.asyncIterator]();
      const q = {
        next: () => it.next(),
        return: () => Promise.resolve({ value: undefined, done: true }),
        throw: (e: unknown) => Promise.reject(e),
        [Symbol.asyncIterator]: () => q,
        initializationResult: () => Promise.resolve({}),
        supportedModels: () => Promise.resolve([]),
        getContextUsage: async () => ({}),
        interrupt: async () => undefined,
        close: () => out.close(),
      };
      return q as unknown as Query;
    };
    const agent = createAgent({
      hubUrl: 'ws://127.0.0.1:9/ws/agent',
      token: 'x'.repeat(24),
      vaultRoot: null,
      claudeProjectsDir: CWD,
      log: createLogger({ level: 'error', write: () => undefined }),
      queryFn: queryFn as never,
      claudeModelsProbe: true,
      status: { claude: { login: 'ok', version: '2.1.311' } },
      stopGraceMs: 50,
      watch: false,
    });
    return { agent, out, probes: () => probes };
  };

  it('three results with the same error read the models once, at the change of the state', async () => {
    const { agent, out, probes } = setup();
    try {
      const sessionId = randomUUID();
      await agent.sessions.handle(cmd('session.start', { sessionId, cwd: CWD, permissionMode: 'default', model: 'haiku', prompt: 'hi', promptUuid: randomUUID() }));
      expect(probes()).toBe(0);
      out.push(authError);
      await vi.waitFor(() => expect(probes()).toBe(1));
      for (let i = 0; i < 2; i++) {
        await agent.sessions.handle(cmd('session.send', { sessionId, text: 'again', promptUuid: randomUUID() }));
        out.push(authError);
        await new Promise(r => setTimeout(r, 40));
      }
      // the error was sent three times (the state stayed `rejected`), the CLI was started once for the list
      expect(probes()).toBe(1);
    } finally {
      await agent.stop(100);
    }
  });
});
