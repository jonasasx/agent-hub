// Task 3.1 (change `file-editing`): PUT fs/file of the hub against scripted agents and a real database.
// Requirement (file-editing): Команда fs.write хаб↔агент; (file-explorer) Границы доступа к файлам.
import type { Response as LightMyRequestResponse } from 'light-my-request';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { FS_TEXT_MAX, PROTOCOL_VERSION } from '@agent-hub/shared';
import { autoReply, connectFakeAgent, PUBLIC_URL, startTestHub, waitFor, type FakeAgent, type TestHub } from '../test/harness.js';
import type { FsRouteOptions } from './files.js';

const SECRET_PATH = '/home/test/proj/very-secret-folder/notes.md';
const SECRET_TEXT = 'content-that-must-not-reach-the-log';

interface Setup {
  t: TestHub;
  agent: FakeAgent;
  oldAgent: FakeAgent;
  sessionId: string;
  foreignSessionId: string;
  logs: string[];
  commands: Array<{ type: string; payload: Record<string, unknown> }>;
  /** the next answer of fs.* is this (once); otherwise the default one */
  script: { next: ((type: string, payload: Record<string, unknown>) => unknown) | null };
  put(url: string, body: unknown, headers?: Record<string, string>): Promise<LightMyRequestResponse>;
  get(url: string): Promise<LightMyRequestResponse>;
  close(): Promise<void>;
}

async function setup(files: Partial<FsRouteOptions> = {}): Promise<Setup> {
  const logs: string[] = [];
  const commands: Setup['commands'] = [];
  const script: Setup['script'] = { next: null };
  const t = await startTestHub({ logStream: { write: line => logs.push(line) }, files });
  const vmToken = await t.addRunner('vm', 'VM');
  const hpToken = await t.addRunner('hp', 'HP');
  const cookie = await t.login();
  const agent = connectFakeAgent(t.wsBase, vmToken, { protocol: PROTOCOL_VERSION, capabilities: ['fs.list-dirs', 'fs.browse', 'fs.download', 'fs.write'], homeDir: '/home/test' });
  autoReply(agent, (type, payload) => {
    if (!type.startsWith('fs.')) return {};
    commands.push({ type, payload });
    if (script.next) {
      const fn = script.next;
      script.next = null;
      return fn(type, payload);
    }
    if (type === 'fs.write') return { path: payload.path, size: Buffer.byteLength(String(payload.text)), mtimeMs: 1765900000123 };
    return { path: payload.path, entries: [], truncated: false, total: 0 };
  });
  await agent.next('welcome');
  // an agent of 1.25: it browses and downloads, it does not write
  const oldAgent = connectFakeAgent(t.wsBase, hpToken, { protocol: '1.25', capabilities: ['fs.list-dirs', 'fs.browse', 'fs.download'], homeDir: '/home/old' });
  autoReply(oldAgent, () => ({}));
  await oldAgent.next('welcome');
  await waitFor(() => t.hub.agents.isOnline('vm') && t.hub.agents.isOnline('hp'));
  const q = async (sql: string, args: unknown[]) => (await t.tdb.pool.query(sql, args)).rows[0].id as string;
  const user = (await t.tdb.pool.query(`SELECT user_id FROM runners WHERE id='vm'`)).rows[0].user_id as string;
  const sessionId = await q(`INSERT INTO sessions(user_id,runner_id,provider_session_id,source,status,cwd) VALUES ($1,'vm',gen_random_uuid(),'hub','closed','/home/test/proj') RETURNING id`, [user]);
  const other = await q(`INSERT INTO users(email) VALUES ('other@example.test') RETURNING id`, []);
  await t.tdb.pool.query(`INSERT INTO runners(id,user_id,name,home_dir) VALUES ('other-machine',$1,'Other','/home/other')`, [other]);
  const foreignSessionId = await q(
    `INSERT INTO sessions(user_id,runner_id,provider_session_id,source,status,cwd) VALUES ($1,'other-machine',gen_random_uuid(),'hub','closed','/home/other/p') RETURNING id`,
    [other],
  );
  const headers = { 'sec-fetch-site': 'same-origin', origin: PUBLIC_URL };
  return {
    t,
    agent,
    oldAgent,
    sessionId,
    foreignSessionId,
    logs,
    commands,
    script,
    put: (url, body, extra = {}) => t.hub.app.inject({ method: 'PUT', url, payload: body as object, cookies: { ah_session: cookie }, headers: { ...headers, ...extra } }),
    get: url => t.hub.app.inject({ method: 'GET', url, cookies: { ah_session: cookie }, headers }),
    async close() {
      agent.ws.close();
      oldAgent.ws.close();
      await t.close();
    },
  };
}

const enc = encodeURIComponent;
const fileUrl = (runner: string, path: string, sessionId?: string) => `/api/runners/${runner}/fs/file?path=${enc(path)}${sessionId ? `&sessionId=${sessionId}` : ''}`;

describe('PUT fs/file (integration)', () => {
  let s: Setup;
  beforeAll(async () => {
    s = await setup();
  });
  afterAll(async () => {
    await s.close();
  });
  const writes = () => s.commands.filter(c => c.type === 'fs.write');

  it('sends fs.write with the cwd of the session as the root and answers the size and mtime', async () => {
    const before = writes().length;
    const r = await s.put(fileUrl('vm', '/home/test/proj/README.md', s.sessionId), { text: '# новый\n', baseMtimeMs: 1765900000000 });
    expect(r.statusCode).toBe(200);
    expect(r.json()).toEqual({ size: Buffer.byteLength('# новый\n'), mtimeMs: 1765900000123 });
    expect(r.headers['cache-control']).toBe('private, no-store');
    expect(writes()[before]).toMatchObject({ payload: { path: '/home/test/proj/README.md', root: '/home/test/proj', text: '# новый\n', baseMtimeMs: 1765900000000 } });
  });

  it('takes the machine home as the root without a session and sends no baseMtimeMs for «Перезаписать»', async () => {
    const before = writes().length;
    expect((await s.put(fileUrl('vm', '/home/test/notes.md'), { text: 'x' })).statusCode).toBe(200);
    const sent = writes()[before]!;
    expect(sent.payload).toMatchObject({ path: '/home/test/notes.md', root: '/home/test', text: 'x' });
    expect(sent.payload).not.toHaveProperty('baseMtimeMs');
  });

  it('answers 409 conflict, 404, 403 restricted / outside_root and 415 unsupported with the codes of the agent', async () => {
    for (const [code, status] of [
      ['conflict', 409],
      ['not_found', 404],
      ['restricted', 403],
      ['outside_root', 403],
      ['unsupported', 415],
      ['permission_denied', 403],
    ] as const) {
      s.script.next = () => {
        throw { code, message: code };
      };
      const r = await s.put(fileUrl('vm', '/home/test/proj/a.md', s.sessionId), { text: 'x', baseMtimeMs: 1 });
      expect(r.statusCode, code).toBe(status);
      expect(r.json().error).toBe(code);
    }
  });

  it('refuses a text over 2 MiB in bytes with 413 before the agent hears about it', async () => {
    const before = s.commands.length;
    const r = await s.put(fileUrl('vm', '/home/test/proj/a.md', s.sessionId), { text: 'я'.repeat(FS_TEXT_MAX / 2 + 1) });
    expect(r.statusCode).toBe(413);
    expect(r.json().error).toBe('too_large');
    expect(s.commands.length).toBe(before);
  });

  it('refuses a malformed body and an unsafe path with 400 and sends nothing', async () => {
    const before = s.commands.length;
    for (const body of [{}, { text: 1 }, { text: 'x', baseMtimeMs: -1 }, { text: 'x', root: '/' }]) {
      const r = await s.put(fileUrl('vm', '/home/test/proj/a.md', s.sessionId), body);
      expect(r.statusCode, JSON.stringify(body)).toBe(400);
    }
    expect((await s.put(fileUrl('vm', '/home/test/proj/../.ssh/config', s.sessionId), { text: 'x' })).statusCode).toBe(400);
    expect(s.commands.length).toBe(before);
  });

  it('answers 409 capability_unavailable for an agent without fs.write and sends it no command', async () => {
    const r = await s.put(fileUrl('hp', '/home/old/a.md'), { text: 'x' });
    expect(r.statusCode).toBe(409);
    expect(r.json().error).toBe('capability_unavailable');
    expect(s.oldAgent.messages.filter(m => m.type === 'fs.write')).toHaveLength(0);
  });

  it('answers 404 for a foreign machine or session and sends nothing', async () => {
    const before = s.commands.length;
    expect((await s.put(fileUrl('other-machine', '/home/other/p/a.md'), { text: 'x' })).statusCode).toBe(404);
    expect((await s.put(fileUrl('vm', '/home/other/p/a.md', s.foreignSessionId), { text: 'x' })).statusCode).toBe(404);
    expect(s.commands.length).toBe(before);
  });

  it('refuses a foreign Origin with 403 forbidden_origin and needs a login', async () => {
    const before = s.commands.length;
    const r = await s.put(fileUrl('vm', '/home/test/a.md'), { text: 'x' }, { origin: 'https://attacker.invalid' });
    expect(r.statusCode).toBe(403);
    expect(r.json().error).toBe('forbidden_origin');
    expect((await s.t.hub.app.inject({ method: 'PUT', url: fileUrl('vm', '/home/test/a.md'), payload: { text: 'x' }, headers: { origin: PUBLIC_URL } })).statusCode).toBe(401);
    expect(s.commands.length).toBe(before);
  });

  it('answers a malformed agent answer with 502', async () => {
    s.script.next = () => ({ size: 'many' });
    const r = await s.put(fileUrl('vm', '/home/test/a.md'), { text: 'x' });
    expect(r.statusCode).toBe(502);
    expect(r.json().error).toBe('io_error');
  });

  it('does not write paths or contents to the log', async () => {
    expect((await s.put(fileUrl('vm', SECRET_PATH), { text: SECRET_TEXT })).statusCode).toBe(200);
    const log = s.logs.join('\n');
    expect(log).toContain('fs file written');
    expect(log).not.toContain('very-secret-folder');
    expect(log).not.toContain(enc('/home/test/proj/very'));
    expect(log).not.toContain(SECRET_TEXT);
  });
});

describe('PUT fs/file limits (integration)', () => {
  it('has its own budget: writes over the limit get 429, the tree and the viewer keep theirs', async () => {
    const s = await setup({ writeRatePerMinute: 2, ratePerMinute: 100 });
    try {
      const codes: number[] = [];
      for (let i = 0; i < 4; i += 1) codes.push((await s.put(fileUrl('vm', '/home/test/a.md'), { text: 'x' })).statusCode);
      expect(codes).toEqual([200, 200, 429, 429]);
      expect((await s.get('/api/runners/vm/fs/list')).statusCode).toBe(200);
    } finally {
      await s.close();
    }
  });
});
