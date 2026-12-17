// compute-providers 5.6 (D8): git of a managed machine gets the credentials of the user from the hub through the helper and the socket of the
// agent — a real `git clone` from a local HTTPS host with Basic auth; no file on disk holds the token; a host the hub refuses gets nothing; a
// credential git rejects goes back to the hub as `git.credential.reject`; the token is cut out of the texts of git.
import { execFile } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { createLogger } from '../log.js';
import { cloneWorkspace } from '../workspace/clone.js';
import { redact } from '../workspace/git.js';
import { GitCredentialServer, gitSocketPath, applyGitIdentity, type GitCredentialReply } from './credentials.js';
import { findOpenssl, machineGitEnv, startGitHost, type GitHost } from './testGitServer.js';

const run = promisify(execFile);
const HELPER = fileURLToPath(new URL('../../scripts/git-credential-agent-hub.mjs', import.meta.url));
const TOKEN = 'fake-git-SECRET-token-0123456789';
const OPENSSL = findOpenssl();
const log = createLogger({ level: 'error', write: () => undefined });

/** Every file under `dir` whose bytes contain `needle`. */
function filesWith(dir: string, needle: string): string[] {
  if (!existsSync(dir)) return [];
  const hits: string[] = [];
  for (const entry of readdirSync(dir, { recursive: true }) as string[]) {
    const path = join(dir, entry);
    try {
      if (statSync(path).isFile() && readFileSync(path).includes(needle)) hits.push(path);
    } catch {
      // a socket or a file that went away
    }
  }
  return hits;
}

describe.skipIf(!OPENSSL)('git credentials of a managed machine (helper ↔ agent ↔ hub)', () => {
  let host: GitHost;
  let base: string;
  let home: string;
  let runDir: string;
  let creds: GitCredentialServer;
  /** What the fake hub got and how it answers. */
  const requests: Array<{ type: string; payload: Record<string, unknown> }> = [];
  let answer: (p: Record<string, unknown>) => GitCredentialReply = () => ({});

  beforeAll(async () => {
    host = await startGitHost({ user: 'alice', token: TOKEN, names: ['notes', 'app'], openssl: OPENSSL! });
  }, 120_000);
  afterAll(async () => {
    await host?.close();
  });

  const setup = async () => {
    base = mkdtempSync(join(tmpdir(), 'agent-gitcred-'));
    home = join(base, 'home');
    runDir = join(base, 'run');
    for (const d of [home, runDir]) (await import('node:fs')).mkdirSync(d, { recursive: true, mode: 0o700 });
    requests.length = 0;
    creds = new GitCredentialServer({
      runDir,
      log,
      send: (type, payload, extra) => {
        requests.push({ type, payload: payload as Record<string, unknown> });
        if (type === 'git.credential.request') setImmediate(() => creds.onReply(extra!.id!, answer(payload as Record<string, unknown>)));
        return true;
      },
    });
    await creds.start();
    return machineGitEnv({ home, runDir, caFile: host.caFile, helper: HELPER });
  };
  afterEach(async () => {
    await creds?.stop();
    if (base) rmSync(base, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
  });

  it('a real clone of a closed repository passes with the token of the hub; no file holds it; git names the helper of the agent', async () => {
    const env = await setup();
    answer = p => (p.protocol === 'https' && p.host === host.host ? { username: 'alice', password: TOKEN } : { reason: 'host_unknown' });
    const progress: string[] = [];
    const dir = join(home, 'notes');
    const r = await cloneWorkspace({ remote: host.remote('notes'), dir }, { log, env, secrets: () => creds.secrets(), onProgress: t => progress.push(t) });
    expect(r).toEqual({ dir, cloned: true });
    expect(readFileSync(join(dir, 'README.md'), 'utf8')).toBe('# notes\n');
    // the hub was asked with the protocol, the host and the path of the repository (credential.useHttpPath)
    expect(requests.find(m => m.type === 'git.credential.request')?.payload).toEqual({ protocol: 'https', host: host.host, path: 'notes.git' });
    expect(filesWith(home, TOKEN)).toEqual([]);
    expect(filesWith(runDir, TOKEN)).toEqual([]);
    expect(progress.some(t => /Cloning into/.test(t))).toBe(true);
    expect(progress.join('\n')).not.toContain(TOKEN);
    const { stdout } = await run('git', ['config', '--get-all', 'credential.helper'], { env });
    expect(stdout).toContain('git-credential-agent-hub');
    // the remote of the clone carries no credentials either
    expect(readFileSync(join(dir, '.git', 'config'), 'utf8')).not.toContain(TOKEN);
  });

  it('a host the hub refuses gets an empty answer: git fails with an authentication error, the clone fails with clone_auth_failed', async () => {
    const env = await setup();
    answer = () => ({ reason: 'host_unknown' });
    const error = await cloneWorkspace({ remote: host.remote('app'), dir: join(home, 'app') }, { log, env, secrets: () => creds.secrets(), onProgress: () => undefined }).then(
      () => null,
      (e: unknown) => e as { code: string; message: string },
    );
    expect(error?.code).toBe('clone_auth_failed');
    expect(error?.message).toMatch(/^git clone: /);
    expect(existsSync(join(home, 'app'))).toBe(false);
    expect(requests.some(m => m.type === 'git.credential.reject')).toBe(false);
  });

  it('a credential the host rejects goes back to the hub as git.credential.reject; the error does not show the token', async () => {
    const env = await setup();
    const wrong = 'fake-git-WRONG-token-9876543210';
    answer = () => ({ username: 'alice', password: wrong });
    const error = await cloneWorkspace({ remote: host.remote('app'), dir: join(home, 'app') }, { log, env, secrets: () => creds.secrets(), onProgress: () => undefined }).then(
      () => null,
      (e: unknown) => e as { code: string; message: string },
    );
    expect(error?.code).toBe('clone_auth_failed');
    expect(error?.message).not.toContain(wrong);
    expect(requests.filter(m => m.type === 'git.credential.reject').map(m => m.payload)).toEqual([{ host: host.host }]);
    expect(creds.secrets()).toContain(wrong);
    expect(filesWith(home, wrong)).toEqual([]);
  });

  it('the helper answers nothing for store, and without the socket of the agent', async () => {
    const env = await setup();
    const helper = (op: string, input: string, extra: NodeJS.ProcessEnv = {}) =>
      new Promise<string>((resolve, reject) => {
        const child = execFile(process.execPath, [HELPER, op], { env: { ...env, ...extra } }, (err, stdout) => (err ? reject(err) : resolve(stdout)));
        child.stdin!.end(input);
      });
    answer = () => ({ username: 'alice', password: TOKEN });
    const fill = `protocol=https\nhost=${host.host}\npath=notes.git\n\n`;
    expect(await helper('get', fill)).toBe(`username=alice\npassword=${TOKEN}\n`);
    expect(await helper('store', `${fill.trim()}\nusername=alice\npassword=${TOKEN}\n\n`)).toBe('');
    expect(requests.filter(m => m.type === 'git.credential.request')).toHaveLength(1);
    expect(await helper('get', fill, { AGENT_HUB_RUN_DIR: join(base, 'no-such-run') })).toBe('');
    expect(filesWith(home, TOKEN)).toEqual([]);
  });

  it('without AGENT_HUB_RUN_DIR (git started outside the agent) the helper asks in the default run folder of the agent', async () => {
    const env = await setup();
    // os.tmpdir() of the helper and of the agent: TMPDIR on Linux and macOS, TEMP and TMP on Windows
    const tmp = join(base, 'tmp');
    const outside: NodeJS.ProcessEnv = { ...env, TMPDIR: tmp, TEMP: tmp, TMP: tmp };
    delete outside.AGENT_HUB_RUN_DIR;
    const runDirDefault = join(tmp, `agent-hub-run-${process.getuid?.() ?? 'user'}`);
    mkdirSync(runDirDefault, { recursive: true, mode: 0o700 });
    const agent = new GitCredentialServer({
      runDir: runDirDefault,
      log,
      send: (type, payload, extra) => {
        requests.push({ type, payload: payload as Record<string, unknown> });
        if (type === 'git.credential.request') setImmediate(() => agent.onReply(extra!.id!, answer(payload as Record<string, unknown>)));
        return true;
      },
    });
    await agent.start();
    try {
      const helper = () =>
        new Promise<string>((resolve, reject) => {
          const child = execFile(process.execPath, [HELPER, 'get'], { env: outside }, (err, stdout) => (err ? reject(err) : resolve(stdout)));
          child.stdin!.end(`protocol=https\nhost=${host.host}\npath=notes.git\n\n`);
        });
      answer = () => ({ username: 'alice', password: TOKEN });
      expect(await helper()).toBe(`username=alice\npassword=${TOKEN}\n`);
      expect(requests.filter(m => m.type === 'git.credential.request')).toHaveLength(1);
      if (process.platform !== 'win32') {
        // a default folder open to others is not the agent's: the helper does not ask there
        chmodSync(runDirDefault, 0o755);
        expect(await helper()).toBe('');
        expect(requests.filter(m => m.type === 'git.credential.request')).toHaveLength(1);
      }
    } finally {
      await agent.stop();
    }
  });

  it.skipIf(process.platform === 'win32')('the socket is readable by its user only (0600) in the private run folder', async () => {
    await setup();
    expect(statSync(gitSocketPath(runDir)).mode & 0o777).toBe(0o600);
  });
});

describe('the pieces of the credential path', () => {
  // the helper and the agent meet on the same path in every clone above (a named pipe on Windows, a socket file elsewhere)
  it('the socket of the agent: git.sock in the run folder, a named pipe derived from it on Windows', async () => {
    expect(gitSocketPath('/run/agent', 'linux')).toBe(join('/run/agent', 'git.sock'));
    expect(gitSocketPath('C:\\run', 'win32')).toMatch(/^\\\\\.\\pipe\\agent-hub-git-[0-9a-f]{16}$/);
  });

  it('a request without a connection to the hub, or unanswered, gets no password', async () => {
    const offline = new GitCredentialServer({ runDir: tmpdir(), log, send: () => false });
    expect(await offline.request({ protocol: 'https', host: 'git.example.com' })).toEqual({ reason: 'unavailable' });
    const silent = new GitCredentialServer({ runDir: tmpdir(), log, send: () => true, timeoutMs: 50 });
    expect(await silent.request({ protocol: 'https', host: 'git.example.com' })).toEqual({ reason: 'unavailable' });
  });

  it('redact cuts a secret and its URL-encoded form', () => {
    expect(redact('https://alice:p%40ss@h/x and p@ss', ['p@ss'])).toBe('https://alice:***@h/x and ***');
    expect(redact('nothing', [''])).toBe('nothing');
  });

  it('the author of the commits: set only what the user has not set', async () => {
    const seen: string[][] = [];
    const keys = await applyGitIdentity({ name: 'Alice', email: 'alice@example.com' }, async args => {
      seen.push(args);
      if (args[2] === '--get') return args[3] === 'user.name' ? { code: 0, stdout: 'Own Name\n' } : { code: 1, stdout: '' };
      return { code: 0, stdout: '' };
    });
    expect(keys).toEqual(['user.email']);
    expect(seen).toContainEqual(['config', '--global', 'user.email', 'alice@example.com']);
    expect(seen.some(a => a[2] === 'user.name')).toBe(false);
  });
});
