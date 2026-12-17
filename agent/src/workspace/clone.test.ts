// compute-providers 6.2 (D9): `workspace.clone` of a managed agent — the clone goes through the credential helper, its progress reaches the hub
// as `workspace.clone.progress` of the command, a folder that exists is never touched, failures carry the code and the last lines of git.
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { workspaceCloneResultSchema } from '@agent-hub/shared';
import { createLogger } from '../log.js';
import { findOpenssl, machineGitEnv, startGitHost, type GitHost } from '../git/testGitServer.js';
import { startFakeHub, startManagedAgent, type FakeHub } from '../managed/fakeHub.js';
import { cloneWorkspace, expandHome } from './clone.js';
import { gitMessage, isAuthFailure } from './git.js';

const HELPER = fileURLToPath(new URL('../../scripts/git-credential-agent-hub.mjs', import.meta.url));
const TOKEN = 'fake-git-CLONE-token-0123456789';
const OPENSSL = findOpenssl();
const log = createLogger({ level: 'error', write: () => undefined });
const quiet = { log, secrets: () => [], onProgress: () => undefined };

describe('cloneWorkspace without the network', () => {
  let base = '';
  afterEach(() => {
    if (base) rmSync(base, { recursive: true, force: true });
    base = '';
  });

  it('a folder that exists is not touched: nothing runs, its files stay', async () => {
    base = mkdtempSync(join(tmpdir(), 'agent-clone-'));
    const dir = join(base, 'notes');
    mkdirSync(dir);
    writeFileSync(join(dir, 'mine.txt'), 'keep me');
    const r = await cloneWorkspace({ remote: 'https://git.invalid/alice/notes.git', dir }, { ...quiet, gitBin: 'no-such-git-binary' });
    expect(r).toEqual({ dir, cloned: false });
    expect(workspaceCloneResultSchema.safeParse(r).success).toBe(true);
    expect(readFileSync(join(dir, 'mine.txt'), 'utf8')).toBe('keep me');
  });

  it('a file in the place of the folder is an error, not a clone', async () => {
    base = mkdtempSync(join(tmpdir(), 'agent-clone-'));
    const dir = join(base, 'notes');
    writeFileSync(dir, 'a file');
    await expect(cloneWorkspace({ remote: 'https://git.invalid/alice/notes.git', dir }, quiet)).rejects.toMatchObject({ code: 'not_a_directory' });
  });

  it.each(['http://git.example.com/a.git', 'ssh://git@git.example.com/a.git', 'file:///etc', 'https://user:pw@git.example.com/a.git', ''])('refuses the remote %j', async remote => {
    await expect(cloneWorkspace({ remote, dir: join(tmpdir(), 'never') }, quiet)).rejects.toMatchObject({ code: 'invalid_remote' });
  });

  it('refuses a folder that is not an absolute local path', async () => {
    await expect(cloneWorkspace({ remote: 'https://git.example.com/a.git', dir: 'relative/dir' }, quiet)).rejects.toMatchObject({ code: 'bad_path' });
  });

  it('~ is the home directory of the machine', () => {
    expect(expandHome('~/notes', '/home/agent')).toBe(join('/home/agent', 'notes'));
    expect(expandHome('~', '/home/agent')).toBe('/home/agent');
    expect(expandHome('/srv/x', '/home/agent')).toBe('/srv/x');
    expect(expandHome('~/x')).toBe(join(homedir(), 'x'));
  });

  it('the texts of git: the last lines, an authentication failure told apart', () => {
    expect(gitMessage(['clone'], 'Cloning into x...\nremote: HTTP Basic: Access denied\nfatal: Authentication failed for https://h/x.git\n')).toBe(
      'git clone: Cloning into x... remote: HTTP Basic: Access denied fatal: Authentication failed for https://h/x.git',
    );
    expect(isAuthFailure('fatal: could not read Username for https://h: terminal prompts disabled')).toBe(true);
    expect(isAuthFailure("fatal: repository 'https://h/x.git/' not found")).toBe(false);
  });
});

describe.skipIf(!OPENSSL)('workspace.clone over the connection of a managed agent', () => {
  let host: GitHost;
  let hub: FakeHub | null = null;
  let dispose: (() => Promise<void>) | null = null;
  let base = '';
  beforeAll(async () => {
    host = await startGitHost({ user: 'alice', token: TOKEN, names: ['notes'], openssl: OPENSSL! });
  }, 120_000);
  afterAll(async () => {
    await host?.close();
  });
  afterEach(async () => {
    await dispose?.();
    await hub?.close();
    dispose = null;
    hub = null;
    if (base) rmSync(base, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
  });

  const agent = async () => {
    base = mkdtempSync(join(tmpdir(), 'agent-clone-wire-'));
    const home = join(base, 'home');
    const runDir = join(base, 'run');
    mkdirSync(home, { recursive: true });
    hub = await startFakeHub();
    const cloneEnv = machineGitEnv({ home, runDir, caFile: host.caFile, helper: HELPER });
    const a = await startManagedAgent(hub, { managed: { machineId: 'm-1', runDir }, ptyLoad: async () => null, cloneEnv });
    dispose = a.dispose;
    // the hub answers the credential requests of the machine with the token of its owner
    const answered = new Set<string>();
    const timer = setInterval(() => {
      for (const m of hub!.seen) {
        if (m.type !== 'git.credential.request' || !m.id || answered.has(m.id)) continue;
        answered.add(m.id);
        hub!.message('git.credential.reply', m.payload.host === host.host ? { username: 'alice', password: TOKEN } : { reason: 'host_unknown' }, { re: m.id });
      }
    }, 10);
    const prev = dispose;
    dispose = async () => {
      clearInterval(timer);
      await prev();
    };
    return { home };
  };

  it('clones the home repository with progress of the command, then leaves the existing folder alone', async () => {
    const { home } = await agent();
    const dir = join(home, 'notes');
    const r = await hub!.command('workspace.clone', { remote: host.remote('notes'), dir });
    expect(r).toMatchObject({ type: 'cmd.ok', payload: { result: { dir, cloned: true } } });
    expect(existsSync(join(dir, 'README.md'))).toBe(true);
    const progress = hub!.seen.filter(m => m.type === 'workspace.clone.progress');
    expect(progress.length).toBeGreaterThan(0);
    expect(progress.every(m => m.payload.cmdId === r.re)).toBe(true);
    // the agent never sends the token back to the hub
    expect(JSON.stringify(hub!.seen)).not.toContain(TOKEN);
    const again = await hub!.command('workspace.clone', { remote: host.remote('notes'), dir });
    expect(again).toMatchObject({ type: 'cmd.ok', payload: { result: { dir, cloned: false } } });
  });

  it('a repository the host does not have fails with clone_failed and the text of git', async () => {
    const { home } = await agent();
    const r = await hub!.command('workspace.clone', { remote: host.remote('nothing-here'), dir: join(home, 'nothing-here') });
    expect(r).toMatchObject({ type: 'cmd.error', payload: { code: 'clone_failed' } });
    expect(String(r.payload.message)).toMatch(/^git clone: /);
    expect(existsSync(join(home, 'nothing-here'))).toBe(false);
  });
});
