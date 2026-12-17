// compute-providers D12 / task 1.2: the messages of protocol 1.27 and its compatibility with 1.26 in both directions.
// A peer of 1.26 is the snapshot `snapshots/protocol-1.26.ts`: it must read what a peer of 1.27 sends it, and the other way round.
import { describe, expect, it } from 'vitest';
import {
  envelope,
  parseAgentMessage,
  parseHubMessage,
  PROTOCOL_VERSION,
  MANAGED_PROTOCOL,
  helloPayload,
  welcomePayload,
  peersRequestPayload,
  AGENT_MESSAGE_TYPES,
  HUB_MESSAGE_TYPES,
  TERMINAL_CHUNK_MAX,
} from './protocol.js';
import * as v126 from './snapshots/protocol-1.26.js';
import { wakeReasonSchema } from './managed.js';

const SID = '6f2d1c1e-5a53-4f0b-9d2a-0b6b1d6f3a11';

const hello126 = {
  protocol: '1.26',
  agentVersion: '0.12.0',
  sdkVersion: '0.3.310',
  claudeCodeVersion: '2.1.311',
  hostname: 'HP-Elitebook',
  os: 'Windows 11 Pro',
  homeDir: 'C:\\Users\\alice',
  vaultRoot: null,
  liveSessions: [],
  files: [],
  capabilities: ['fs.browse'],
};
const hello127 = {
  ...hello126,
  protocol: '1.27',
  agentVersion: '0.13.0',
  managed: { machineId: 'm-1' },
  capabilities: ['fs.browse', 'terminal.pty', 'workspace.clone', 'git.credentials', 'machine.sleep'],
};
const welcome126 = { runnerId: 'r1', protocol: '1.26', cursors: [] };
const welcome127 = {
  runnerId: 'r1',
  protocol: '1.27',
  cursors: [],
  managed: { gitIdentity: { name: 'Alice', email: 'alice@example.com' }, homeRepo: { remote: 'https://gitlab.example.com/alice/notes.git', folder: 'notes' } },
};

const agentMessages127: Array<[string, unknown, { id?: string; re?: string }]> = [
  ['session.scheduled', { sessionId: SID, items: [{ id: 'c1', cron: '0 * * * *', recurring: true, prompt: 'check the mail' }] }, {}],
  ['session.scheduled', { sessionId: SID, items: [] }, {}],
  ['git.credential.request', { protocol: 'https', host: 'gitlab.example.com', path: 'alice/notes.git' }, { id: 'g1' }],
  ['git.credential.reject', { host: 'gitlab.example.com' }, {}],
  ['workspace.clone.progress', { cmdId: 'c1', text: 'Receiving objects: 40%' }, {}],
  ['terminal.output', { termId: 't1', data: 'aGVsbG8K' }, {}],
  ['terminal.exit', { termId: 't1', code: 0 }, {}],
  ['terminal.exit', { termId: 't1', code: null }, {}],
];
const hubMessages127: Array<[string, unknown, { id?: string; re?: string }]> = [
  ['git.credential.reply', { username: 'alice', password: 'secret-token' }, { re: 'g1' }],
  ['git.credential.reply', { reason: 'host_unknown' }, { re: 'g1' }],
  ['workspace.clone', { remote: 'https://gitlab.example.com/alice/notes.git', dir: '/home/agent/notes' }, { id: 'w1' }],
  ['machine.sleep.check', {}, { id: 's1' }],
  ['machine.sleep.cancel', {}, { id: 's2' }],
  ['terminal.open', { termId: 't1', cols: 80, rows: 24, cwd: '/home/agent/notes' }, { id: 't-open' }],
  ['terminal.open', { termId: 't1', cols: 80, rows: 24 }, { id: 't-open' }],
  ['terminal.input', { termId: 't1', data: 'ls\r' }, {}],
  ['terminal.resize', { termId: 't1', cols: 120, rows: 40 }, {}],
  ['terminal.close', { termId: 't1' }, {}],
];

describe('protocol 1.27', () => {
  it('is 1.27 (MANAGED_PROTOCOL) and the snapshot is 1.26; the current version is 1.28', () => {
    expect(PROTOCOL_VERSION).toBe('1.28');
    expect(MANAGED_PROTOCOL).toBe('1.27');
    expect(v126.PROTOCOL_VERSION).toBe('1.26');
  });

  it('reads every new agent message and every new hub command', () => {
    for (const [type, payload, extra] of agentMessages127) {
      expect(parseAgentMessage(JSON.stringify(envelope(type, payload, extra))).ok, type).toBe(true);
      expect(AGENT_MESSAGE_TYPES).toContain(type);
    }
    for (const [type, payload, extra] of hubMessages127) {
      expect(parseHubMessage(JSON.stringify(envelope(type, payload, extra))).ok, type).toBe(true);
      expect(HUB_MESSAGE_TYPES).toContain(type);
    }
  });

  it('keeps the payload of a message it reads', () => {
    const r = parseAgentMessage(JSON.stringify(envelope('session.scheduled', agentMessages127[0]![1])));
    expect(r.ok && r.message.type === 'session.scheduled' && r.message.payload.items[0]).toMatchObject({ id: 'c1', recurring: true, prompt: 'check the mail' });
  });

  it('refuses a malformed message of 1.27', () => {
    const agentBad: Array<[string, unknown, { id?: string }]> = [
      ['session.scheduled', { sessionId: 'x', items: [] }, {}],
      ['session.scheduled', { sessionId: SID, items: [{ id: 'c1', cron: '* * * * *', recurring: true, prompt: 'x'.repeat(201) }] }, {}],
      ['git.credential.request', { protocol: 'https' }, { id: 'g1' }],
      ['git.credential.request', { protocol: 'https', host: 'gitlab.example.com' }, {}],
      ['terminal.output', { termId: 't1', data: 'x'.repeat(Math.ceil((TERMINAL_CHUNK_MAX * 4) / 3) + 5) }, {}],
      ['terminal.exit', { termId: 't1' }, {}],
    ];
    for (const [type, payload, extra] of agentBad) expect(parseAgentMessage(JSON.stringify(envelope(type, payload, extra))).ok, type).toBe(false);
    const hubBad: Array<[string, unknown, { id?: string; re?: string }]> = [
      ['git.credential.reply', { reason: 'x' }, {}],
      ['workspace.clone', { remote: '', dir: '/x' }, { id: 'w1' }],
      ['terminal.open', { termId: 't1', cols: 0, rows: 24 }, { id: 'o' }],
      ['terminal.open', { termId: 't1', cols: 80, rows: 24 }, {}],
      ['terminal.resize', { termId: 't1', cols: 80, rows: 5000 }, {}],
    ];
    for (const [type, payload, extra] of hubBad) expect(parseHubMessage(JSON.stringify(envelope(type, payload, extra))).ok, type).toBe(false);
  });

  it('takes the new peers ops and refuses a home_repo_set without remote', () => {
    expect(peersRequestPayload.safeParse({ op: 'home_repo_get', sessionId: SID }).success).toBe(true);
    expect(peersRequestPayload.safeParse({ op: 'home_repo_set', sessionId: SID, remote: 'https://gitlab.example.com/a/b.git', folder: 'b' }).success).toBe(true);
    expect(peersRequestPayload.safeParse({ op: 'home_repo_set', sessionId: SID, remote: null }).success).toBe(true);
    expect(peersRequestPayload.safeParse({ op: 'home_repo_set', sessionId: SID }).success).toBe(false);
  });
});

describe('agent 1.27 ↔ hub 1.26', () => {
  it('a hub of 1.26 reads the hello of a managed agent and ignores `managed`', () => {
    const r = v126.parseAgentMessage(JSON.stringify(envelope('hello', hello127)));
    expect(r.ok).toBe(true);
    if (r.ok && r.message.type === 'hello') expect(r.message.payload.capabilities).toContain('terminal.pty');
    expect(v126.helloPayload.safeParse(hello127).success).toBe(true);
  });

  it('a hub of 1.26 does not fail on the new messages: unknown types are ignored by the receiver', () => {
    for (const [type, payload, extra] of agentMessages127) {
      expect(v126.parseAgentMessage(JSON.stringify(envelope(type, payload, extra))), type).toEqual({ ok: false, reason: 'unknown_type', type });
    }
  });

  it('an agent of 1.26 reads the welcome with `managed` and does not fail on the new commands', () => {
    expect(v126.parseHubMessage(JSON.stringify(envelope('welcome', welcome127))).ok).toBe(true);
    for (const [type, payload, extra] of hubMessages127) {
      expect(v126.parseHubMessage(JSON.stringify(envelope(type, payload, extra))), type).toEqual({ ok: false, reason: 'unknown_type', type });
    }
  });
});

describe('agent 1.26 ↔ hub 1.27', () => {
  it('a hub of 1.27 reads the hello of 1.26: no `managed`', () => {
    const r = parseAgentMessage(JSON.stringify(envelope('hello', hello126)));
    expect(r.ok).toBe(true);
    if (r.ok && r.message.type === 'hello') expect(r.message.payload.managed).toBeUndefined();
  });

  it('an agent of 1.27 reads the welcome of 1.26: no `managed`', () => {
    const r = parseHubMessage(JSON.stringify(envelope('welcome', welcome126)));
    expect(r.ok).toBe(true);
    if (r.ok && r.message.type === 'welcome') expect(r.message.payload.managed).toBeUndefined();
  });

  it('reads the old messages with the schemas of 1.27 as before', () => {
    for (const type of v126.AGENT_MESSAGE_TYPES) expect(AGENT_MESSAGE_TYPES, type).toContain(type);
    for (const type of v126.HUB_MESSAGE_TYPES) expect(HUB_MESSAGE_TYPES, type).toContain(type);
  });

  it('the schema of 1.26 is the current one without the fields of 1.27', () => {
    const oldHello = helloPayload.omit({ managed: true });
    const oldWelcome = welcomePayload.omit({ managed: true });
    expect(oldHello.safeParse(hello127).success).toBe(true);
    expect(oldWelcome.safeParse(welcome127).success).toBe(true);
    expect(helloPayload.safeParse(hello126).success).toBe(true);
    expect(welcomePayload.safeParse(welcome126).success).toBe(true);
  });
});

describe('tolerance of the managed fields', () => {
  it('a broken `managed` costs the field, never the hello or the welcome', () => {
    const h = helloPayload.safeParse({ ...hello127, managed: { machineId: 5 } });
    expect(h.success && h.data.managed).toBeUndefined();
    const w = welcomePayload.safeParse({ ...welcome127, managed: { gitIdentity: 'nobody' } });
    expect(w.success && w.data.managed).toBeUndefined();
  });

  it('takes a welcome without identity or home repository', () => {
    const w = welcomePayload.safeParse({ ...welcome127, managed: { gitIdentity: null, homeRepo: null } });
    expect(w.success && w.data.managed).toEqual({ gitIdentity: null, homeRepo: null });
  });

  it('reads a wake reason of the future as `background`', () => {
    expect(wakeReasonSchema.parse({ kind: 'teleport', detail: 'x' })).toEqual({ kind: 'background', detail: 'x' });
    expect(wakeReasonSchema.parse({ kind: 'scheduled', sessionId: 'not-a-guid' })).toEqual({ kind: 'scheduled' });
  });

  it('the answer of the sleep check is a cmd.ok with the verdict', () => {
    const ok = envelope('cmd.ok', { result: { ok: false, reasons: [{ kind: 'turn', sessionId: SID }] } }, { re: 's1' });
    expect(parseAgentMessage(JSON.stringify(ok)).ok).toBe(true);
  });
});
