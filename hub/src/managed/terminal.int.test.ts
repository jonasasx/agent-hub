// compute-providers 7.2 (design D7): `WS /ws/terminal/:machineId` on the `process` provider — the owner with a cookie and an allowed Origin; another user's,
// a missing and an ordinary machine are refused alike; a sleeping machine is woken; input and output go through the agent; `exit` closes with 4002
// session_ended; the sleep of the machine closes with 4001 machine_asleep; an open terminal is a wake reason. Neither input nor output reaches the log.
// managed-machines-polish 4.1–4.3 (D2, D3): a dropped browser socket detaches the terminal, `attach=<termId>` takes it back with the output kept meanwhile
// (`skipped` past the ring), another user cannot attach, the deadline closes it (`resumed: false` after), `{type:'close'}` closes at once, a detached
// terminal keeps the machine awake until its deadline; a lost agent connection and a restart of the hub keep the shell (`echo $$` before and after).
// Requirements: Терминал управляемой машины; Закрытие терминала; Терминал живёт, пока открыта его вкладка; Переподключение терминала после обрыва
import { existsSync, readFileSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { WebSocket } from 'ws';
import { TerminalCloseCode, type TerminalServerMessage } from '@agent-hub/shared';
import { startManagedHub, type ManagedTestHub } from '../test/managed.js';
import { PUBLIC_URL, waitFor } from '../test/harness.js';
import { TerminalBridge } from './terminal.js';

interface Term {
  ws: WebSocket;
  text: string[];
  bytes: Buffer[];
  output: () => string;
  opened: Promise<number | null>;
  closed: Promise<{ code: number; reason: string }>;
}

/** The deadline of a detached terminal and its ring in this file: short enough to wait for, long enough for an attach. */
const GRACE_MS = 4000;
const RING = 4096;

describe('terminal of a managed machine (integration, process provider)', () => {
  let t: ManagedTestHub;
  const logs: string[] = [];
  let poolId: string;

  beforeAll(async () => {
    t = await startManagedHub({ logStream: { write: line => void logs.push(line) }, managed: { terminalGraceMs: GRACE_MS, terminalRingMax: RING } });
    poolId = (await t.createPool()).id;
  });
  afterAll(async () => {
    await t.close();
  });

  function open(cookie: string, runnerId: string, opts: { origin?: string; cwd?: string; attach?: string; base?: string; size?: string; close?: boolean } = {}): Term {
    const [cols, rows] = (opts.size ?? '100x30').split('x');
    const q = new URLSearchParams({ cols: cols!, rows: rows! });
    if (opts.cwd) q.set('cwd', opts.cwd);
    if (opts.attach) q.set('attach', opts.attach);
    if (opts.close) q.set('close', '1');
    const ws = new WebSocket(`${opts.base ?? t.wsBase}/ws/terminal/${runnerId}?${q.toString()}`, { headers: { Origin: opts.origin ?? PUBLIC_URL, Cookie: `ah_session=${cookie}` } });
    const text: string[] = [];
    const bytes: Buffer[] = [];
    ws.on('message', (d, binary) => (binary ? bytes.push(d as Buffer) : text.push(d.toString())));
    const opened = new Promise<number | null>(resolve => {
      ws.on('open', () => resolve(null));
      ws.on('unexpected-response', (_req, res) => resolve(res.statusCode ?? 0));
      ws.on('error', () => resolve(0));
    });
    const closed = new Promise<{ code: number; reason: string }>(r => ws.on('close', (code, reason) => r({ code, reason: reason.toString() })));
    return { ws, text, bytes, opened, closed, output: () => Buffer.concat(bytes).toString('utf8') };
  }

  /** The `ready` status of the hub. */
  async function ready(term: Term): Promise<Extract<TerminalServerMessage, { status: 'ready' }>> {
    await waitFor(() => term.text.some(x => x.includes('"ready"')), 20_000);
    return JSON.parse(term.text.find(x => x.includes('"ready"'))!) as Extract<TerminalServerMessage, { status: 'ready' }>;
  }

  /** `echo $$` of the fake shell: the pid of the shell behind the terminal. */
  async function pid(term: Term): Promise<string> {
    const before = term.output().length;
    term.ws.send(JSON.stringify({ type: 'input', data: 'echo $$\r' }));
    await waitFor(() => /pid \d+/.test(term.output().slice(before)));
    return /pid (\d+)/.exec(term.output().slice(before))![1]!;
  }

  /** The terminals the agent of the machine was told to close (`terminal.close`). */
  function closedByHub(runnerId: string): string[] {
    const file = join(t.home(runnerId), '.fake-agent', 'closed');
    return existsSync(file) ? readFileSync(file, 'utf8').split('\n').filter(Boolean) : [];
  }

  /** The sizes the agent of the machine was told for a terminal (`terminal.resize`). */
  function resizedByHub(runnerId: string, termId: string): string[] {
    const file = join(t.home(runnerId), '.fake-agent', 'resized');
    if (!existsSync(file)) return [];
    return readFileSync(file, 'utf8')
      .split('\n')
      .filter(line => line.startsWith(`${termId} `))
      .map(line => line.slice(termId.length + 1));
  }

  /** Cuts the browser socket without a close handshake (a lost network); resolves once the hub saw it. */
  async function drop(term: Term, runnerId: string): Promise<void> {
    term.ws.terminate();
    await term.closed;
    await new Promise(r => setTimeout(r, 100));
    expect(t.hub.terminals.count(runnerId)).toBe(1);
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
    const r = await ready(term);
    expect(r).toMatchObject({ type: 'status', status: 'ready', resumed: false });
    expect(r.termId).toMatch(/^[0-9a-f-]{36}$/);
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
    await ready(term);
    const busy = await t.api(cookie, 'POST', `/api/managed/machines/${m.id}/sleep`, {});
    expect(busy.statusCode).toBe(409);
    expect(busy.json().reasons).toEqual([{ kind: 'terminal', detail: '1' }]);
    await t.api(cookie, 'POST', `/api/managed/machines/${m.id}/sleep`, { force: true });
    expect(await term.closed).toEqual({ code: TerminalCloseCode.MachineAsleep, reason: 'machine_asleep' });
  });

  it('4.1: a dropped socket detaches the terminal; `attach` gets the same shell and the output of the drop; another user is refused', async () => {
    const cookie = await t.loginAs('term-attach@example.com');
    const m = await t.machineOf(cookie, poolId);
    const first = open(cookie, m.id);
    const { termId } = await ready(first);
    const shell = await pid(first);
    // the output comes while nobody is attached
    first.ws.send(JSON.stringify({ type: 'input', data: 'later 400 40 kept-while-away\r' }));
    await drop(first, m.id);
    await new Promise(r => setTimeout(r, 800));
    const other = await t.loginAs('term-attach-other@example.com');
    expect(await open(other, m.id, { attach: termId }).opened).toBe(404);
    const back = open(cookie, m.id, { attach: termId });
    expect(await ready(back)).toEqual({ type: 'status', status: 'ready', termId, resumed: true });
    // the kept output came in one frame
    expect(back.bytes).toHaveLength(1);
    expect(back.output()).toContain('kept-while-away');
    expect(await pid(back)).toBe(shell);
    expect(closedByHub(m.id)).not.toContain(termId);
    // `{type:'close'}` (the tab is closed) ends the shell at once
    back.ws.send(JSON.stringify({ type: 'close' }));
    expect((await back.closed).code).toBe(1000);
    await waitFor(() => closedByHub(m.id).includes(termId));
    expect(t.hub.terminals.count(m.id)).toBe(0);
  });

  it('A2: an attach brings the size of the tab to the shell', async () => {
    const cookie = await t.loginAs('term-attach-size@example.com');
    const m = await t.machineOf(cookie, poolId);
    const first = open(cookie, m.id);
    const { termId } = await ready(first);
    await drop(first, m.id);
    const back = open(cookie, m.id, { attach: termId, size: '132x43' });
    expect(await ready(back)).toMatchObject({ termId, resumed: true });
    await waitFor(() => resizedByHub(m.id, termId).includes('132x43'));
    back.ws.send(JSON.stringify({ type: 'close' }));
    await back.closed;
  });

  it('A3: `close=1` with the id of a detached terminal ends it at once; with an unknown id it opens nothing', async () => {
    const cookie = await t.loginAs('term-close-param@example.com');
    const m = await t.machineOf(cookie, poolId);
    const first = open(cookie, m.id);
    const { termId } = await ready(first);
    await drop(first, m.id);
    const other = await t.loginAs('term-close-param-other@example.com');
    expect(await open(other, m.id, { attach: termId, close: true }).opened).toBe(404);
    const bye = open(cookie, m.id, { attach: termId, close: true });
    expect(await bye.opened).toBeNull();
    expect(await bye.closed).toEqual({ code: 1000, reason: 'closed' });
    expect(bye.text).toEqual([]);
    await waitFor(() => closedByHub(m.id).includes(termId));
    expect(t.hub.terminals.count(m.id)).toBe(0);
    const nothing = open(cookie, m.id, { attach: 'no-such-terminal', close: true });
    expect(await nothing.closed).toEqual({ code: 1000, reason: 'closed' });
    expect(nothing.text).toEqual([]);
    expect(t.hub.terminals.count(m.id)).toBe(0);
  });

  it('an `attach` that is not the shape of a terminal id is not waited for: a new terminal opens at once', async () => {
    const cookie = await t.loginAs('term-attach-shape@example.com');
    const m = await t.machineOf(cookie, poolId);
    const term = open(cookie, m.id, { attach: 'not-a-terminal-id' });
    expect(await ready(term)).toMatchObject({ resumed: false });
    term.ws.send(JSON.stringify({ type: 'close' }));
    await term.closed;
  });

  it('4.1: output past the ring is dropped from its start and counted in `skipped`', async () => {
    const cookie = await t.loginAs('term-ring@example.com');
    const m = await t.machineOf(cookie, poolId);
    const first = open(cookie, m.id);
    const { termId } = await ready(first);
    first.ws.send(JSON.stringify({ type: 'input', data: `later 400 ${RING * 3} tail-of-output\r` }));
    await drop(first, m.id);
    await new Promise(r => setTimeout(r, 1000));
    const back = open(cookie, m.id, { attach: termId });
    const r = await ready(back);
    expect(r.resumed).toBe(true);
    expect(r.skipped).toBe(RING * 2);
    expect(back.output()).toHaveLength(RING);
    expect(back.output().endsWith('tail-of-output')).toBe(true);
    back.ws.send(JSON.stringify({ type: 'close' }));
    await back.closed;
  });

  it('4.1, 4.3: a detached terminal keeps the machine awake until its deadline; then it closes, the agent is told, `attach` opens a new shell', async () => {
    const cookie = await t.loginAs('term-expire@example.com');
    const m = await t.machineOf(cookie, poolId);
    const first = open(cookie, m.id);
    const { termId } = await ready(first);
    await drop(first, m.id);
    expect(await t.hub.managed.refresh(m.id)).toContainEqual({ kind: 'terminal', detail: '1' });
    expect(await t.hub.managed.tick()).toEqual([]);
    await waitFor(() => closedByHub(m.id).includes(termId), GRACE_MS + 5000);
    expect(t.hub.terminals.count(m.id)).toBe(0);
    expect((await t.hub.managed.refresh(m.id)).some(r => r.kind === 'terminal')).toBe(false);
    const back = open(cookie, m.id, { attach: termId });
    const r = await ready(back);
    expect(r.resumed).toBe(false);
    expect(r.termId).not.toBe(termId);
    back.ws.send(JSON.stringify({ type: 'close' }));
    await back.closed;
  });

  it('4.2: the agent connection is lost and back (`terminal.reattach`): the browser keeps its terminal and the same shell', async () => {
    const cookie = await t.loginAs('term-agent-drop@example.com');
    const m = await t.machineOf(cookie, poolId);
    t.control(m.id, 'reattach', '1');
    t.control(m.id, 'reconnect', '200');
    const term = open(cookie, m.id);
    const { termId } = await ready(term);
    const shell = await pid(term);
    const conn = t.hub.agents.get(m.id)!;
    expect(conn.capabilities).toContain('terminal.reattach');
    conn.ws.terminate();
    await waitFor(() => t.hub.agents.get(m.id) !== undefined && t.hub.agents.get(m.id) !== conn, 15_000);
    expect(await pid(term)).toBe(shell);
    expect(closedByHub(m.id)).not.toContain(termId);
    term.ws.send(JSON.stringify({ type: 'close' }));
    await term.closed;
    await waitFor(() => closedByHub(m.id).includes(termId));
  });

  describe('4.2: a restart of the hub', () => {
    let server: Server | null = null;
    afterAll(async () => {
      if (server) await new Promise<void>(r => server!.close(() => r()));
    });

    it('the stop closes the browser with 4004 and leaves the shell; the next bridge takes it from hello.terminals and `attach` finds it', async () => {
      const cookie = await t.loginAs('term-restart@example.com');
      const m = await t.machineOf(cookie, poolId);
      t.control(m.id, 'reattach', '1');
      t.control(m.id, 'reconnect', '300');
      const term = open(cookie, m.id);
      const { termId } = await ready(term);
      const shell = await pid(term);
      // the hub stops: the browser hears 4004, the agent is not told to close the shell
      t.hub.terminals.close4004();
      expect(await term.closed).toEqual({ code: TerminalCloseCode.HubRestart, reason: 'hub_restart' });
      // the new hub: a fresh bridge on the same base, the agent connects to it again and says what it holds
      const bridge = new TerminalBridge({
        db: t.tdb.db,
        bus: t.hub.bus,
        agents: t.hub.agents,
        managed: t.hub.managed,
        log: t.hub.app.log,
        publicOrigins: [PUBLIC_URL],
        parseCookie: h => t.hub.app.parseCookie(h),
        graceMs: GRACE_MS,
      });
      server = createServer();
      server.on('upgrade', (req, socket, head) => bridge.handleUpgrade(req, socket, head));
      await new Promise<void>(r => server!.listen(0, '127.0.0.1', () => r()));
      const base = `ws://127.0.0.1:${(server.address() as AddressInfo).port}`;
      const conn = t.hub.agents.get(m.id)!;
      conn.ws.terminate();
      await waitFor(() => t.hub.agents.get(m.id) !== undefined && t.hub.agents.get(m.id) !== conn, 15_000);
      await waitFor(() => bridge.count(m.id) === 1);
      const back = open(cookie, m.id, { attach: termId, base });
      expect(await ready(back)).toMatchObject({ termId, resumed: true });
      expect(await pid(back)).toBe(shell);
      expect(closedByHub(m.id)).not.toContain(termId);
      back.ws.send(JSON.stringify({ type: 'close' }));
      await back.closed;
      await waitFor(() => closedByHub(m.id).includes(termId));
      bridge.close4004();
    });

    /** A bridge of «another hub» on the same base, listening on a port of its own. */
    async function hubBridge(): Promise<{ bridge: TerminalBridge; base: string; stop: () => Promise<void> }> {
      const bridge = new TerminalBridge({
        db: t.tdb.db,
        bus: t.hub.bus,
        agents: t.hub.agents,
        managed: t.hub.managed,
        log: t.hub.app.log,
        publicOrigins: [PUBLIC_URL],
        parseCookie: h => t.hub.app.parseCookie(h),
        graceMs: GRACE_MS,
      });
      const srv = createServer();
      srv.on('upgrade', (req, socket, head) => bridge.handleUpgrade(req, socket, head));
      await new Promise<void>(r => srv.listen(0, '127.0.0.1', () => r()));
      const base = `ws://127.0.0.1:${(srv.address() as AddressInfo).port}`;
      const stop = async () => {
        bridge.close4004();
        await new Promise<void>(r => srv.close(() => r()));
      };
      return { bridge, base, stop };
    }

    it('B1: the browser attaches before the agent is back — the hub waits for the agent and gives the same shell, not a new one', async () => {
      const cookie = await t.loginAs('term-restart-race@example.com');
      const m = await t.machineOf(cookie, poolId);
      t.control(m.id, 'reattach', '1');
      t.control(m.id, 'reconnect', '1500');
      // the hub before the restart (the bridge of the test hub was stopped by the test above)
      const before = await hubBridge();
      const after = await hubBridge();
      try {
        // the agent connected before this bridge existed: its next hello is what the bridge learns from
        const conn0 = t.hub.agents.get(m.id);
        if (conn0) {
          conn0.ws.terminate();
          await waitFor(() => t.hub.agents.get(m.id) !== undefined && t.hub.agents.get(m.id) !== conn0, 15_000);
        }
        const term = open(cookie, m.id, { base: before.base });
        const { termId } = await ready(term);
        const shell = await pid(term);
        await before.stop();
        await term.closed;
        const conn = t.hub.agents.get(m.id)!;
        conn.ws.terminate();
        // the agent comes back 1.5 s later; the tab is faster
        const back = open(cookie, m.id, { attach: termId, base: after.base });
        expect(await back.opened).toBeNull();
        expect(await ready(back)).toMatchObject({ termId, resumed: true });
        expect(await pid(back)).toBe(shell);
        expect(after.bridge.count(m.id)).toBe(1);
        back.ws.send(JSON.stringify({ type: 'close' }));
        await back.closed;
        await waitFor(() => closedByHub(m.id).includes(termId));
      } finally {
        await before.stop();
        await after.stop();
      }
    });

    it('A3: the tab is closed while its attach waits for the agent — the shell ends once the agent is back, no terminal is left', async () => {
      const cookie = await t.loginAs('term-restart-close@example.com');
      const m = await t.machineOf(cookie, poolId);
      t.control(m.id, 'reattach', '1');
      t.control(m.id, 'reconnect', '1500');
      const before = await hubBridge();
      const after = await hubBridge();
      try {
        const conn0 = t.hub.agents.get(m.id);
        if (conn0) {
          conn0.ws.terminate();
          await waitFor(() => t.hub.agents.get(m.id) !== undefined && t.hub.agents.get(m.id) !== conn0, 15_000);
        }
        const term = open(cookie, m.id, { base: before.base });
        const { termId } = await ready(term);
        await before.stop();
        await term.closed;
        const conn = t.hub.agents.get(m.id)!;
        conn.ws.terminate();
        const back = open(cookie, m.id, { attach: termId, base: after.base });
        expect(await back.opened).toBeNull();
        back.ws.send(JSON.stringify({ type: 'close' }));
        back.ws.close(1000);
        await waitFor(() => closedByHub(m.id).includes(termId), 20_000);
        expect(after.bridge.count(m.id)).toBe(0);
      } finally {
        await before.stop();
        await after.stop();
      }
    });
  });
});
