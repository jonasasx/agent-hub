// Git credentials of a managed machine (change compute-providers, design D8): the agent listens on a socket in its private run folder
// (`$AGENT_HUB_RUN_DIR/git.sock`, the folder 0700, the socket 0600); the credential helper of git passes `get` and `erase` to it, and the agent
// asks the hub over its connection (`git.credential.request` → `git.credential.reply`) or tells it git refused a credential
// (`git.credential.reject`). The token lives in memory only, for the time of the answer, and is never logged; the values served recently are
// kept to cut them out of the errors of a clone.
// Requirement: Выдача учётных данных git на управляемой машине; Автор коммитов
import { execFile } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { chmodSync, existsSync, rmSync } from 'node:fs';
import { createServer, type Server, type Socket } from 'node:net';
import { join, resolve } from 'node:path';
import type { GitIdentity, PayloadOf, HubMessage } from '@agent-hub/shared';
import type { Logger } from '../log.js';

export type GitCredentialReply = PayloadOf<HubMessage, 'git.credential.reply'>;

/** The hub answers within its own limits; past this the helper gets nothing and git goes on without credentials. */
export const GIT_CREDENTIAL_TIMEOUT_MS = 20_000;
/** A served password is cut out of the texts of git this long. */
const SECRET_MEMORY_MS = 15 * 60_000;
const LINE_MAX = 64 * 1024;

/** The socket of the agent: `<runDir>/git.sock`; on Windows (the tests of the agent) a named pipe derived from the folder. Twin of the helper's. */
export function gitSocketPath(runDir: string, platform: NodeJS.Platform = process.platform): string {
  if (platform === 'win32') {
    const hash = createHash('sha256').update(resolve(runDir)).digest('hex').slice(0, 16);
    return `\\\\.\\pipe\\agent-hub-git-${hash}`;
  }
  return join(runDir, 'git.sock');
}

export interface GitCredentialServerOptions {
  runDir: string;
  /** Sends an agent → hub message; false — no connection. */
  send: (type: string, payload: unknown, extra?: { id?: string }) => boolean;
  log: Logger;
  timeoutMs?: number;
  now?: () => number;
}

interface HelperRequest {
  op: 'get' | 'erase';
  protocol: string;
  host: string;
  path?: string;
}

export class GitCredentialServer {
  private server: Server | null = null;
  private readonly pending = new Map<string, { resolve: (r: GitCredentialReply) => void; timer: NodeJS.Timeout }>();
  private readonly served = new Map<string, number>();
  private readonly now: () => number;

  constructor(private readonly o: GitCredentialServerOptions) {
    this.now = o.now ?? Date.now;
  }

  get socketPath(): string {
    return gitSocketPath(this.o.runDir);
  }

  /** Listens on the socket; a stale socket file of an earlier process is removed first. */
  async start(): Promise<void> {
    const path = this.socketPath;
    if (process.platform !== 'win32' && existsSync(path)) rmSync(path, { force: true });
    const server = createServer(socket => this.onConnection(socket));
    await new Promise<void>((resolveListen, reject) => {
      server.once('error', reject);
      server.listen(path, () => {
        server.off('error', reject);
        resolveListen();
      });
    });
    if (process.platform !== 'win32') chmodSync(path, 0o600);
    server.on('error', err => this.o.log.warn('git credential socket error', { error: err.message }));
    this.server = server;
    this.o.log.info('git credential socket listening', { path });
  }

  async stop(): Promise<void> {
    this.failAll();
    const server = this.server;
    this.server = null;
    if (server) await new Promise<void>(r => server.close(() => r()));
    if (process.platform !== 'win32') rmSync(this.socketPath, { force: true });
  }

  /** `git.credential.reply` of the hub (`re` — the id of the request). */
  onReply(re: string, reply: GitCredentialReply): void {
    const p = this.pending.get(re);
    if (!p) return;
    this.pending.delete(re);
    clearTimeout(p.timer);
    p.resolve(reply);
  }

  /** The connection to the hub is lost: the waiting helpers get nothing. */
  failAll(): void {
    for (const [id, p] of this.pending) {
      clearTimeout(p.timer);
      p.resolve({ reason: 'unavailable' });
      this.pending.delete(id);
    }
  }

  /** The passwords served in the last 15 minutes: cut out of every text of git the agent passes on. */
  secrets(): string[] {
    const now = this.now();
    for (const [value, at] of this.served) if (now - at > SECRET_MEMORY_MS) this.served.delete(value);
    return [...this.served.keys()];
  }

  /** Asks the hub for the credential of a URL (`git.credential.request`); a refusal, a timeout or no connection — a reply without a password. */
  request(r: { protocol: string; host: string; path?: string }): Promise<GitCredentialReply> {
    const id = randomUUID();
    return new Promise(resolveReply => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        resolveReply({ reason: 'unavailable' });
      }, this.o.timeoutMs ?? GIT_CREDENTIAL_TIMEOUT_MS);
      timer.unref();
      this.pending.set(id, { resolve: resolveReply, timer });
      const payload = { protocol: r.protocol, host: r.host, ...(r.path ? { path: r.path } : {}) };
      if (!this.o.send('git.credential.request', payload, { id })) {
        clearTimeout(timer);
        this.pending.delete(id);
        resolveReply({ reason: 'unavailable' });
      }
    });
  }

  private onConnection(socket: Socket): void {
    let raw = '';
    let handled = false;
    socket.setEncoding('utf8');
    socket.on('error', () => socket.destroy());
    socket.on('data', chunk => {
      if (handled) return;
      raw += chunk;
      const end = raw.indexOf('\n');
      if (end < 0 && raw.length < LINE_MAX) return;
      handled = true;
      const request = parseRequest(end < 0 ? raw : raw.slice(0, end));
      void this.answer(request).then(
        reply => socket.end(`${JSON.stringify(reply)}\n`),
        () => socket.end('{}\n'),
      );
    });
  }

  private async answer(r: HelperRequest | null): Promise<{ username?: string; password?: string }> {
    if (!r) return {};
    if (r.op === 'erase') {
      // git tried the credential and the host refused it: the hub marks it, nothing is deleted
      this.o.log.info('git refused a credential', { host: r.host });
      this.o.send('git.credential.reject', { host: r.host });
      return {};
    }
    const reply = await this.request(r);
    if (!reply.password) {
      this.o.log.info('no git credential for the host', { host: r.host, reason: reply.reason ?? 'none' });
      return {};
    }
    this.served.set(reply.password, this.now());
    return { ...(reply.username ? { username: reply.username } : {}), password: reply.password };
  }
}

function parseRequest(line: string): HelperRequest | null {
  try {
    const v = JSON.parse(line) as Record<string, unknown>;
    if ((v.op !== 'get' && v.op !== 'erase') || typeof v.host !== 'string' || !v.host || v.host.length > 255) return null;
    const protocol = typeof v.protocol === 'string' ? v.protocol.slice(0, 20) : '';
    if (!protocol) return null;
    const path = typeof v.path === 'string' && v.path ? v.path.slice(0, 2000) : undefined;
    return { op: v.op, protocol, host: v.host, ...(path ? { path } : {}) };
  } catch {
    return null;
  }
}

export type GitRunner = (args: string[]) => Promise<{ code: number; stdout: string }>;

/** `git <args>` with the global config of this user; a missing git is a failed run. */
export const runGitConfig: GitRunner = args =>
  new Promise(resolveRun => {
    execFile('git', args, { windowsHide: true, timeout: 15_000 }, (err, stdout) => {
      const exit = (err as { code?: unknown } | null)?.code;
      const code = !err ? 0 : typeof exit === 'number' ? exit : 1;
      resolveRun({ code, stdout: String(stdout) });
    });
  });

/**
 * The author of the commits of the machine (`welcome.managed.gitIdentity`, D8): `user.name` and `user.email` of the global config, each only
 * when the user has not set one on the machine. Returns the keys it set.
 */
export async function applyGitIdentity(identity: GitIdentity, run: GitRunner = runGitConfig): Promise<string[]> {
  const set: string[] = [];
  for (const [key, value] of [
    ['user.name', identity.name],
    ['user.email', identity.email],
  ] as const) {
    const current = await run(['config', '--global', '--get', key]);
    if (current.code === 0 && current.stdout.trim()) continue;
    const r = await run(['config', '--global', key, value]);
    if (r.code === 0) set.push(key);
  }
  return set;
}
