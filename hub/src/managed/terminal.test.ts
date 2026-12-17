// compute-providers (design D7, A5 and A10 of the review): the bridge of a terminal does not buffer the output for a browser that does not read it —
// past the limit the terminal closes with 1013 and the shell is told to end; a terminal the agent refuses closes with the reason of the agent.
// Requirement: Закрытие терминала
import { describe, expect, it, vi } from 'vitest';
import { TerminalCloseCode } from '@agent-hub/shared';
import { HubBus } from '../bus.js';
import { CommandError } from '../runners/agentGateway.js';
import { CLOSE_TRY_AGAIN_LATER, TerminalBridge, openFailure } from './terminal.js';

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
});
