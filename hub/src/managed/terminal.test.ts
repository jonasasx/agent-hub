// compute-providers (design D7, A5 and A10 of the review): the bridge of a terminal does not buffer the output for a browser that does not read it —
// past the limit the terminal closes with 1013 and the shell is told to end; a terminal the agent refuses closes with the reason of the agent.
// Requirement: Закрытие терминала
import { describe, expect, it, vi } from 'vitest';
import { TerminalCloseCode } from '@agent-hub/shared';
import { HubBus } from '../bus.js';
import { CommandError } from '../runners/agentGateway.js';
import { CLOSE_TRY_AGAIN_LATER, TERMINAL_ATTACH_WAITERS_MAX, TERMINAL_PENDING_CLOSE_MS, TerminalBridge, openFailure } from './terminal.js';

function bridgeWithTerminal(bufferMax: number) {
  const bus = new HubBus();
  const closes: Array<{ code: number; reason: string }> = [];
  const ws = {
    OPEN: 1,
    CONNECTING: 0,
    readyState: 1,
    bufferedAmount: 0,
    sent: [] as Buffer[],
    send(d: Buffer) {
      this.sent.push(d);
    },
    close(code: number, reason: string) {
      closes.push({ code, reason });
      this.readyState = 3;
    },
  };
  const conn = { send: vi.fn() };
  const log = { info: () => undefined, warn: () => undefined, error: () => undefined };
  const managed = { markDirty: () => undefined };
  const bridge = new TerminalBridge({
    db: {} as never,
    bus,
    agents: { get: () => undefined } as never,
    managed: managed as never,
    log: log as never,
    publicOrigins: [],
    parseCookie: () => ({}),
    bufferMax,
  });
  (bridge as unknown as { terms: Map<string, unknown> }).terms.set('t1', { termId: 't1', runnerId: 'r1', userId: 'u1', ws, conn, closed: false });
  const output = (text: string) => bus.emit('agent.message', 'r1', { v: 1, type: 'terminal.output', ts: Date.now(), payload: { termId: 't1', data: Buffer.from(text).toString('base64') } } as never);
  return { bridge, ws, conn, closes, output };
}

describe('terminal bridge', () => {
  it('passes the output while the browser reads it; past the buffer limit closes with 1013 and ends the shell', () => {
    const b = bridgeWithTerminal(1024);
    b.output('hello');
    expect(b.ws.sent.map(x => x.toString())).toEqual(['hello']);
    b.ws.bufferedAmount = 4096;
    b.output('more');
    expect(b.ws.sent).toHaveLength(1);
    expect(b.closes).toEqual([{ code: CLOSE_TRY_AGAIN_LATER, reason: 'output_overflow' }]);
    expect(b.conn.send).toHaveBeenCalledWith('terminal.close', { termId: 't1' });
    expect(b.bridge.count('r1')).toBe(0);
  });

  it('a refusal of the agent closes with its reason: too many terminals — 1013, no terminal — 1008, anything else — machine_gone', () => {
    expect(openFailure(new CommandError('too_many_terminals', 'too many terminals are open on this machine'))).toEqual({ code: 1013, reason: 'too_many_terminals' });
    expect(openFailure(new CommandError('terminal_unavailable', 'the terminal is not available on this machine'))).toEqual({ code: 1008, reason: 'terminal_unavailable' });
    expect(openFailure(new CommandError('timeout', 'no answer'))).toEqual({ code: TerminalCloseCode.MachineGone, reason: 'machine_gone' });
    expect(openFailure(new Error('The machine did not start'))).toEqual({ code: TerminalCloseCode.MachineGone, reason: 'machine_gone' });
  });

  it('A5: a browser that leaves while the agent is away gets the whole deadline from that moment', () => {
    vi.useFakeTimers();
    try {
      const bus = new HubBus();
      const log = { info: () => undefined, warn: () => undefined, error: () => undefined };
      const bridge = new TerminalBridge({
        db: {} as never,
        bus,
        agents: { get: () => undefined } as never,
        managed: { markDirty: () => undefined } as never,
        log: log as never,
        publicOrigins: [],
        parseCookie: () => ({}),
        graceMs: 60_000,
      });
      const ws = { OPEN: 1, CONNECTING: 0, readyState: 1, close: () => undefined };
      const term = { termId: 't1', runnerId: 'r1', userId: 'u1', ws, conn: null, ready: true, closed: false, ring: [], ringBytes: 0, skipped: 0, timer: null };
      const inner = bridge as unknown as { terms: Map<string, unknown>; startTimer(t: unknown): void; onBrowserClose(t: unknown, ws: unknown): void };
      inner.terms.set('t1', term);
      // the agent went away: the deadline of its shell runs
      inner.startTimer(term);
      vi.advanceTimersByTime(50_000);
      // the browser leaves too: the deadline starts again
      ws.readyState = 3;
      inner.onBrowserClose(term, ws);
      vi.advanceTimersByTime(50_000);
      expect(bridge.count('r1')).toBe(1);
      vi.advanceTimersByTime(11_000);
      expect(bridge.count('r1')).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });
  function plainBridge(agentConn: unknown) {
    const log = { info: () => undefined, warn: () => undefined, error: () => undefined };
    const bridge = new TerminalBridge({
      db: {} as never,
      bus: new HubBus(),
      agents: { get: () => agentConn } as never,
      managed: { markDirty: () => undefined } as never,
      log: log as never,
      publicOrigins: [],
      parseCookie: () => ({}),
    });
    const inner = bridge as unknown as {
      rememberClose(userId: string, runnerId: string, termId: string): void;
      adopt(runnerId: string, userId: string, terminals: Array<{ termId: string }>): void;
      adoption(runnerId: string, ws: unknown): Promise<boolean>;
    };
    return { bridge, inner };
  }

  it('a close asked for an unknown terminal is applied when the agent says that shell, only for the same user and within the time limit', () => {
    vi.useFakeTimers();
    try {
      const conn = { send: vi.fn(), capabilities: [] };
      const { bridge, inner } = plainBridge(conn);
      inner.rememberClose('u1', 'r1', 'gone');
      inner.rememberClose('u1', 'r1', 'late');
      inner.rememberClose('u1', 'r1', 'other-user');
      vi.advanceTimersByTime(TERMINAL_PENDING_CLOSE_MS + 1);
      inner.rememberClose('u1', 'r1', 'fresh');
      inner.rememberClose('u2', 'r1', 'foreign');
      inner.adopt('r1', 'u1', [{ termId: 'gone' }, { termId: 'fresh' }, { termId: 'foreign' }, { termId: 'kept' }]);
      // `fresh` is ended and not kept; the lapsed ones and another user's close are not applied
      expect(conn.send.mock.calls).toEqual([['terminal.close', { termId: 'fresh' }]]);
      expect(bridge.count('r1')).toBe(3);
      // taken once
      conn.send.mockClear();
      inner.adopt('r1', 'u1', [{ termId: 'fresh' }]);
      expect(conn.send).not.toHaveBeenCalled();
    } finally {
      vi.useRealTimers();
    }
  });

  it('the attaches waiting for one machine are capped: past the cap the answer is false at once', async () => {
    const { bridge, inner } = plainBridge(undefined);
    const ws = { on: () => undefined, off: () => undefined };
    const waiting = Array.from({ length: TERMINAL_ATTACH_WAITERS_MAX }, () => inner.adoption('r1', ws));
    expect(await inner.adoption('r1', ws)).toBe(false);
    bridge.close4004();
    expect(await Promise.all(waiting)).toEqual(Array(TERMINAL_ATTACH_WAITERS_MAX).fill(true));
  });
});
