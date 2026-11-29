// utility.generate of Codex, the fixes of the review (provider-unification H1, M4, M5, M6, L4): the home a utility turn runs under, a process
// that dies or does not end, the number of turns at once, the token after a failed turn. Against the fake app-server.
import { randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { createLogger } from '../../log.js';
import { FakeAppServer } from './fakeServer.js';
import { CodexHomes } from './homes.js';
import { CodexProvider } from './provider.js';
import type { RpcTransport } from './rpc.js';

const dirs: string[] = [];
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

const tmp = (prefix: string) => {
  const d = mkdtempSync(join(tmpdir(), prefix));
  dirs.push(d);
  return d;
};
const cmd = (payload: Record<string, unknown>) =>
  ({ v: 1, ts: 0, type: 'utility.generate', id: randomUUID(), payload: { provider: 'codex', model: 'gpt-test', prompt: 'the request', ...payload } }) as never;
const completed = (s: FakeAppServer, text = 'ok') => {
  s.notify('item/completed', { threadId: 'thread-u', turnId: 'turn-u', item: { type: 'agentMessage', id: 'm1', text } });
  s.notify('turn/completed', { threadId: 'thread-u', turn: { id: 'turn-u', status: 'completed', error: null, durationMs: 1 } });
};

/** Every app-server is a new fake; `onServer` scripts it, `home` is the CODEX_HOME the process was started under. */
function setup(
  o: {
    homes?: unknown;
    baseHome?: string;
    onServer?: (s: FakeAppServer, home: string | undefined) => void;
    wrap?: (t: RpcTransport, s: FakeAppServer) => RpcTransport;
    graceMs?: number;
    timeoutMs?: number;
  } = {},
) {
  const sent: Array<{ type: string; payload: unknown }> = [];
  const servers: FakeAppServer[] = [];
  const homesSeen: Array<string | undefined> = [];
  const p = new CodexProvider({
    bin: { command: 'codex', args: [], version: '0.166.0' },
    send: (type, payload) => {
      sent.push({ type, payload });
      return true;
    },
    log: createLogger({ level: 'error', write: () => undefined }),
    projectsDir: tmp('ah-codex-iso-'),
    agentVersion: '0.9.9',
    images: async () => [],
    hubProtocol: () => '1.23',
    serviceTransport: home => {
      const s = new FakeAppServer();
      servers.push(s);
      homesSeen.push(home);
      s.handlers['thread/start'] = () => ({ thread: { id: 'thread-u', ephemeral: true, path: null } });
      s.handlers['turn/start'] = () => {
        setTimeout(() => completed(s), 5);
        return { turn: { id: 'turn-u', items: [], status: 'inProgress' } };
      };
      o.onServer?.(s, home);
      const t = s.transport();
      return o.wrap ? o.wrap(t, s) : t;
    },
    homes: o.homes as never,
    ...(o.baseHome ? { baseHome: o.baseHome } : {}),
    ...(o.graceMs !== undefined ? { utilityCloseGraceMs: o.graceMs } : {}),
    utilityTimeoutMs: o.timeoutMs ?? 5_000,
  });
  return { p, sent, servers, homesSeen };
}

const MACHINE_CONFIG = 'model = "gpt-test"\n\n[mcp_servers.user-secret-server]\ncommand = "node"\nargs = ["server.js"]\n';

/** A machine's ~/.codex with a sign-in, an MCP server of the user and a sessions folder. */
function machineHome(auth = '{"tokens":{"refresh_token":"machine-token"}}') {
  const base = tmp('ah-codex-base-');
  writeFileSync(join(base, 'auth.json'), auth);
  writeFileSync(join(base, 'config.toml'), MACHINE_CONFIG);
  mkdirSync(join(base, 'sessions'));
  return base;
}

describe('Codex utility turn: the home it runs under (H1)', () => {
  it('under a subscription the home is prepared for the registry: the MCP servers of the user are not in its config.toml', async () => {
    const base = machineHome();
    const state = tmp('ah-codex-state-');
    const id = randomUUID();
    let config = '';
    const t = setup({
      homes: new CodexHomes({ stateDir: state, baseHome: base }),
      baseHome: base,
      onServer: (s, home) => {
        s.handlers['thread/start'] = () => {
          config = readFileSync(join(home!, 'config.toml'), 'utf8');
          return { thread: { id: 'thread-u', ephemeral: true, path: null } };
        };
      },
    });
    await t.p.utilityGenerate(cmd({ subscription: { id, provider: 'codex', token: '{"tokens":{"refresh_token":"sub-token"}}' } }));
    expect(config).toContain('cli_auth_credentials_store = "file"');
    expect(config).toContain('model = "gpt-test"');
    expect(config).not.toContain('mcp_servers');
  });

  it('under the machine sign-in the process gets a home of its own with the auth.json only; it is removed after, the machine files stay', async () => {
    const base = machineHome();
    const seen: Record<string, unknown> = {};
    const t = setup({
      baseHome: base,
      onServer: (s, home) => {
        s.handlers['thread/start'] = () => {
          seen.home = home;
          seen.files = readdirSync(home!).sort();
          seen.auth = readFileSync(join(home!, 'auth.json'), 'utf8');
          seen.config = readFileSync(join(home!, 'config.toml'), 'utf8');
          return { thread: { id: 'thread-u', ephemeral: true, path: null } };
        };
      },
    });
    await t.p.utilityGenerate(cmd({}));
    expect(seen.home).toBeTruthy();
    expect(seen.home).not.toBe(base);
    expect(seen.files).toEqual(['auth.json', 'config.toml']);
    expect(seen.auth).toBe('{"tokens":{"refresh_token":"machine-token"}}');
    expect(seen.config).toBe('cli_auth_credentials_store = "file"\n');
    // the copy of the token is gone with the folder
    expect(existsSync(String(seen.home))).toBe(false);
    expect(readFileSync(join(base, 'config.toml'), 'utf8')).toBe(MACHINE_CONFIG);
    expect(readFileSync(join(base, 'auth.json'), 'utf8')).toBe('{"tokens":{"refresh_token":"machine-token"}}');
  });

  it('the folder and the copy of the token are removed after a failed turn and after a process that died as well', async () => {
    const base = machineHome();
    const homes: string[] = [];
    const t = setup({
      baseHome: base,
      onServer: (s, home) => {
        homes.push(home!);
        s.handlers['turn/start'] = () => {
          setTimeout(() => s.exit(1, 'crashed'), 5);
          return { turn: { id: 'turn-u', items: [], status: 'inProgress' } };
        };
      },
    });
    await expect(t.p.utilityGenerate(cmd({}))).rejects.toMatchObject({ code: 'generation_failed' });
    expect(homes).toHaveLength(1);
    expect(existsSync(homes[0]!)).toBe(false);
  });

  it('a token the CLI rotated in the copy goes back to the machine file while nobody else changed it', async () => {
    const base = machineHome();
    const t = setup({
      baseHome: base,
      onServer: (s, home) => {
        s.handlers['turn/start'] = () => {
          writeFileSync(join(home!, 'auth.json'), '{"tokens":{"refresh_token":"rotated"}}');
          setTimeout(() => completed(s), 5);
          return { turn: { id: 'turn-u', items: [], status: 'inProgress' } };
        };
      },
    });
    await t.p.utilityGenerate(cmd({}));
    expect(readFileSync(join(base, 'auth.json'), 'utf8')).toBe('{"tokens":{"refresh_token":"rotated"}}');
  });

  it('a machine with no auth.json (the sign-in is elsewhere) runs under its own home as before', async () => {
    const base = tmp('ah-codex-base-');
    const t = setup({ baseHome: base });
    await t.p.utilityGenerate(cmd({}));
    expect(t.homesSeen).toEqual([undefined]);
  });
});

describe('Codex utility turn: a process that dies or does not end (M4, M5)', () => {
  it('an app-server that dies in the middle of the turn is an error at once, not a timeout after the whole budget', async () => {
    const t = setup({
      timeoutMs: 20_000,
      onServer: s => {
        s.handlers['turn/start'] = () => {
          setTimeout(() => s.exit(1, 'codex app-server exited with code 1'), 10);
          return { turn: { id: 'turn-u', items: [], status: 'inProgress' } };
        };
      },
    });
    const started = Date.now();
    const err = await t.p.utilityGenerate(cmd({})).catch((e: unknown) => e);
    expect(err).toMatchObject({ code: 'generation_failed', message: expect.stringContaining('exited with code 1') });
    expect(Date.now() - started).toBeLessThan(3_000);
  });

  it('a process that does not end when stdin is closed is killed, and the working folder is removed after it', async () => {
    const killed: boolean[] = [];
    let cwd = '';
    const t = setup({
      graceMs: 30,
      timeoutMs: 60,
      onServer: s => {
        s.handlers['thread/start'] = p => {
          cwd = String(p.cwd);
          return { thread: { id: 'thread-u', ephemeral: true, path: null } };
        };
        s.handlers['turn/start'] = () => ({ turn: { id: 'turn-u', items: [], status: 'inProgress' } });
      },
      // stdin is closed, the process stays: only kill() ends it
      wrap: (inner, s) => ({
        ...inner,
        close: () => undefined,
        kill: () => {
          killed.push(true);
          s.exit(null, 'killed');
        },
      }),
    });
    await expect(t.p.utilityGenerate(cmd({}))).rejects.toMatchObject({ code: 'timeout' });
    expect(killed).toEqual([true]);
    expect(cwd).not.toBe('');
    expect(existsSync(cwd)).toBe(false);
  });

  it('a process that ends by itself after stdin is closed is not killed', async () => {
    const killed: boolean[] = [];
    const t = setup({ wrap: (inner, s) => ({ ...inner, kill: () => (killed.push(true), s.exit(null, 'killed')) }) });
    await t.p.utilityGenerate(cmd({}));
    expect(killed).toEqual([]);
  });
});

describe('Codex utility turn: how many run at once (M6)', () => {
  /** Servers that stay in a turn for a while; the number of live ones per home is what the limiter bounds. */
  const tracked = () => {
    let active = 0;
    let max = 0;
    const perHome = new Map<string, { active: number; max: number }>();
    const onServer = (s: FakeAppServer, home: string | undefined) => {
      const key = home ?? 'machine';
      s.handlers['turn/start'] = () => {
        active++;
        max = Math.max(max, active);
        const h = perHome.get(key) ?? { active: 0, max: 0 };
        h.active++;
        h.max = Math.max(h.max, h.active);
        perHome.set(key, h);
        setTimeout(() => {
          active--;
          h.active--;
          completed(s);
        }, 60);
        return { turn: { id: 'turn-u', items: [], status: 'inProgress' } };
      };
    };
    return { onServer, max: () => max, perHome };
  };
  const fakeHomes = () => ({
    prepare: async (id: string) => join(tmpdir(), `ah-no-home-${id}`),
    changed: async () => null,
    confirm: () => undefined,
    sweepTemp: async () => undefined,
  });

  it('three turns of three subscriptions: two at a time, all three answered', async () => {
    const track = tracked();
    const t = setup({ homes: fakeHomes(), onServer: track.onServer });
    const calls = [1, 2, 3].map(() => t.p.utilityGenerate(cmd({ subscription: { id: randomUUID(), provider: 'codex', token: '{}' } })));
    expect(await Promise.all(calls)).toEqual([{ text: 'ok' }, { text: 'ok' }, { text: 'ok' }]);
    expect(track.max()).toBe(2);
  });

  it('the turns of one subscription run one after another', async () => {
    const track = tracked();
    const t = setup({ homes: fakeHomes(), onServer: track.onServer });
    const id = randomUUID();
    const calls = [1, 2, 3].map(() => t.p.utilityGenerate(cmd({ subscription: { id, provider: 'codex', token: '{}' } })));
    await Promise.all(calls);
    expect(track.max()).toBe(1);
    expect(t.servers).toHaveLength(3);
  });

  it('a turn that failed passes its place on', async () => {
    const track = tracked();
    let n = 0;
    const t = setup({
      homes: fakeHomes(),
      onServer: (s, home) => {
        track.onServer(s, home);
        if (++n === 1) s.handlers['turn/start'] = () => ({ turn: { id: 'turn-u', items: [], status: 'failed' } });
        if (n === 1)
          s.handlers['thread/start'] = () => {
            throw new Error('boom');
          };
      },
    });
    const id = randomUUID();
    const a = t.p.utilityGenerate(cmd({ subscription: { id, provider: 'codex', token: '{}' } })).catch((e: unknown) => e);
    const b = t.p.utilityGenerate(cmd({ subscription: { id, provider: 'codex', token: '{}' } }));
    expect(await a).toMatchObject({ code: 'generation_failed' });
    expect(await b).toEqual({ text: 'ok' });
  });
});

describe('Codex utility turn: the rotated token after a failed turn (L4)', () => {
  it('a turn that failed still sends the credential the CLI rotated', async () => {
    const homes = {
      prepare: async () => join(tmpdir(), 'ah-no-home'),
      changed: async () => '{"rotated":true}',
      confirm: () => undefined,
      sweepTemp: async () => undefined,
    };
    const t = setup({
      homes,
      onServer: s => {
        s.handlers['turn/start'] = () => {
          setTimeout(
            () => s.notify('turn/completed', { threadId: 'thread-u', turn: { id: 'turn-u', status: 'failed', error: { message: 'overloaded', codexErrorInfo: 'serverOverloaded' }, durationMs: 1 } }),
            5,
          );
          return { turn: { id: 'turn-u', items: [], status: 'inProgress' } };
        };
      },
    });
    await expect(t.p.utilityGenerate(cmd({ subscription: { id: 'sub-1', provider: 'codex', token: '{}' } }))).rejects.toMatchObject({ code: 'generation_failed' });
    expect(t.sent).toEqual([{ type: 'provider.credential.update', payload: { subscriptionId: 'sub-1', credential: '{"rotated":true}' } }]);
  });

  it('and after a timeout', async () => {
    const homes = {
      prepare: async () => join(tmpdir(), 'ah-no-home'),
      changed: async () => '{"rotated":true}',
      confirm: () => undefined,
      sweepTemp: async () => undefined,
    };
    const t = setup({
      homes,
      timeoutMs: 50,
      onServer: s => {
        s.handlers['turn/start'] = () => ({ turn: { id: 'turn-u', items: [], status: 'inProgress' } });
      },
    });
    await expect(t.p.utilityGenerate(cmd({ subscription: { id: 'sub-1', provider: 'codex', token: '{}' } }))).rejects.toMatchObject({ code: 'timeout' });
    expect(t.sent).toHaveLength(1);
  });
});
