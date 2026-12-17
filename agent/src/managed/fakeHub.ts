// A hub for the tests of the managed agent (compute-providers): a WebSocket server that welcomes the hello with what the test gives, records
// what the agent sends and lets the test send commands and wait for their answers. It speaks only the shared protocol.
import { randomUUID } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { WebSocketServer, type WebSocket } from 'ws';
import { envelope } from '@agent-hub/shared';
import { createAgent, type Agent, type AgentOptions } from '../agent.js';
import { createLogger } from '../log.js';

export interface Seen {
  type: string;
  id?: string;
  re?: string;
  payload: Record<string, unknown>;
}

export interface FakeHub {
  port: number;
  url: string;
  seen: Seen[];
  /** Sends a hub message; a command gets an id, its answer (cmd.ok / cmd.error) resolves the promise. */
  command(type: string, payload: unknown): Promise<Seen>;
  message(type: string, payload: unknown, extra?: { id?: string; re?: string }): void;
  waitFor(pred: (m: Seen) => boolean, ms?: number): Promise<Seen>;
  /** Cuts the connection of the agent without a close handshake (a lost network); the agent connects again after its backoff. */
  drop(): void;
  close(): Promise<void>;
}

export async function startFakeHub(welcome: Record<string, unknown> = {}): Promise<FakeHub> {
  const seen: Seen[] = [];
  const wss = new WebSocketServer({ port: 0, host: '127.0.0.1' });
  let socket: WebSocket | null = null;
  const waiters: Array<{ pred: (m: Seen) => boolean; resolve: (m: Seen) => void }> = [];
  wss.on('connection', ws => {
    socket = ws;
    ws.on('message', (data, binary) => {
      if (binary) return;
      const m = JSON.parse(String(data)) as Seen;
      seen.push(m);
      for (const w of [...waiters]) {
        if (!w.pred(m)) continue;
        waiters.splice(waiters.indexOf(w), 1);
        w.resolve(m);
      }
      if (m.type === 'hello') ws.send(JSON.stringify(envelope('welcome', { runnerId: 'machine-1', protocol: '1.27', cursors: [], ...welcome })));
    });
  });
  await new Promise<void>(resolve => wss.once('listening', resolve));
  const port = (wss.address() as { port: number }).port;
  const waitFor = (pred: (m: Seen) => boolean, ms = 15_000): Promise<Seen> => {
    const hit = seen.find(pred);
    if (hit) return Promise.resolve(hit);
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('the fake hub did not get the expected message in time')), ms);
      waiters.push({
        pred,
        resolve: m => {
          clearTimeout(timer);
          resolve(m);
        },
      });
    });
  };
  const message = (type: string, payload: unknown, extra: { id?: string; re?: string } = {}) => {
    if (!socket) throw new Error('no agent is connected');
    socket.send(JSON.stringify(envelope(type, payload, extra)));
  };
  return {
    port,
    url: `ws://127.0.0.1:${port}/ws/agent`,
    seen,
    message,
    waitFor,
    command(type, payload) {
      const id = randomUUID();
      const answer = waitFor(m => m.re === id && (m.type === 'cmd.ok' || m.type === 'cmd.error'), 60_000);
      message(type, payload, { id });
      return answer;
    },
    drop() {
      socket?.terminate();
      socket = null;
    },
    close: () => new Promise<void>(resolve => wss.close(() => resolve())),
  };
}

/** An agent connected to the fake hub, welcomed; its folders live in a temporary root. */
export async function startManagedAgent(hub: FakeHub, o: Partial<AgentOptions> = {}): Promise<{ agent: Agent; root: string; dispose(): Promise<void> }> {
  const root = await mkdtemp(join(tmpdir(), 'agent-managed-'));
  const agent = createAgent({
    hubUrl: hub.url,
    token: 'test-token',
    vaultRoot: null,
    claudeProjectsDir: join(root, 'claude', 'projects'),
    stateDir: join(root, 'state'),
    codexBin: null,
    watch: false,
    backoff: { minMs: 60_000, maxMs: 60_000 },
    log: createLogger({ level: 'error', write: () => undefined }),
    ...o,
  });
  await agent.start();
  await hub.waitFor(m => m.type === 'hello');
  // the welcome is handled once the agent answers anything after it; a round trip of a harmless command makes sure
  await hub.command('machine.sleep.cancel', {});
  return {
    agent,
    root,
    async dispose() {
      await agent.stop(100);
      await rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
    },
  };
}
