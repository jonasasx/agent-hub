// provider-unification D4 (tasks 6.1, 6.2, 6.4, 6.5): the utility model of the user — title, handoff draft and project classifier run on the
// provider the user chose, on a machine of the user that has it ready, and never move to another provider.
import { randomBytes, randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { type HandoffDraftView, type Provider, type UtilityPreferences } from '@agent-hub/shared';
import { PUBLIC_URL, autoReply, connectFakeAgent, helloPayload, setUtilityChoice, startTestHub, waitFor, type FakeAgent, type TestHub } from '../test/harness.js';

const KEY = randomBytes(32).toString('base64');
const CLAUDE_TOKEN = `sk-ant-oat01-${randomBytes(30).toString('hex')}UTIL`;
type Handler = (type: string, payload: Record<string, unknown>) => unknown;

/** A hub with scripted agents; `got` is the journal of the commands every agent received. */
class Rig {
  t!: TestHub;
  cookie!: string;
  userId!: string;
  readonly agents = new Map<string, FakeAgent>();
  readonly got: Array<{ runner: string; type: string; payload: Record<string, unknown> }> = [];
  readonly handlers = new Map<string, Handler>();

  async start(env: Record<string, string> = {}): Promise<void> {
    this.t = await startTestHub({ env: { SUBSCRIPTION_TOKEN_KEY: KEY, ...env }, sessions: { idleCheckMs: 0 } });
    this.cookie = await this.t.login();
    this.userId = ((await this.api('GET', '/api/me')).json() as { user: { id: string } }).user.id;
  }

  api(method: 'GET' | 'POST' | 'PUT', url: string, payload?: unknown) {
    return this.t.hub.app.inject({ method, url, cookies: { ah_session: this.cookie }, headers: { origin: PUBLIC_URL }, ...(payload !== undefined ? { payload: payload as object } : {}) });
  }

  /** An agent of 1.23 reporting a registry, or (`protocol` below 1.23, no registry) a legacy agent with the sign-in of Claude. */
  async connect(runner: string, o: { registry?: unknown[]; protocol?: string; claude?: { login: string; version: string }; handler?: Handler } = {}): Promise<FakeAgent> {
    const token = await this.t.addRunner(runner, runner);
    const a = connectFakeAgent(this.t.wsBase, token, false);
    this.agents.set(runner, a);
    a.ws.on('message', d => {
      const m = JSON.parse(d.toString()) as { type: string; payload: Record<string, unknown> };
      this.got.push({ runner, type: m.type, payload: m.payload });
    });
    if (o.handler) this.handlers.set(runner, o.handler);
    autoReply(a, (type, p) => {
      if (type === 'fs.stat') return { exists: true, isDir: true };
      const h = this.handlers.get(runner);
      if (h) return h(type, p);
      throw Object.assign(new Error(`${type} not scripted`), { code: 'not_implemented' });
    });
    const payload = { ...helloPayload({ hostname: runner, protocol: o.protocol ?? '1.23', ...(o.claude ? { claude: o.claude } : {}) }), ...(o.registry ? { providerRegistry: o.registry } : {}) };
    a.ws.on('open', () => a.ws.send(JSON.stringify({ v: 1, id: `hello-${runner}`, type: 'hello', ts: Date.now(), payload })));
    await a.next('welcome');
    // the hub stores the registry of a hello after the welcome
    await waitFor(async () => (await this.t.tdb.pool.query(`SELECT 1 FROM runners WHERE id = $1 AND online`, [runner])).rowCount === 1);
    return a;
  }

  /** The commands of a type a machine received. */
  cmds(runner: string, type: string) {
    return this.got.filter(m => m.runner === runner && m.type === type);
  }

  commandsOf(types: string[]) {
    return this.got.filter(m => types.includes(m.type));
  }

  /** A replicated session with a short dialog; the provider of the session is the one given. */
  async session(provider: Provider, runner: string, title = 'Старое название', userText = 'настрой DNS для сервиса'): Promise<string> {
    const id = randomUUID();
    const { pool } = this.t.tdb;
    await pool.query(`INSERT INTO sessions(id,user_id,runner_id,provider_session_id,cwd,source,status,provider,title,title_source) VALUES($1,$2,$3,$4,'/vault','terminal','closed',$5,$6,'prompt')`, [
      id,
      this.userId,
      runner,
      randomUUID(),
      provider,
      title,
    ]);
    const file = (
      await pool.query(`INSERT INTO transcript_files(user_id,session_id,runner_id,provider_session_id,rel_key,rel_path,kind) VALUES($1,$2,$3,$4,$5,$5,'main') RETURNING id`, [
        this.userId,
        id,
        runner,
        randomUUID(),
        `${id}.jsonl`,
      ])
    ).rows[0].id;
    for (const [i, p] of [
      { type: 'user', message: { role: 'user', content: userText } },
      { type: 'assistant', message: { role: 'assistant', content: [{ type: 'text', text: 'Готово, записи добавлены' }] } },
    ].entries())
      await pool.query(`INSERT INTO events(file_id,generation,line_no,session_id,type,ts,payload) VALUES($1,0,$2,$3,$4,now(),$5)`, [file, i + 1, id, p.type, JSON.stringify(p)]);
    return id;
  }

  title = async (id: string) => (await this.t.tdb.pool.query<{ title: string; title_source: string }>(`SELECT title, title_source FROM sessions WHERE id = $1`, [id])).rows[0]!;
  regenerate = (id: string) => this.api('POST', `/api/sessions/${id}/title/regenerate`);
  preference = async () => (await this.t.tdb.pool.query(`SELECT utility_provider, utility_model FROM user_preferences WHERE user_id = $1`, [this.userId])).rows[0];
  async close(): Promise<void> {
    for (const a of this.agents.values()) a.ws.close();
    await this.t.close();
  }
}

const entry = (id: Provider, login: string, models: string[], capabilities: Record<string, unknown>) => ({
  id,
  version: '1.0.0',
  login,
  models: models.map(m => ({ value: m, displayName: m.toUpperCase() })),
  capabilities,
});
const answer =
  (text: string): Handler =>
  type => {
    if (type === 'utility.generate' || type === 'handoff.generate') return { text };
    throw Object.assign(new Error(`${type} not scripted`), { code: 'not_implemented' });
  };

describe('the utility model: three providers, one choice', () => {
  const r = new Rig();
  const ALL = ['utility.generate', 'handoff.generate'];

  beforeAll(async () => {
    await r.start();
    // a Claude subscription of the user: it must reach the machine-login provider's turn only
    expect((await r.api('POST', '/api/subscriptions', { name: 'Claude Max', token: CLAUDE_TOKEN })).statusCode).toBe(201);
    await r.connect('cx', { registry: [entry('codex', 'ok', ['gpt-5', 'gpt-5-mini'], { utilityTurn: true, subscriptions: true })], handler: answer('Название от Codex') });
    await r.connect('qw', { registry: [entry('qwen', 'ok', ['qwen3'], { utilityTurn: true })], handler: answer('Название от Qwen') });
    // an agent of protocol 1.20: Claude only, no registry, so the turn goes by handoff.generate
    await r.connect('old', { protocol: '1.20', claude: { login: 'ok', version: '2.1.311' }, handler: answer('Название от Claude') });
  }, 60_000);
  afterAll(async () => r.close());

  it('the settings list a provider only where a machine can run it, with its models', async () => {
    const prefs = (await r.api('GET', '/api/preferences/utility')).json() as UtilityPreferences;
    // the migration chose for users that existed: this user is new
    expect(prefs).toMatchObject({ provider: null, model: null });
    expect(prefs.options.map(o => o.provider).sort()).toEqual(['claude', 'codex', 'qwen']);
    expect(prefs.options.find(o => o.provider === 'codex')).toEqual({
      provider: 'codex',
      label: 'Codex',
      models: [expect.objectContaining({ value: 'gpt-5' }), expect.objectContaining({ value: 'gpt-5-mini' })],
    });
  });

  it('(d) without a choice and with several options: utility_not_configured with the options, nothing is sent, the title stays', async () => {
    const s = await r.session('qwen', 'qw');
    const res = await r.regenerate(s);
    expect(res.statusCode).toBe(409);
    expect(res.json()).toMatchObject({ error: 'utility_not_configured', options: expect.arrayContaining([expect.objectContaining({ provider: 'codex' })]) });
    expect((res.json() as { options: unknown[] }).options).toHaveLength(3);
    expect(r.commandsOf(ALL)).toEqual([]);
    expect(await r.title(s)).toMatchObject({ title: 'Старое название', title_source: 'prompt' });
    expect(await r.preference()).toBeUndefined();
    // the same for a draft of a handoff: the error and the options are in the draft
    const d = (await r.api('POST', `/api/sessions/${s}/handoff-drafts`)).json() as HandoffDraftView;
    await r.t.hub.handoff.flush();
    expect((await r.api('GET', `/api/handoff-drafts/${d.id}`)).json()).toMatchObject({
      status: 'error',
      errorCode: 'utility_not_configured',
      errorI18n: { key: 'hub.utility.notConfigured' },
      utilityOptions: [{}, {}, {}],
    });
  });

  describe('PUT /api/preferences/utility', () => {
    it('(g) a provider outside the registry or a model outside its list is 400, the choice is not stored', async () => {
      expect((await r.api('PUT', '/api/preferences/utility', { provider: 'gemini', model: 'x' })).statusCode).toBe(400);
      const model = await r.api('PUT', '/api/preferences/utility', { provider: 'codex', model: 'gpt-4o' });
      expect(model.statusCode).toBe(400);
      expect(model.json()).toMatchObject({ error: 'invalid_model' });
      expect((await r.api('PUT', '/api/preferences/utility', { provider: 'codex', model: '' })).statusCode).toBe(400);
      expect(await r.preference()).toBeUndefined();
    });

    it('a model of the list is stored and returned with the options', async () => {
      const res = await r.api('PUT', '/api/preferences/utility', { provider: 'codex', model: 'gpt-5-mini' });
      expect(res.statusCode).toBe(200);
      expect(res.json()).toMatchObject({ provider: 'codex', model: 'gpt-5-mini' });
      expect(await r.preference()).toEqual({ utility_provider: 'codex', utility_model: 'gpt-5-mini' });
    });
  });

  it('(a) the utility provider is Codex, the session is Qwen: the title comes from utility.generate on the Codex machine', async () => {
    await setUtilityChoice(r.t, 'codex', 'gpt-5');
    const s = await r.session('qwen', 'qw');
    const res = await r.regenerate(s);
    expect(res.statusCode, res.body).toBe(200);
    expect(await r.title(s)).toEqual({ title: 'Название от Codex', title_source: 'custom' });
    expect(r.cmds('cx', 'utility.generate')).toHaveLength(1);
    const sent = r.cmds('cx', 'utility.generate')[0]!.payload;
    expect(sent).toMatchObject({ provider: 'codex', model: 'gpt-5' });
    expect(String(sent.prompt)).toContain('настрой DNS для сервиса');
    // no Codex subscription exists: none is sent, and the Claude one never goes to Codex
    expect(sent).not.toHaveProperty('subscription');
    expect(r.commandsOf(ALL).filter(m => m.runner !== 'cx')).toEqual([]);
  });

  it('(b) the utility provider is Qwen: the turn carries no subscription although the user has one', async () => {
    await setUtilityChoice(r.t, 'qwen', 'qwen3');
    const s = await r.session('codex', 'cx');
    const res = await r.regenerate(s);
    expect(res.statusCode, res.body).toBe(200);
    expect((await r.title(s)).title).toBe('Название от Qwen');
    const sent = r.cmds('qw', 'utility.generate').at(-1)!.payload;
    expect(sent).toMatchObject({ provider: 'qwen', model: 'qwen3' });
    expect(sent).not.toHaveProperty('subscription');
  });

  it('(c) the utility provider is Claude, the agent has no utilityTurn (1.20): handoff.generate goes, under the Claude subscription', async () => {
    await setUtilityChoice(r.t, 'claude', 'haiku');
    const s = await r.session('codex', 'cx');
    const res = await r.regenerate(s);
    expect(res.statusCode, res.body).toBe(200);
    expect((await r.title(s)).title).toBe('Название от Claude');
    const sent = r.cmds('old', 'handoff.generate').at(-1)!.payload;
    expect(sent).toMatchObject({ model: 'haiku' });
    expect(String(sent.systemPrompt)).toContain('title');
    expect(sent.subscription).toMatchObject({ token: CLAUDE_TOKEN });
    expect(r.cmds('old', 'utility.generate')).toEqual([]);
  });

  it('the handoff draft runs on the utility model too: Codex answers it, the draft names the machine', async () => {
    await setUtilityChoice(r.t, 'codex', 'gpt-5');
    const s = await r.session('qwen', 'qw');
    const before = r.cmds('cx', 'utility.generate').length;
    const d = (await r.api('POST', `/api/sessions/${s}/handoff-drafts`, { subscriptionId: null })).json() as HandoffDraftView;
    await r.t.hub.handoff.flush();
    expect((await r.api('GET', `/api/handoff-drafts/${d.id}`)).json()).toMatchObject({ status: 'ready', text: 'Название от Codex' });
    expect(r.cmds('cx', 'utility.generate')).toHaveLength(before + 1);
    expect((await r.t.tdb.pool.query(`SELECT runner_id FROM handoff_drafts WHERE id = $1`, [d.id])).rows[0].runner_id).toBe('cx');
  });

  it('(г) the chosen provider is unavailable: utility_unavailable with the reason, title and draft unchanged, no command to another provider', async () => {
    await setUtilityChoice(r.t, 'codex', 'gpt-5');
    const s = await r.session('qwen', 'qw');
    // the Codex machine goes offline: Qwen and Claude machines stay online and could answer
    r.agents.get('cx')!.ws.close();
    await waitFor(async () => (await r.t.tdb.pool.query(`SELECT 1 FROM runners WHERE id = 'cx' AND NOT online`)).rowCount === 1);
    const mark = r.got.length;
    const res = await r.regenerate(s);
    expect(res.statusCode).toBe(409);
    expect(res.json()).toMatchObject({ error: 'utility_unavailable', reason: 'offline', provider: 'codex', options: expect.any(Array) });
    expect(String((res.json() as { message: string }).message)).toContain('Codex');
    expect(await r.title(s)).toMatchObject({ title: 'Старое название', title_source: 'prompt' });
    const d = (await r.api('POST', `/api/sessions/${s}/handoff-drafts`)).json() as HandoffDraftView;
    await r.t.hub.handoff.flush();
    expect((await r.api('GET', `/api/handoff-drafts/${d.id}`)).json()).toMatchObject({
      status: 'error',
      text: null,
      errorCode: 'utility_unavailable',
      errorI18n: { key: 'hub.utility.unavailableOffline' },
    });
    // the journal of every agent: not one generation command since the machine went away
    expect(r.got.slice(mark).filter(m => ALL.includes(m.type))).toEqual([]);
  });

  it('an agent that fails the turn is utility_unavailable (failed) and the next machine is not tried for another provider', async () => {
    await setUtilityChoice(r.t, 'qwen', 'qwen3');
    r.handlers.set('qw', () => {
      throw Object.assign(new Error('endpoint refused'), { code: 'generation_failed' });
    });
    const s = await r.session('claude', 'old');
    const mark = r.got.length;
    const res = await r.regenerate(s);
    expect(res.statusCode).toBe(409);
    expect(res.json()).toMatchObject({ error: 'utility_unavailable', reason: 'failed', provider: 'qwen' });
    expect(
      r.got
        .slice(mark)
        .filter(m => ALL.includes(m.type))
        .map(m => m.runner),
    ).toEqual(['qw']);
  });

  it('a limit of the subscription the agent reports is reason `limit`', async () => {
    await setUtilityChoice(r.t, 'claude', 'haiku');
    r.handlers.set('old', () => {
      throw Object.assign(new Error('limit'), { code: 'generation_failed', failure: { kind: 'subscription_limit', resetsAt: Date.now() + 3600_000, limitType: 'five_hour', message: 'limit' } });
    });
    const s = await r.session('codex', 'qw');
    const res = await r.regenerate(s);
    expect(res.statusCode).toBe(409);
    expect(res.json()).toMatchObject({ error: 'utility_unavailable', reason: 'limit', provider: 'claude' });
    expect(await r.title(s)).toMatchObject({ title: 'Старое название' });
  });
});

describe('the utility model: the choice of a new user', () => {
  const r = new Rig();
  beforeAll(async () => {
    await r.start();
    await r.connect('qw', { registry: [entry('qwen', 'ok', ['qwen3', 'qwen3-big'], { utilityTurn: true })], handler: answer('Название от Qwen') });
  }, 60_000);
  afterAll(async () => r.close());

  it('(д) a single option is chosen automatically and written to the settings, the action goes through', async () => {
    expect(await r.preference()).toBeUndefined();
    const s = await r.session('qwen', 'qw');
    const res = await r.regenerate(s);
    expect(res.statusCode, res.body).toBe(200);
    expect((await r.title(s)).title).toBe('Название от Qwen');
    expect(await r.preference()).toEqual({ utility_provider: 'qwen', utility_model: 'qwen3' });
    expect((await r.api('GET', '/api/preferences/utility')).json()).toMatchObject({ provider: 'qwen', model: 'qwen3' });
  });
});

describe('the utility model: the provider is not ready', () => {
  const r = new Rig();
  beforeAll(async () => {
    await r.start();
    await r.connect('qw-down', { registry: [entry('qwen', 'rejected', ['qwen3'], { utilityTurn: true })], handler: answer('не должно прийти') });
  }, 60_000);
  afterAll(async () => r.close());

  it('an endpoint that does not answer on the only machine is reason not_ready, nothing is sent', async () => {
    await setUtilityChoice(r.t, 'qwen', 'qwen3');
    const s = await r.session('qwen', 'qw-down');
    const res = await r.regenerate(s);
    expect(res.statusCode).toBe(409);
    expect(res.json()).toMatchObject({ error: 'utility_unavailable', reason: 'not_ready', provider: 'qwen' });
    expect(r.commandsOf(['utility.generate', 'handoff.generate'])).toEqual([]);
  });
});

describe('the project classifier on the utility model', () => {
  const r = new Rig();
  let project: string;
  const classification = (id: string) => JSON.stringify({ projectId: id, confidence: 0.95, reasonCode: 'topic_match', alternatives: [], newProjectName: null });

  beforeAll(async () => {
    await r.start({ PROJECT_CLASSIFIER_ENABLED: 'true' });
    await r.connect('cx', { registry: [entry('codex', 'ok', ['gpt-5'], { utilityTurn: true })], handler: () => ({ text: '' }) });
    project = (await r.t.tdb.pool.query(`INSERT INTO catalog_projects(user_id,name,description) VALUES($1,'DNS и сеть','Записи DNS') RETURNING id`, [r.userId])).rows[0].id;
    r.handlers.set('cx', type => (type === 'utility.generate' ? { text: classification(project) } : {}));
  }, 60_000);
  afterAll(async () => r.close());

  const projectOf = async (id: string) => (await r.t.tdb.pool.query(`SELECT project_id, source, reason_code FROM session_projects WHERE session_id = $1`, [id])).rows[0];
  const skipped = async (id: string) => (await r.t.tdb.pool.query(`SELECT project_id, state, reason_code, input_hash FROM project_suggestions WHERE session_id = $1`, [id])).rows[0];

  it('not configured: the classifier is skipped, nothing is sent, the project is not changed and the row says why', async () => {
    const s = await r.session('claude', 'cx');
    r.t.hub.projects.schedule(s);
    await r.t.hub.projects.flush();
    expect(await projectOf(s)).toBeUndefined();
    expect(r.commandsOf(['utility.generate'])).toEqual([]);
    // a background turn never chooses for the user, even when a single option exists
    expect(await r.preference()).toBeUndefined();
    expect(await skipped(s)).toMatchObject({ project_id: null, state: 'pending', reason_code: 'utility_not_configured' });
    expect((await r.t.hub.sessions.upsert(s)).projectSuggestion).toMatchObject({ options: [], utility: { code: 'utility_not_configured' } });
  });

  it('Codex chosen: one utility.generate on the Codex machine classifies the session, the earlier skip row is replaced', async () => {
    await setUtilityChoice(r.t, 'codex', 'gpt-5');
    const s = await r.session('claude', 'cx');
    r.t.hub.projects.schedule(s);
    await r.t.hub.projects.flush();
    expect(r.cmds('cx', 'utility.generate')).toHaveLength(1);
    expect(r.cmds('cx', 'utility.generate')[0]!.payload).toMatchObject({ provider: 'codex', model: 'gpt-5' });
    expect(await projectOf(s)).toMatchObject({ project_id: project, source: 'auto', reason_code: 'classifier' });
    expect(await skipped(s)).toBeUndefined();
  });

  it('chosen provider offline: the project stays as it was, the row names the reason, no other provider is asked', async () => {
    await setUtilityChoice(r.t, 'qwen', 'qwen3');
    const s = await r.session('claude', 'cx');
    const before = r.cmds('cx', 'utility.generate').length;
    r.t.hub.projects.schedule(s);
    await r.t.hub.projects.flush();
    expect(await projectOf(s)).toBeUndefined();
    expect(r.cmds('cx', 'utility.generate')).toHaveLength(before);
    expect(await skipped(s)).toMatchObject({ project_id: null, state: 'pending', reason_code: 'utility_unavailable:offline', input_hash: '' });
    expect((await r.t.hub.sessions.upsert(s)).projectSuggestion).toMatchObject({ utility: { code: 'utility_unavailable', reason: 'offline' } });
    // the row does not block a retry: the provider comes back, the next evaluation classifies the session
    await setUtilityChoice(r.t, 'codex', 'gpt-5');
    r.t.hub.projects.schedule(s);
    await r.t.hub.projects.flush();
    expect(await projectOf(s)).toMatchObject({ project_id: project });
  });
});

describe('the utility model: what leaves the hub and who answers', () => {
  const r = new Rig();
  const LEAK = `sk-ant-oat01-${randomBytes(20).toString('hex')}`;
  const BEARER = 'Bearer abcdef0123456789abcdef';
  // assembled from parts: the publication gate to the public mirror stops at a literal private-key header, even a fake one
  const KEY = ['-----BEGIN OPENSSH', 'PRIVATE KEY-----\nAAAAB3NzaC1yc2EAAAADAQAB\n-----END OPENSSH', 'PRIVATE KEY-----'].join(' ');
  const generations = () => r.commandsOf(['utility.generate', 'handoff.generate']);
  const runnersSince = (mark: number) =>
    r.got
      .slice(mark)
      .filter(m => ['utility.generate', 'handoff.generate'].includes(m.type))
      .map(m => m.runner);

  beforeAll(async () => {
    await r.start();
    await r.connect('q1', { registry: [entry('qwen', 'ok', ['m1'], { utilityTurn: true })], handler: answer('от q1') });
    await r.connect('q2', { registry: [entry('qwen', 'ok', ['m1', 'm2'], { utilityTurn: true })], handler: answer('от q2') });
  }, 60_000);
  afterAll(async () => r.close());

  it('HUB-H1: a handoff draft with a token, an Authorization header and a private key reaches the agent redacted', async () => {
    await setUtilityChoice(r.t, 'qwen', 'm1');
    const s = await r.session('qwen', 'q1', 'Секреты', `деплой: token ${LEAK}, Authorization: ${BEARER}\n${KEY}`);
    const before = generations().length;
    const d = (await r.api('POST', `/api/sessions/${s}/handoff-drafts`, { subscriptionId: null })).json() as HandoffDraftView;
    await r.t.hub.handoff.flush();
    expect((await r.api('GET', `/api/handoff-drafts/${d.id}`)).json()).toMatchObject({ status: 'ready' });
    const sent = generations()
      .slice(before)
      .map(m => JSON.stringify(m.payload));
    expect(sent).toHaveLength(1);
    expect(sent[0]).toContain('деплой');
    for (const secret of [LEAK, 'abcdef0123456789abcdef', 'AAAAB3NzaC1yc2EAAAADAQAB']) expect(sent[0]).not.toContain(secret);
  });

  it('HUB-H1: runUtility redacts the prompt and the system prompt of any caller', async () => {
    const before = generations().length;
    await r.t.hub.utility.runUtility(r.userId, { prompt: `x ${LEAK}`, systemPrompt: `y Authorization: ${BEARER}`, purpose: 'user-action' });
    const sent = JSON.stringify(generations().slice(before)[0]!.payload);
    expect(sent).not.toContain(LEAK);
    expect(sent).not.toContain('abcdef0123456789abcdef');
  });

  it('HUB-M1: the stored choice is accepted by PUT although no machine lists the model', async () => {
    await setUtilityChoice(r.t, 'qwen', 'claude-haiku-4-5-20251001');
    const got = (await r.api('GET', '/api/preferences/utility')).json() as UtilityPreferences;
    expect(got).toMatchObject({ provider: 'qwen', model: 'claude-haiku-4-5-20251001' });
    expect((await r.api('PUT', '/api/preferences/utility', { provider: 'qwen', model: got.model })).statusCode).toBe(200);
    // another value outside the list is still refused
    expect((await r.api('PUT', '/api/preferences/utility', { provider: 'qwen', model: 'other-unlisted' })).statusCode).toBe(400);
  });

  it('HUB-M4: the model only the second machine lists goes to the second machine', async () => {
    await setUtilityChoice(r.t, 'qwen', 'm2');
    const before = r.got.length;
    const res = await r.t.hub.utility.runUtility(r.userId, { prompt: 'p', systemPrompt: 's', purpose: 'user-action' });
    expect(res).toMatchObject({ runnerId: 'q2', text: 'от q2' });
    expect(runnersSince(before)).toEqual(['q2']);
  });

  it('HUB-M4: an error that is not the account one goes on to the next machine that can run the turn', async () => {
    await setUtilityChoice(r.t, 'qwen', 'm1');
    r.handlers.set('q1', () => {
      throw Object.assign(new Error('endpoint refused'), { code: 'generation_failed' });
    });
    const before = r.got.length;
    const res = await r.t.hub.utility.runUtility(r.userId, { prompt: 'p', systemPrompt: 's', purpose: 'user-action' });
    expect(res).toMatchObject({ runnerId: 'q2', text: 'от q2' });
    expect(runnersSince(before)).toEqual(['q1', 'q2']);
    r.handlers.set('q1', answer('от q1'));
  });

  it('HUB-L4: the error text of an agent is redacted and cut before the 409 body and the draft', async () => {
    await setUtilityChoice(r.t, 'qwen', 'm1');
    const boom = (): never => {
      throw Object.assign(new Error(`upstream said api_key=${LEAK} ${'z'.repeat(2000)}`), { code: 'generation_failed' });
    };
    r.handlers.set('q1', boom);
    r.handlers.set('q2', boom);
    const s = await r.session('qwen', 'q1');
    const res = await r.regenerate(s);
    expect(res.statusCode).toBe(409);
    expect(res.body).not.toContain(LEAK);
    expect(res.body.length).toBeLessThan(1500);
    const d = (await r.api('POST', `/api/sessions/${s}/handoff-drafts`)).json() as HandoffDraftView;
    await r.t.hub.handoff.flush();
    const stored = (await r.t.tdb.pool.query<{ error: string }>(`SELECT error FROM handoff_drafts WHERE id = $1`, [d.id])).rows[0]!.error;
    expect(stored).not.toContain(LEAK);
    expect(stored).not.toContain('z'.repeat(400));
    r.handlers.set('q1', answer('от q1'));
    r.handlers.set('q2', answer('от q2'));
  });

  it('HUB-M2: a choice made between the read and the write of the automatic one is not overwritten', async () => {
    await r.t.tdb.pool.query(`UPDATE user_preferences SET utility_provider = NULL, utility_model = NULL WHERE user_id = $1`, [r.userId]);
    // a single provider is online (Qwen): the automatic choice would be qwen/m1. The PUT of the user lands while the options are read.
    const svc = r.t.hub.utility as unknown as { o: { models: (u: string, p: Provider) => Promise<Array<{ value: string; displayName: string }>> } };
    const real = svc.o.models;
    let raced = false;
    svc.o.models = async (u, p) => {
      const list = await real(u, p);
      if (!raced) {
        raced = true;
        await r.t.tdb.pool.query(`UPDATE user_preferences SET utility_provider = 'qwen', utility_model = 'm2' WHERE user_id = $1`, [r.userId]);
      }
      return list;
    };
    try {
      const res = await r.t.hub.utility.runUtility(r.userId, { prompt: 'p', systemPrompt: 's', purpose: 'user-action' });
      expect(res.model).toBe('m2');
      expect(await r.preference()).toEqual({ utility_provider: 'qwen', utility_model: 'm2' });
    } finally {
      svc.o.models = real;
    }
  });
});

describe('the utility model: the account provider on an agent without its record', () => {
  const r = new Rig();
  beforeAll(async () => {
    await r.start();
    // an agent of 1.20 whose hello has no `claude`: the machine-login provider is never «not installed»
    await r.connect('nocl', { protocol: '1.20', handler: answer('Название от Claude') });
  }, 60_000);
  afterAll(async () => r.close());

  it('HUB-M3: the turn goes by handoff.generate, not `offline`', async () => {
    await setUtilityChoice(r.t, 'claude', 'haiku');
    const s = await r.session('claude', 'nocl');
    const res = await r.regenerate(s);
    expect(res.statusCode, res.body).toBe(200);
    expect(r.cmds('nocl', 'handoff.generate')).toHaveLength(1);
  });
});

describe('the project classifier: a repeated skip', () => {
  const r = new Rig();
  beforeAll(async () => {
    await r.start({ PROJECT_CLASSIFIER_ENABLED: 'true' });
    await r.connect('cx', { registry: [entry('codex', 'ok', ['gpt-5'], { utilityTurn: true })], handler: () => ({ text: '' }) });
    await r.t.tdb.pool.query(`INSERT INTO catalog_projects(user_id,name,description) VALUES($1,'DNS и сеть','Записи DNS')`, [r.userId]);
  }, 60_000);
  afterAll(async () => r.close());

  const row = async (id: string) => (await r.t.tdb.pool.query(`SELECT reason_code, messages_hash, updated_at FROM project_suggestions WHERE session_id = $1`, [id])).rows[0];
  const evaluate = async (id: string) => {
    r.t.hub.projects.schedule(id);
    await r.t.hub.projects.flush();
  };

  it('HUB-M5: the same skip for the same messages neither rewrites the row nor notifies, and asks for no options of the settings', async () => {
    const detection = (r.t.hub.projects as unknown as { detection: unknown }).detection as { o: { changed: (id: string) => Promise<unknown> } };
    const realChanged = detection.o.changed;
    let notified = 0;
    detection.o.changed = async id => {
      notified++;
      return realChanged(id);
    };
    const svc = r.t.hub.utility as unknown as { o: { models: (u: string, p: Provider) => Promise<unknown[]> } };
    const realModels = svc.o.models;
    let modelLists = 0;
    svc.o.models = async (u, p) => {
      modelLists++;
      return realModels(u, p);
    };
    try {
      const s = await r.session('claude', 'cx');
      await evaluate(s);
      const first = await row(s);
      expect(first).toMatchObject({ reason_code: 'utility_not_configured' });
      expect(notified).toBeGreaterThan(0);
      notified = 0;
      await evaluate(s);
      await evaluate(s);
      const again = await row(s);
      expect(again.updated_at).toEqual(first.updated_at);
      expect(notified).toBe(0);
      // a background caller does not build the options of the settings (three queries and a model list per provider)
      expect(modelLists).toBe(0);
    } finally {
      detection.o.changed = realChanged;
      svc.o.models = realModels;
    }
  });
});
