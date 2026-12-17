// compute-providers 7.2 (design D7): `WS /ws/terminal/:machineId` on the `process` provider — the owner with a cookie and an allowed Origin; another user's,
// a missing and an ordinary machine are refused alike; a sleeping machine is woken; input and output go through the agent; `exit` closes with 4002
// session_ended; the sleep of the machine closes with 4001 machine_asleep; an open terminal is a wake reason. Neither input nor output reaches the log.
// Requirements: Терминал управляемой машины; Закрытие терминала
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { WebSocket } from 'ws';
import { TerminalCloseCode } from '@agent-hub/shared';
import { startManagedHub, type ManagedTestHub } from '../test/managed.js';
import { PUBLIC_URL, waitFor } from '../test/harness.js';

interface Term {
  ws: WebSocket;
  text: string[];
  output: () => string;
  opened: Promise<number | null>;
  closed: Promise<{ code: number; reason: string }>;
}

describe('terminal of a managed machine (integration, process provider)', () => {
  let t: ManagedTestHub;
  const logs: string[] = [];
  let poolId: string;

  beforeAll(async () => {
    t = await startManagedHub({ logStream: { write: line => void logs.push(line) } });
    poolId = (await t.createPool()).id;
  });
  afterAll(async () => {
    await t.close();
  });

  function open(cookie: string, runnerId: string, opts: { origin?: string; cwd?: string } = {}): Term {
    const q = opts.cwd ? `?cwd=${encodeURIComponent(opts.cwd)}&cols=100&rows=30` : '?cols=100&rows=30';
    const ws = new WebSocket(`${t.wsBase}/ws/terminal/${runnerId}${q}`, { headers: { Origin: opts.origin ?? PUBLIC_URL, Cookie: `ah_session=${cookie}` } });
    const text: string[] = [];
    const bytes: Buffer[] = [];
    ws.on('message', (d, binary) => (binary ? bytes.push(d as Buffer) : text.push(d.toString())));
    const opened = new Promise<number | null>(resolve => {
      ws.on('open', () => resolve(null));
      ws.on('unexpected-response', (_req, res) => resolve(res.statusCode ?? 0));
      ws.on('error', () => resolve(0));
    });
    const closed = new Promise<{ code: number; reason: string }>(r => ws.on('close', (code, reason) => r({ code, reason: reason.toString() })));
    return { ws, text, opened, closed, output: () => Buffer.concat(bytes).toString('utf8') };
  }

  it('another user, a missing machine, a bad Origin and no cookie are refused alike', async () => {
    const owner = await t.loginAs('term-owner@example.com');
    const m = await t.machineOf(owner, poolId);
    const other = await t.loginAs('term-other@example.com');
    expect(await open(other, m.id).opened).toBe(404);
    expect(await open(owner, 'r-nosuchmach').opened).toBe(404);
    expect(await open(owner, m.id, { origin: 'https://evil.example' }).opened).toBe(403);
    expect(await open('nope', m.id).opened).toBe(401);
  });

  it('wakes the machine, runs the shell through the agent, is a wake reason, `exit` → 4002 session_ended', async () => {
    const cookie = await t.loginAs('term@example.com');
    const m = await t.machineOf(cookie, poolId);
    const term = open(cookie, m.id, { cwd: '/home/agent/app' });
    expect(await term.opened).toBeNull();
    await waitFor(() => term.text.some(x => x.includes('"ready"')), 20_000);
    expect(term.text[0]).toBe(JSON.stringify({ type: 'status', status: 'waking' }));
    expect(term.output()).toContain('fake shell in /home/agent/app');
    term.ws.send(JSON.stringify({ type: 'input', data: 'git status secret-input' }));
    await waitFor(() => term.output().includes('git status secret-input'));
    term.ws.send(JSON.stringify({ type: 'resize', cols: 120, rows: 40 }));
    await waitFor(async () => (await t.hub.managed.refresh(m.id)).some(r => r.kind === 'terminal'));
    // a machine with an open terminal does not fall asleep by the timer
    expect(await t.hub.managed.tick()).toEqual([]);
    term.ws.send(JSON.stringify({ type: 'input', data: 'exit\r' }));
    expect(await term.closed).toEqual({ code: TerminalCloseCode.SessionEnded, reason: 'session_ended' });
    await waitFor(async () => (await t.hub.managed.refresh(m.id)).every(r => r.kind !== 'terminal'));
    expect(logs.join('\n')).not.toContain('secret-input');
  });

  it('the sleep of the machine closes the terminal with 4001 machine_asleep', async () => {
    const cookie = await t.loginAs('term2@example.com');
    const m = await t.machineOf(cookie, poolId);
    const term = open(cookie, m.id);
    await waitFor(() => term.text.some(x => x.includes('"ready"')), 20_000);
    const busy = await t.api(cookie, 'POST', `/api/managed/machines/${m.id}/sleep`, {});
    expect(busy.statusCode).toBe(409);
    expect(busy.json().reasons).toEqual([{ kind: 'terminal', detail: '1' }]);
    await t.api(cookie, 'POST', `/api/managed/machines/${m.id}/sleep`, { force: true });
    expect(await term.closed).toEqual({ code: TerminalCloseCode.MachineAsleep, reason: 'machine_asleep' });
  });
});
