// provider-unification L1 and L3 of Qwen: a start that fails after the bearers of the gateway were issued, a process of a failed start that ends
// late, the lines of the CLI's stderr. A fake SDK (no CLI, no endpoint): what the provider does around the process is what is tested.
import { randomUUID } from 'node:crypto';
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createLogger } from '../../log.js';
import { QwenProvider } from './provider.js';
import type { QwenQuery, QwenQueryOptions, QwenSdk } from './sdk.js';
import { QwenService } from './service.js';

const KEY = 'sk-qwen-secret-0123456789';
const MACHINE = '00000000-0000-4000-8000-0000000000a1';
const SERVER = '00000000-0000-4000-8000-000000000a01';
const dirs: string[] = [];
const providers: QwenProvider[] = [];
afterEach(async () => {
  for (const p of providers.splice(0)) await p.stopAll(50);
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

const cmd = (type: string, payload: unknown) => ({ v: 1, ts: 0, type, id: randomUUID(), payload }) as never;

/** A query that never produces a message; `finish()` ends its stream (the process leaves), `initialized` fails or passes. */
function fakeQuery(o: { initFails?: boolean; lingers?: boolean } = {}) {
  let finish!: () => void;
  const ended = new Promise<void>(resolve => (finish = resolve));
  const initialized = o.initFails ? Promise.reject(new Error('the CLI did not initialise')) : Promise.resolve();
  initialized.catch(() => undefined);
  const q = {
    initialized,
    interrupt: async () => undefined,
    setPermissionMode: async () => undefined,
    setModel: async () => undefined,
    endInput: () => undefined,
    // a process that does not leave when it is closed ends only by `finish()`
    close: async () => (o.lingers ? undefined : finish()),
    [Symbol.asyncIterator]: () => ({ next: () => ended.then(() => ({ done: true as const, value: undefined })) }),
  } as unknown as QwenQuery;
  return { q, finish };
}

function setup(queries: Array<() => QwenQuery>) {
  const projectsDir = mkdtempSync(join(tmpdir(), 'ah-qwen-fail-'));
  const cwd = mkdtempSync(join(tmpdir(), 'ah-qwen-fail-cwd-'));
  dirs.push(projectsDir, cwd);
  const lines: string[] = [];
  const log = createLogger({ level: 'debug', write: l => void lines.push(l) });
  const config = { baseUrl: 'http://endpoint.test/v1', apiKey: KEY, model: null };
  const fetchFn = (async () => new Response(JSON.stringify({ data: [{ id: 'm' }] }), { status: 200 })) as unknown as typeof fetch;
  const service = new QwenService({ config, log, version: '0.1.34', onStatus: () => undefined, fetch: fetchFn });
  const gateway = {
    url: 'http://127.0.0.1:1/mcp',
    authorized: [] as string[],
    revoked: [] as string[],
    needsLogin: () => false,
    authorize(serverId: string, sessionId: string) {
      this.authorized.push(`${serverId}:${sessionId}`);
      return `bearer-${this.authorized.length}`;
    },
    revokeSession(sessionId: string) {
      this.revoked.push(sessionId);
    },
  };
  const optionsSeen: QwenQueryOptions[] = [];
  let n = 0;
  const sdk: QwenSdk = {
    query: ({ options }) => {
      optionsSeen.push(options);
      const make = queries[n++];
      if (!make) throw new Error('no more fake queries');
      return make();
    },
    mcpServer: () => ({}),
  };
  const sent: Array<{ type: string; payload: Record<string, unknown> }> = [];
  const p = new QwenProvider({
    config,
    service,
    send: (type, payload) => {
      sent.push({ type, payload: payload as Record<string, unknown> });
      return true;
    },
    log,
    projectsDir,
    agentVersion: '0.9.9',
    images: async () => [],
    hubProtocol: () => '1.21',
    registry: () =>
      ({
        protocol: '1.13',
        revision: 1,
        generatedAt: 1,
        registryEnabled: true,
        servers: [
          {
            id: SERVER,
            name: 'alpha',
            enabled: true,
            transport: 'http',
            mode: 'remote',
            url: 'https://alpha.example.test/mcp',
            machineScope: { allMachines: true, machineIds: [] },
            projectIds: [],
            revision: 1,
            secrets: [],
          },
        ],
      }) as never,
    gateway: gateway as never,
    machineId: () => MACHINE,
    stopGraceMs: 100,
    loadSdk: async () => sdk,
  });
  providers.push(p);
  const start = (sessionId: string) => p.handle(cmd('session.start', { sessionId, cwd, permissionMode: 'default', model: 'm', prompt: '', promptUuid: randomUUID(), provider: 'qwen' }));
  const imageDir = (sessionId: string) => join(tmpdir(), 'agent-hub-qwen', sessionId);
  return { p, start, gateway, sent, lines, optionsSeen, imageDir };
}

describe('Qwen: a start that fails (L1)', () => {
  it('an SDK that throws on query() revokes the bearers it was given and removes the images folder', async () => {
    const t = setup([
      () => {
        throw new Error('spawn failed');
      },
    ]);
    const sessionId = randomUUID();
    await expect(t.start(sessionId)).rejects.toMatchObject({ code: 'start_failed' });
    expect(t.gateway.authorized).toEqual([`${SERVER}:${sessionId}`]);
    expect(t.gateway.revoked).toEqual([sessionId]);
    await vi.waitFor(() => expect(existsSync(t.imageDir(sessionId))).toBe(false));
  });

  it('a process that failed to initialise ends late, after the hub started the same session again: the new one keeps its bearers, folder and state', async () => {
    const first = fakeQuery({ initFails: true, lingers: true });
    const second = fakeQuery();
    const t = setup([() => first.q, () => second.q]);
    const sessionId = randomUUID();
    await expect(t.start(sessionId)).rejects.toMatchObject({ code: 'start_failed' });
    expect(t.gateway.revoked).toEqual([sessionId]);
    await t.start(sessionId);
    expect(t.gateway.authorized).toHaveLength(2);
    expect(existsSync(t.imageDir(sessionId))).toBe(true);
    const exitedBefore = t.sent.filter(m => m.type === 'session.exited').length;

    // the first process leaves now
    first.finish();
    await new Promise(r => setTimeout(r, 50));
    expect(t.gateway.revoked).toEqual([sessionId]);
    expect(existsSync(t.imageDir(sessionId))).toBe(true);
    expect(t.sent.filter(m => m.type === 'session.exited')).toHaveLength(exitedBefore);
    expect(t.p.liveSessions()).toEqual([{ sessionId, state: expect.any(String) }]);
  });
});

describe('Qwen: the stderr of the CLI (L3)', () => {
  it('a line with a key, a bearer or a secret setting is redacted before the log', async () => {
    const t = setup([() => fakeQuery().q]);
    await t.start(randomUUID());
    const stderr = t.optionsSeen[0]!.stderr!;
    stderr(`request failed: Bearer abcdefghijklmnop1234 password=hunter2 key ${KEY} api_key=zzz-top-secret`);
    const line = t.lines.find(l => l.includes('qwen cli'));
    expect(line).toBeDefined();
    for (const secret of ['hunter2', KEY, 'abcdefghijklmnop1234', 'zzz-top-secret']) expect(line).not.toContain(secret);
  });
});
