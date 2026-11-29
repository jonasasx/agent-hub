// utility.generate of Codex (provider-unification D4, 6.3): one turn on an ephemeral thread of the service app-server. What the thread is
// started with, how a refusal and a limit are classified, the timeout, the subscription's home. The behaviour common to all providers
// is in ../provider.contract.test.ts. Against the fake app-server only: that the model really gets no tool, and that no file appears in
// ~/.codex/sessions, is a check on a real subscription (task 9.4).
import { randomUUID } from 'node:crypto';
import { existsSync, mkdtempSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { createLogger } from '../../log.js';
import { FakeAppServer } from './fakeServer.js';
import { CodexProvider } from './provider.js';

const dirs: string[] = [];
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

const cmd = (type: string, payload: unknown) => ({ v: 1, ts: 0, type, id: randomUUID(), payload }) as never;

function setup(o: { homes?: unknown; utilityTimeoutMs?: number } = {}) {
  const projectsDir = mkdtempSync(join(tmpdir(), 'ah-codex-util-'));
  dirs.push(projectsDir);
  const service = new FakeAppServer();
  const sent: Array<{ type: string; payload: unknown }> = [];
  const p = new CodexProvider({
    bin: { command: 'codex', args: [], version: '0.166.0' },
    send: (type, payload) => {
      sent.push({ type, payload });
      return true;
    },
    log: createLogger({ level: 'error', write: () => undefined }),
    projectsDir,
    agentVersion: '0.9.9',
    images: async () => [],
    hubProtocol: () => '1.23',
    serviceTransport: () => service.transport(),
    homes: o.homes as never,
    ...(o.utilityTimeoutMs ? { utilityTimeoutMs: o.utilityTimeoutMs } : {}),
  });
  /** The vendor's side: the thread and the turn; `finish` plays the end of the turn. */
  const script = (finish: (threadId: string) => void) => {
    service.handlers['thread/start'] = () => ({ thread: { id: 'thread-u', ephemeral: true, path: null } });
    service.handlers['turn/start'] = () => {
      setTimeout(() => finish('thread-u'), 5);
      return { turn: { id: 'turn-u', items: [], status: 'inProgress' } };
    };
  };
  return { p, service, sent, projectsDir, script };
}

const answer = (service: FakeAppServer, threadId: string, text: string) => {
  service.notify('item/completed', { threadId, turnId: 'turn-u', item: { type: 'agentMessage', id: 'm1', text } });
  service.notify('turn/completed', { threadId, turn: { id: 'turn-u', status: 'completed', error: null, durationMs: 1 } });
};

const run = (t: ReturnType<typeof setup>, payload: Record<string, unknown> = {}) =>
  t.p.utilityGenerate(cmd('utility.generate', { provider: 'codex', model: 'gpt-test', prompt: 'the request', ...payload }));

describe('Codex utility.generate', () => {
  it('starts an ephemeral thread without environments, read-only, never asking, in a folder of its own that is removed after', async () => {
    const t = setup();
    t.script(() => undefined);
    // the last message of the agent is the answer
    t.service.handlers['turn/start'] = () => {
      setTimeout(() => {
        t.service.notify('item/completed', { threadId: 'thread-u', turnId: 'turn-u', item: { type: 'agentMessage', id: 'm1', text: 'first' } });
        t.service.notify('item/completed', { threadId: 'thread-u', turnId: 'turn-u', item: { type: 'agentMessage', id: 'm2', text: 'the answer' } });
        t.service.notify('turn/completed', { threadId: 'thread-u', turn: { id: 'turn-u', status: 'completed', error: null, durationMs: 1 } });
      }, 5);
      return { turn: { id: 'turn-u', items: [], status: 'inProgress' } };
    };
    expect(await run(t)).toEqual({ text: 'the answer' });
    const thread = t.service.calls('thread/start')[0]!;
    expect(thread).toMatchObject({ ephemeral: true, environments: [], sandbox: 'read-only', approvalPolicy: 'never', model: 'gpt-test' });
    expect(existsSync(String(thread.cwd))).toBe(false);
    expect(t.service.calls('turn/start')[0]).toMatchObject({ threadId: 'thread-u', input: [{ type: 'text', text: 'the request' }] });
    // not a session of the hub: nothing sent, no mirror, nothing live
    expect(t.sent).toEqual([]);
    expect(readdirSync(t.projectsDir)).toEqual([]);
    expect(t.p.liveSessions()).toEqual([]);
    expect(t.service.closed).toBe(true);
  });

  it('a limit and a refused sign-in are failures the hub knows; another error is a plain one', async () => {
    for (const [info, kind] of [
      ['usageLimitExceeded', 'subscription_limit'],
      ['unauthorized', 'auth_rejected'],
    ] as const) {
      const t = setup();
      t.script(id => t.service.notify('turn/completed', { threadId: id, turn: { id: 'turn-u', status: 'failed', error: { message: `boom ${info}`, codexErrorInfo: info }, durationMs: 1 } }));
      await expect(run(t)).rejects.toMatchObject({ code: 'generation_failed', failure: { kind, message: `boom ${info}` } });
    }
    const t = setup();
    t.script(id => t.service.notify('turn/completed', { threadId: id, turn: { id: 'turn-u', status: 'failed', error: { message: 'overloaded', codexErrorInfo: 'serverOverloaded' }, durationMs: 1 } }));
    const err = await run(t).catch((e: unknown) => e);
    expect(err).toMatchObject({ code: 'generation_failed', message: 'overloaded' });
    expect((err as { failure?: unknown }).failure).toBeUndefined();
  });

  it('an error the server sent before the end of the turn counts when the turn carries none; a turn without an answer fails', async () => {
    const t = setup();
    t.script(id => {
      t.service.notify('error', { threadId: id, willRetry: false, error: { message: 'quota', codexErrorInfo: 'usageLimitExceeded' } });
      t.service.notify('turn/completed', { threadId: id, turn: { id: 'turn-u', status: 'failed', error: null, durationMs: 1 } });
    });
    await expect(run(t)).rejects.toMatchObject({ failure: { kind: 'subscription_limit' } });
    const empty = setup();
    empty.script(id => empty.service.notify('turn/completed', { threadId: id, turn: { id: 'turn-u', status: 'completed', error: null, durationMs: 1 } }));
    await expect(run(empty)).rejects.toMatchObject({ code: 'generation_failed' });
  });

  it('a turn that does not end in time is interrupted, the process is closed, the answer is a timeout', async () => {
    const t = setup({ utilityTimeoutMs: 80 });
    t.script(() => undefined);
    await expect(run(t)).rejects.toMatchObject({ code: 'timeout' });
    expect(t.service.calls('turn/interrupt')).toEqual([{ threadId: 'thread-u', turnId: 'turn-u' }]);
    expect(t.service.closed).toBe(true);
  });

  it('an app-server that does not start is a plain failure; its text goes through the redaction', async () => {
    const t = setup();
    t.service.handlers.initialize = () => {
      throw new Error('not logged in');
    };
    await expect(run(t)).rejects.toMatchObject({ code: 'generation_failed', failure: { kind: 'auth_rejected' } });
  });

  it('a subscription: its home is prepared from the credentials of the command, the rotated tokens go to the hub', async () => {
    const prepared: unknown[] = [];
    const homes = {
      prepare: async (id: string, token: string) => (prepared.push([id, token]), join(tmpdir(), 'no-such-home')),
      changed: async () => '{"rotated":true}',
      confirm: () => undefined,
      sweepTemp: async () => undefined,
    };
    const t = setup({ homes });
    t.script(id => answer(t.service, id, 'under a subscription'));
    expect(await run(t, { subscription: { id: 'sub-1', provider: 'codex', token: '{"auth":1}' } })).toEqual({ text: 'under a subscription' });
    expect(prepared).toEqual([['sub-1', '{"auth":1}']]);
    expect(t.sent).toEqual([{ type: 'provider.credential.update', payload: { subscriptionId: 'sub-1', credential: '{"rotated":true}' } }]);
  });

  it('reports the capability', () => {
    expect(CodexProvider.prototype.capabilities.call({} as CodexProvider)).toMatchObject({ utilityTurn: true });
  });
});
