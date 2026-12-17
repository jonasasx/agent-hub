// managed-machines-polish D7 / task 1.2: protocol 1.28 — `hello.terminals`, `providerSettings` in session.start/resume — and its compatibility with 1.27.
// A peer of 1.27 is the snapshot `snapshots/protocol-1.27.ts`: it must read what a peer of 1.28 sends it, and the other way round.
import { describe, expect, it } from 'vitest';
import { AGENT_MESSAGE_TYPES, HUB_MESSAGE_TYPES, envelope, helloPayload, parseAgentMessage, parseHubMessage, PROTOCOL_VERSION, MANAGED_PROTOCOL, TERMINAL_REATTACH_PROTOCOL } from './protocol.js';
import * as v127 from './snapshots/protocol-1.27.js';

const SID = '6f2d1c1e-5a53-4f0b-9d2a-0b6b1d6f3a11';
const UUID2 = '0b9d8c7e-6f5a-4b3c-9d2e-1f0a9b8c7d6e';

const hello127 = {
  protocol: '1.27',
  agentVersion: '0.13.1',
  sdkVersion: '0.3.310',
  claudeCodeVersion: '2.1.311',
  hostname: 'm',
  os: 'Linux',
  homeDir: '/home/agent',
  vaultRoot: null,
  liveSessions: [],
  files: [],
  capabilities: ['terminal.pty'],
  managed: { machineId: 'm-1' },
};
const hello128 = {
  ...hello127,
  protocol: '1.28',
  agentVersion: '0.14.0',
  capabilities: ['terminal.pty', 'terminal.reattach'],
  terminals: [{ termId: 't1' }, { termId: 't2' }],
};
const start = { sessionId: SID, cwd: '/x', permissionMode: 'default', model: 'm', prompt: 'p', promptUuid: UUID2 };
const resume = { sessionId: SID, cwd: '/x', permissionMode: 'default' };
const settings = { attribution: { commit: '', pr: '' } };

describe('protocol 1.28', () => {
  it('is 1.28 and the snapshot is 1.27', () => {
    expect(PROTOCOL_VERSION).toBe('1.28');
    expect(TERMINAL_REATTACH_PROTOCOL).toBe('1.28');
    expect(MANAGED_PROTOCOL).toBe('1.27');
    expect(v127.PROTOCOL_VERSION).toBe('1.27');
  });

  it('keeps `terminals` of the hello and `providerSettings` of the commands', () => {
    const h = parseAgentMessage(JSON.stringify(envelope('hello', hello128)));
    expect(h.ok && h.message.type === 'hello' && h.message.payload.terminals).toEqual([{ termId: 't1' }, { termId: 't2' }]);
    const s = parseHubMessage(JSON.stringify(envelope('session.start', { ...start, providerSettings: settings }, { id: 's1' })));
    expect(s.ok && s.message.type === 'session.start' && s.message.payload.providerSettings).toEqual(settings);
    const r = parseHubMessage(JSON.stringify(envelope('session.resume', { ...resume, providerSettings: settings }, { id: 's2' })));
    expect(r.ok && r.message.type === 'session.resume' && r.message.payload.providerSettings).toEqual(settings);
  });

  it('a broken `terminals` costs the field, never the hello; nine shells too', () => {
    for (const terminals of ['x', [{ termId: '' }], [{}], Array.from({ length: 9 }, (_, i) => ({ termId: `t${i}` }))]) {
      const r = parseAgentMessage(JSON.stringify(envelope('hello', { ...hello128, terminals })));
      expect(r.ok).toBe(true);
      if (r.ok && r.message.type === 'hello') expect(r.message.payload.terminals).toBeUndefined();
    }
  });

  it('refuses `providerSettings` that is not an object, is nested deeper than 10 levels or is larger than 32 KiB', () => {
    let deep: Record<string, unknown> = { leaf: true };
    for (let i = 0; i < 10; i++) deep = { n: deep };
    for (const providerSettings of ['x', [1], null, deep, { big: 'x'.repeat(32 * 1024) }]) {
      expect(parseHubMessage(JSON.stringify(envelope('session.start', { ...start, providerSettings }, { id: 's3' }))).ok).toBe(false);
      expect(parseHubMessage(JSON.stringify(envelope('session.resume', { ...resume, providerSettings }, { id: 's4' }))).ok).toBe(false);
    }
  });
});

describe('agent 1.28 ↔ hub 1.27', () => {
  it('a hub of 1.27 reads the hello of 1.28 and drops `terminals`', () => {
    const r = v127.parseAgentMessage(JSON.stringify(envelope('hello', hello128)));
    expect(r.ok).toBe(true);
    if (r.ok && r.message.type === 'hello') {
      expect(r.message.payload).not.toHaveProperty('terminals');
      expect(r.message.payload.capabilities).toContain('terminal.reattach');
    }
    expect(v127.helloPayload.safeParse(hello128).success).toBe(true);
  });

  it('an agent of 1.27 reads session.start and session.resume of 1.28 and drops `providerSettings`', () => {
    const s = v127.parseHubMessage(JSON.stringify(envelope('session.start', { ...start, providerSettings: settings }, { id: 's5' })));
    expect(s.ok).toBe(true);
    if (s.ok && s.message.type === 'session.start') expect(s.message.payload).not.toHaveProperty('providerSettings');
    const r = v127.parseHubMessage(JSON.stringify(envelope('session.resume', { ...resume, providerSettings: settings }, { id: 's6' })));
    expect(r.ok).toBe(true);
    if (r.ok && r.message.type === 'session.resume') expect(r.message.payload).not.toHaveProperty('providerSettings');
  });
});

describe('agent 1.27 ↔ hub 1.28', () => {
  it('a hub of 1.28 reads the hello of 1.27: no `terminals`', () => {
    const r = parseAgentMessage(JSON.stringify(envelope('hello', hello127)));
    expect(r.ok).toBe(true);
    if (r.ok && r.message.type === 'hello') expect(r.message.payload.terminals).toBeUndefined();
  });

  it('an agent of 1.28 reads session.start and session.resume of 1.27: no `providerSettings`', () => {
    const s = parseHubMessage(JSON.stringify(envelope('session.start', start, { id: 's7' })));
    expect(s.ok && s.message.type === 'session.start' && s.message.payload.providerSettings).toBeUndefined();
    const r = parseHubMessage(JSON.stringify(envelope('session.resume', resume, { id: 's8' })));
    expect(r.ok && r.message.type === 'session.resume' && r.message.payload.providerSettings).toBeUndefined();
  });

  it('the schema of 1.27 is the current one without the field of 1.28', () => {
    const oldHello = helloPayload.omit({ terminals: true });
    expect(oldHello.safeParse(hello128).success).toBe(true);
    expect(helloPayload.safeParse(hello127).success).toBe(true);
  });

  it('every message type of 1.27 is still read', () => {
    for (const type of v127.AGENT_MESSAGE_TYPES) expect(AGENT_MESSAGE_TYPES, type).toContain(type);
    for (const type of v127.HUB_MESSAGE_TYPES) expect(HUB_MESSAGE_TYPES, type).toContain(type);
  });
});
