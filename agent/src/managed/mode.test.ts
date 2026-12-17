// compute-providers 9.1 (D12, D14): the managed mode of the agent — hello.managed and the managed capabilities, no self-update, the author of the
// commits from welcome; an ordinary agent shows none of it.
import { statSync } from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { AGENT_CAPABILITIES, MANAGED_CAPABILITIES, TERMINAL_REATTACH_CAPABILITY, helloPayload } from '@agent-hub/shared';
import { loadAgentConfig } from '../config.js';
import type { PtyModule } from '../terminal/pty.js';
import { startFakeHub, startManagedAgent, type FakeHub } from './fakeHub.js';
import { defaultRunDir, managedCapabilities, managedFromEnv, prepareRunDir } from './mode.js';

const TOKEN = 'fake-token-for-tests-0123456789abcdefghij';
const fakePty = async (): Promise<PtyModule> => ({ spawn: () => ({}) as never });
/** A shell that runs until it is killed. */
const fakeShell = async (): Promise<PtyModule> => ({
  spawn: () => {
    const exits: Array<(e: { exitCode: number }) => void> = [];
    return {
      pid: 7,
      onData: () => ({ dispose: () => undefined }),
      onExit: (l: (e: { exitCode: number }) => void) => {
        exits.push(l);
        return { dispose: () => undefined };
      },
      write: () => undefined,
      resize: () => undefined,
      kill: () => {
        for (const l of exits) l({ exitCode: 0 });
      },
      pause: () => undefined,
      resume: () => undefined,
    };
  },
});

describe('managedFromEnv', () => {
  it('is null without AGENT_HUB_MANAGED=1', () => {
    expect(managedFromEnv({})).toBeNull();
    expect(managedFromEnv({ AGENT_HUB_MANAGED: '0', AGENT_HUB_MANAGED_MACHINE_ID: 'm1' })).toBeNull();
  });

  it('reads the machine id and the run folder; the folder defaults to the temporary directory', () => {
    expect(managedFromEnv({ AGENT_HUB_MANAGED: '1', AGENT_HUB_MANAGED_MACHINE_ID: ' m-1 ', AGENT_HUB_RUN_DIR: '/run/agent' })).toEqual({ machineId: 'm-1', runDir: '/run/agent' });
    expect(managedFromEnv({ AGENT_HUB_MANAGED: '1', AGENT_HUB_MANAGED_MACHINE_ID: 'm-1' })).toEqual({ machineId: 'm-1', runDir: defaultRunDir() });
    expect(defaultRunDir().startsWith(tmpdir())).toBe(true);
  });

  it('refuses the managed mode without a machine id', () => {
    expect(() => managedFromEnv({ AGENT_HUB_MANAGED: '1' })).toThrow(/AGENT_HUB_MANAGED_MACHINE_ID/);
    expect(() => loadAgentConfig({ HUB_URL: 'wss://hub.example.com/ws/agent', AGENT_TOKEN: TOKEN, AGENT_HUB_MANAGED: '1' })).toThrow(/AGENT_HUB_MANAGED_MACHINE_ID/);
  });

  it('is part of the configuration of the agent', () => {
    const base = { HUB_URL: 'wss://hub.example.com/ws/agent', AGENT_TOKEN: TOKEN };
    expect(loadAgentConfig(base).managed).toBeNull();
    expect(loadAgentConfig({ ...base, AGENT_HUB_MANAGED: '1', AGENT_HUB_MANAGED_MACHINE_ID: 'm-1', AGENT_HUB_RUN_DIR: '/run/a' }).managed).toEqual({ machineId: 'm-1', runDir: '/run/a' });
  });

  it('offers the managed capabilities only in the managed mode, the terminal only with node-pty', () => {
    const m = { machineId: 'm', runDir: '/r' };
    expect(managedCapabilities(null, true)).toEqual([]);
    expect(managedCapabilities(m, false).sort()).toEqual(['git.credentials', 'machine.sleep', 'workspace.clone']);
    expect(managedCapabilities(m, true).sort()).toEqual([...MANAGED_CAPABILITIES, TERMINAL_REATTACH_CAPABILITY].sort());
  });

  it.skipIf(process.platform === 'win32')('makes the run folder private (0700), also when it exists with a wider mode', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'agent-run-'));
    try {
      prepareRunDir(dir);
      expect(statSync(dir).mode & 0o777).toBe(0o700);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});

describe('the managed agent and the hub', () => {
  let hub: FakeHub | null = null;
  const done: Array<() => Promise<void>> = [];
  afterEach(async () => {
    for (const d of done.splice(0)) await d();
    await hub?.close();
    hub = null;
  });

  const run = async (o: Parameters<typeof startManagedAgent>[1], welcome: Record<string, unknown> = {}) => {
    hub = await startFakeHub(welcome);
    const root = await mkdtemp(join(tmpdir(), 'agent-run-'));
    done.push(() => rm(root, { recursive: true, force: true }));
    const a = await startManagedAgent(hub, o === undefined ? {} : { ...o, ...(o.managed ? { managed: { ...o.managed, runDir: join(root, 'run') } } : {}) });
    done.unshift(a.dispose);
    return a;
  };
  const hello = () => helloPayload.parse(hub!.seen.find(m => m.type === 'hello')!.payload);

  it('hello carries managed.machineId and the managed capabilities, the terminal when node-pty loads', async () => {
    await run({ managed: { machineId: 'machine-7', runDir: '' }, ptyLoad: fakePty });
    const h = hello();
    expect(h.managed).toEqual({ machineId: 'machine-7' });
    expect(h.capabilities).toEqual(expect.arrayContaining([...AGENT_CAPABILITIES, ...MANAGED_CAPABILITIES]));
  });

  it('managed-machines-polish 3.2: the hello after a lost connection lists the kept shell; the shell lives on', async () => {
    const a = await run({ managed: { machineId: 'machine-7', runDir: '' }, ptyLoad: fakeShell, backoff: { minMs: 50, maxMs: 50 } }, { protocol: '1.28' });
    expect(hello().capabilities).toContain(TERMINAL_REATTACH_CAPABILITY);
    expect(hello().terminals).toBeUndefined();
    expect((await hub!.command('terminal.open', { termId: 'term-1', cols: 80, rows: 24 })).type).toBe('cmd.ok');
    const before = hub!.seen.length;
    hub!.drop();
    const again = await hub!.waitFor(m => m.type === 'hello' && hub!.seen.indexOf(m) >= before);
    expect(helloPayload.parse(again.payload).terminals).toEqual([{ termId: 'term-1' }]);
    // the welcome of the hub of 1.28 takes the shell over: it is still open
    await hub!.command('machine.sleep.cancel', {});
    expect(a.agent.terminals!.count).toBe(1);
    expect(a.agent.sleep!.check()).toMatchObject({ ok: false, reasons: [{ kind: 'terminal' }] });
  });

  it('without node-pty the managed agent does not offer the terminal', async () => {
    await run({ managed: { machineId: 'machine-7', runDir: '' }, ptyLoad: async () => null });
    const h = hello();
    expect(h.capabilities).toEqual(expect.arrayContaining(['workspace.clone', 'git.credentials', 'machine.sleep']));
    expect(h.capabilities).not.toContain('terminal.pty');
    expect(h.capabilities).not.toContain(TERMINAL_REATTACH_CAPABILITY);
  });

  it('an ordinary agent has no managed part in hello and refuses the managed commands', async () => {
    const a = await run({});
    const h = hello();
    expect(h.managed).toBeUndefined();
    for (const c of MANAGED_CAPABILITIES) expect(h.capabilities).not.toContain(c);
    expect(a.agent.sleep).toBeNull();
    const r = await hub!.command('machine.sleep.check', {});
    expect(r).toMatchObject({ type: 'cmd.error', payload: { code: 'not_implemented' } });
  });

  it('does not update itself: agent.update is answered as failed, nothing is downloaded', async () => {
    await run({ managed: { machineId: 'machine-7', runDir: '' }, ptyLoad: async () => null, appDir: join(tmpdir(), 'never-used') });
    hub!.message('agent.update', { version: '9.9.9', url: '/agent/agent-9.9.9.tgz', sha256: 'a'.repeat(64) });
    const result = await hub!.waitFor(m => m.type === 'agent.update.result');
    expect(result.payload).toMatchObject({ version: '9.9.9', status: 'failed' });
    expect(String(result.payload.error)).toMatch(/^managed/);
  });

  it('sets the author of the commits from welcome when the machine has none, and keeps the one the user set', async () => {
    const config = new Map<string, string>([['user.email', 'own@example.com']]);
    const calls: string[][] = [];
    const gitConfig = async (args: string[]) => {
      calls.push(args);
      if (args[2] === '--get') return config.has(args[3]!) ? { code: 0, stdout: `${config.get(args[3]!)}\n` } : { code: 1, stdout: '' };
      config.set(args[2]!, args[3]!);
      return { code: 0, stdout: '' };
    };
    await run(
      { managed: { machineId: 'machine-7', runDir: '' }, ptyLoad: async () => null, gitConfig },
      { managed: { gitIdentity: { name: 'Alice Example', email: 'alice@example.com' }, homeRepo: null } },
    );
    await expect.poll(() => config.get('user.name')).toBe('Alice Example');
    expect(config.get('user.email')).toBe('own@example.com');
    expect(calls.every(c => c[0] === 'config' && c[1] === '--global')).toBe(true);
  });
});
