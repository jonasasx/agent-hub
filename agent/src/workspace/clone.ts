// `workspace.clone` of a managed machine (change compute-providers, design D9): the hub asks the agent to clone the home repository after hello,
// and the repository of a project before the first session in its folder. git runs with the credential helper of the machine (D8), never asks
// on a terminal, and its progress goes to the hub line by line; a folder that exists is never touched. A token is cut out of every text.
// Requirement: Клон домашнего репозитория; Клон репозитория проекта при первой сессии
import { spawn } from 'node:child_process';
import { mkdir, rm, stat } from 'node:fs/promises';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import { normalizeGitRemote, type WorkspaceCloneResult } from '@agent-hub/shared';
import { CmdError } from '../providers/common/errors.js';
import { assertLocalPath } from '../providers/common/paths.js';
import { gitMessage, isAuthFailure, redact } from './git.js';
import type { Logger } from '../log.js';

/** A clone of a big repository over a slow link: past this it is stopped. */
export const CLONE_TIMEOUT_MS = 30 * 60_000;
/** Progress lines go to the hub at most this often (the last line of the interval). */
export const CLONE_PROGRESS_EVERY_MS = 500;
const TAIL_LINES = 20;

export interface CloneOptions {
  /** A line of the progress of git (already without secrets). */
  onProgress: (text: string) => void;
  /** The credentials served recently: cut out of every text. */
  secrets: () => readonly string[];
  log: Logger;
  /** Tests: the environment of git (another global config, no system config). */
  env?: NodeJS.ProcessEnv;
  gitBin?: string;
  timeoutMs?: number;
  now?: () => number;
}

/** `~` and `~/…` of the hub are the home directory of the machine. */
export function expandHome(dir: string, home = homedir()): string {
  if (dir === '~') return home;
  if (dir.startsWith('~/')) return join(home, dir.slice(2));
  return dir;
}

const running = new Map<string, Promise<WorkspaceCloneResult>>();

/** Clones `remote` into `dir` once at a time per folder: a second request for the same folder waits for the first. */
export function cloneWorkspace(p: { remote: string; dir: string }, o: CloneOptions): Promise<WorkspaceCloneResult> {
  const dir = expandHome(p.dir);
  const current = running.get(dir);
  if (current) return current;
  const job = doClone(p.remote, dir, o).finally(() => running.delete(dir));
  running.set(dir, job);
  return job;
}

async function doClone(rawRemote: string, dir: string, o: CloneOptions): Promise<WorkspaceCloneResult> {
  let remote: string;
  try {
    remote = normalizeGitRemote(rawRemote);
  } catch (err) {
    throw new CmdError('invalid_remote', (err as Error).message);
  }
  assertLocalPath(dir);
  const existing = await stat(dir).catch(() => null);
  if (existing) {
    if (!existing.isDirectory()) throw new CmdError('not_a_directory', 'a file is in the place of the folder of the repository');
    // the folder is the user's: it is never cloned over, pulled or cleaned
    return { dir, cloned: false };
  }
  await mkdir(dirname(dir), { recursive: true });
  o.log.info('cloning a repository', { remote, dir });
  // `--`: a remote or a folder that starts with a dash is never read as an option of git
  const args = ['clone', '--progress', '--', remote, dir];
  const result = await runClone(args, o);
  if (result.code === 0) {
    o.log.info('repository cloned', { remote, dir });
    return { dir, cloned: true };
  }
  // git removes its folder after a failed clone; a timeout or a kill may leave one behind
  await rm(dir, { recursive: true, force: true }).catch(() => undefined);
  const stderr = redact(result.stderr, o.secrets());
  const message = result.timedOut ? 'git clone: timed out' : gitMessage(args, stderr);
  o.log.warn('clone failed', { remote, dir, message });
  throw new CmdError(isAuthFailure(stderr) ? 'clone_auth_failed' : 'clone_failed', message);
}

function runClone(args: string[], o: CloneOptions): Promise<{ code: number; stderr: string; timedOut: boolean }> {
  return new Promise(resolve => {
    const now = o.now ?? Date.now;
    const child = spawn(o.gitBin ?? 'git', args, {
      env: { ...(o.env ?? process.env), GIT_TERMINAL_PROMPT: '0', GIT_ASKPASS: '', SSH_ASKPASS: '', LC_ALL: 'C' },
      stdio: ['ignore', 'ignore', 'pipe'],
      windowsHide: true,
    });
    const tail: string[] = [];
    let partial = '';
    let lastSent = 0;
    let latest: string | null = null;
    let timer: NodeJS.Timeout | null = null;
    let timedOut = false;
    const flush = () => {
      timer = null;
      if (latest === null) return;
      lastSent = now();
      o.onProgress(latest);
      latest = null;
    };
    const line = (text: string) => {
      const clean = redact(text.trim(), o.secrets()).slice(0, 2000);
      if (!clean) return;
      tail.push(clean);
      if (tail.length > TAIL_LINES) tail.shift();
      latest = clean;
      const wait = lastSent + CLONE_PROGRESS_EVERY_MS - now();
      if (wait <= 0) flush();
      else if (!timer) timer = setTimeout(flush, wait);
    };
    child.stderr.setEncoding('utf8');
    child.stderr.on('data', (chunk: string) => {
      // git rewrites a progress line with \r
      const parts = (partial + chunk).split(/\r\n|\r|\n/);
      partial = parts.pop() ?? '';
      for (const p of parts) line(p);
    });
    const kill = setTimeout(() => {
      timedOut = true;
      child.kill();
    }, o.timeoutMs ?? CLONE_TIMEOUT_MS);
    kill.unref();
    let finished = false;
    const done = (code: number) => {
      if (finished) return;
      finished = true;
      clearTimeout(kill);
      if (partial) line(partial);
      if (timer) clearTimeout(timer);
      flush();
      resolve({ code, stderr: tail.join('\n'), timedOut });
    };
    child.on('error', err => {
      tail.push(err.message);
      done(1);
    });
    child.on('close', code => done(code ?? 1));
  });
}
