/**
 * Managed machines over MockHub (change compute-providers, design D3–D13; task 10.8): the row of the pool «Корпоративные машины» in /api/sidebar
 * and /api/runners, the phases of the machine (absent → starting → running → asleep) played over /ws/ui (`managed.machine`, `runner.status`),
 * 202 `machine_starting` to a launch and 202 `waking` to a message while the machine is not up, «Усыпить машину» with 409 `machine_busy`,
 * the terminal over `WS /ws/terminal/:machineId` (`{type:'input'|'resize'}` → binary output and `{type:'status'}` ←, close codes of TerminalCloseCode), the pools
 * of the administrator, the git hosts, the credentials and the home repository. The contract is shared/src/managed.ts and shared/src/git.ts;
 * the live hub is checked by QA (tasks 17.x). Registered after MockHub.install (and installMultiUser), so these routes win. The design review
 * (UI review 1) adds a start that fails, a pool that is paused or in error, a terminal that waits before the hub answers, a refused token and
 * the answers of the agent in words of a real session instead of a placeholder.
 */
import type { Page, Route, WebSocketRoute } from '@playwright/test';
import { allowedSessionSettings } from '../../shared/src/sessionSettings.js';
import { SESSION_SETTINGS_PROVIDERS } from '../../shared/src/providers.js';
import { MockHub, RUNNERS, type MockSession } from './hub.js';

type Json = Record<string, unknown>;
type Phase = 'absent' | 'starting' | 'running' | 'stopping' | 'asleep' | 'failed';

export const MANAGED_ID = 'mm-1';
const POOL = 'pool-1';

const now = () => new Date().toISOString();

/** The answer of the real hub to session settings outside the allowlist of a provider: 400 `{provider, key}` (the first key of the first provider). */
function refusedSettings(settings: unknown): Json | null {
  if (!settings || typeof settings !== 'object') return null;
  for (const provider of SESSION_SETTINGS_PROVIDERS) {
    const v = (settings as Json)[provider];
    if (!v || typeof v !== 'object') continue;
    const key = allowedSessionSettings(provider, v as Json).dropped[0];
    if (key !== undefined) return { error: 'invalid_request', provider, key, message: `Настройки сессий ${provider}: the key ${key} is not allowed` };
  }
  return null;
}

/** What the hub of protocol 1.28 shows for a managed machine whose agent never connected (`expectedProviders`, shared/src/providers.ts). */
const EXPECTED_PROVIDERS: Json[] = [
  { id: 'claude', version: null, login: 'unknown', capabilities: { effort: true, contextUsage: 'breakdown', mcpRegistry: true, limits: 'probe-turn', subscriptions: true, sessionSettings: true } },
  { id: 'codex', version: null, login: 'unknown', capabilities: { contextUsage: 'summary', mcpRegistry: true, limits: 'account-read', subscriptions: true, deviceLogin: true, sessionSettings: true } },
];

export const PROVIDER = {
  id: 'example',
  label: 'Example cloud',
  settingsSchema: {
    type: 'object',
    required: ['region', 'apiKey'],
    properties: {
      region: { type: 'string', title: 'Регион', description: 'Например eu-1' },
      size: { type: 'integer', title: 'Ядра', minimum: 1, maximum: 16, default: 2 },
      flavor: { type: 'string', title: 'Тип машины', enum: ['standard', 'gpu'] },
      public: { type: 'boolean', title: 'Публичный адрес' },
      bootstrap: { type: 'string', title: 'Скрипт подготовки', format: 'textarea', description: 'Выполняется при создании диска' },
      apiKey: { type: 'string', title: 'Ключ API', 'x-secret': true },
    },
  },
};

const pool = (over: Json = {}): Json => ({
  id: POOL,
  name: 'Корпоративные машины',
  providerId: 'example',
  config: { region: 'eu-1', size: 4, flavor: 'standard', public: false },
  secretsSet: ['apiKey'],
  agentEnv: [
    { name: 'QWEN_OPENAI_BASE_URL', secret: false, value: 'https://llm.example.com/v1', set: true },
    { name: 'QWEN_OPENAI_API_KEY', secret: true, set: true },
  ],
  accessGroups: ['agents-pilot'],
  sleepAfterMin: 120,
  diskRetentionDays: 30,
  hubUrl: null,
  sessionSettings: { claude: { attribution: { commit: '', pr: '' } } },
  status: 'ok',
  statusReason: null,
  checkedAt: now(),
  machineCount: 2,
  createdAt: now(),
  updatedAt: now(),
  ...over,
});

export interface ManagedOptions {
  /** The phase the machine starts in. */
  phase?: Phase;
  /** How long a start takes, ms. */
  startMs?: number;
  /** The ordinary machines of /api/runners (installMultiUser's MACHINES or MockHub's RUNNERS). */
  machines?: Json[];
  /** The start fails with this reason (phase `failed`). */
  failStart?: string;
  /** The status of the pool: paused by the administrator or in error. */
  poolStatus?: 'ok' | 'disabled' | 'error';
  /** Why the pool is in error. */
  poolReason?: string;
  /** The terminal socket says nothing for this long (the tab shows «Подключение…»). */
  terminalHoldMs?: number;
  /** The role of the user: a user gets 403 from the API of pools. */
  role?: 'admin' | 'user';
  /** «Проверить» and «Сохранить» of a pool answer after this long (the pending «Проверяю…»/«Сохраняю…»). */
  slowMs?: number;
}

/** The answers of the agent on the managed machine: what a real session says to these messages. */
export function managedAnswer(text: string): string {
  if (text === 'Привет, где мы?')
    return (
      'Мы на вашей управляемой машине «Корпоративные машины» (Debian 12), в домашней папке /home/agent.' +
      ' Рядом склонирован домашний репозиторий notes: ветка main, рабочее дерево чистое. С чего начнём?'
    );
  if (text === 'продолжай') return 'Продолжаю после сна машины: файлы в ~/notes на месте, ветка main совпадает с origin/main. Осталось дописать раздел «Релиз 0.13» в CHANGELOG.md — сделать?';
  return `Сделал: ${text}. Изменения в ~/notes, git status чистый.`;
}

export class ManagedMock {
  phase: Phase;
  online: boolean;
  reasons: Json[] = [];
  terminals = new Set<WebSocketRoute>();
  /** managed-machines-polish 5.3: terminal sockets the web opened, `{type:'close'}` messages it sent. */
  terminalSockets = 0;
  terminalCloses = 0;
  private termSeq = 0;
  starting: Promise<void> | null = null;
  requests: Array<{ method: string; path: string; body: unknown }> = [];
  pools: Json[];
  hosts: Json[] = [
    {
      id: 'h1',
      host: 'gitlab.example.com',
      kind: 'gitlab',
      oauthClientId: 'agent-hub-app',
      hasSecret: true,
      scopes: 'read_user read_repository write_repository',
      redirectUri: 'https://hub.example.com/git/oauth/callback',
      createdAt: now(),
    },
    { id: 'h2', host: 'git.example.org', kind: 'token', oauthClientId: null, hasSecret: false, scopes: '', redirectUri: 'https://hub.example.com/git/oauth/callback', createdAt: now() },
  ];
  creds: Json[] = [
    { hostId: 'h1', host: 'gitlab.example.com', hostKind: 'gitlab', kind: 'oauth', username: 'alice', state: 'ok', createdAt: now(), lastUsedAt: now(), rejectedAt: null },
    { hostId: 'h2', host: 'git.example.org', hostKind: 'token', kind: 'token', username: 'alice', state: 'relogin', createdAt: now(), lastUsedAt: null, rejectedAt: null },
  ];
  homeRepo: Json = { remote: 'https://gitlab.example.com/alice/notes.git', folder: 'notes' };
  private seq = 0;

  constructor(
    readonly hub: MockHub,
    readonly opts: ManagedOptions = {},
  ) {
    this.phase = opts.phase ?? 'absent';
    this.online = this.phase === 'running';
    const status = opts.poolStatus ?? 'ok';
    this.pools = [pool({ status, statusReason: status === 'error' ? (opts.poolReason ?? null) : null })];
    hub.answerFor = (s: MockSession, text: string) => (s.runnerId === MANAGED_ID ? managedAnswer(text) : undefined);
  }

  get up(): boolean {
    return this.phase === 'running' && this.online;
  }

  view(): Json {
    const idle = this.phase === 'running' && !this.reasons.length;
    return {
      poolId: POOL,
      phase: this.phase,
      reasons: this.phase === 'running' ? this.reasons : [],
      sleepsAt: idle ? new Date(Date.now() + 90 * 60_000).toISOString() : null,
      updateTo: null,
      failure: this.phase === 'failed' ? (this.opts.failStart ?? null) : null,
      diskDeleteAfter: null,
      poolStatus: this.opts.poolStatus ?? 'ok',
      terminal: true,
    };
  }

  runner(): Json {
    const known = this.phase !== 'absent';
    return {
      id: MANAGED_ID,
      name: 'Корпоративные машины',
      kind: 'managed',
      os: known ? 'Debian 12' : null,
      online: this.online,
      lastSeenAt: known ? now() : null,
      agentVersion: known ? '0.13.0' : null,
      claudeVersion: known ? '2.1.310' : null,
      protocolVersion: known ? '1.27' : null,
      incompatible: false,
      defaultDir: '/home/agent/notes',
      homeDir: '/home/agent',
      state: 'active',
      claudeLogin: known ? 'ok' : null,
      outdated: false,
      update: null,
      // managed-machines-polish D5: before the first hello the hub gives the providers of the build it will start (no endpoint provider)
      providerRegistry: known ? [{ id: 'claude', version: '2.1.310', login: 'ok', capabilities: { effort: true, subscriptions: true, mcpRegistry: true } }] : EXPECTED_PROVIDERS,
      managed: this.view(),
    };
  }

  /** `managed.machine` and `runner.status` to every window. */
  broadcast(): void {
    this.hub.push({ type: 'runner.status', runner: this.runner() });
    this.hub.push({ type: 'managed.machine', runnerId: MANAGED_ID, machine: this.view() });
  }

  /** absent/asleep → starting → running (the agent connects after `startMs`). One start for several actions. */
  start(): Promise<void> {
    if (this.up) return Promise.resolve();
    if (this.starting) return this.starting;
    this.phase = 'starting';
    this.online = false;
    this.broadcast();
    this.starting = new Promise(resolve =>
      setTimeout(() => {
        this.phase = this.opts.failStart ? 'failed' : 'running';
        this.online = !this.opts.failStart;
        this.starting = null;
        this.broadcast();
        if (!this.opts.failStart) resolve();
      }, this.opts.startMs ?? 1500),
    );
    return this.starting;
  }

  /** The reasons the hub sees; an open terminal adds its own. */
  setReasons(list: Json[]): void {
    this.reasons = list;
    this.broadcast();
  }

  /** Falls asleep: the sessions of the machine sleep, its terminals close with 4001. */
  sleep(): void {
    for (const ws of this.terminals) void ws.close({ code: 4001, reason: 'machine_asleep' });
    this.terminals.clear();
    this.reasons = [];
    this.phase = 'asleep';
    this.online = false;
    for (const s of this.hub.sessions.values()) {
      if (s.runnerId !== MANAGED_ID) continue;
      this.hub.upsert({ ...s, status: 'sleeping', processAlive: false, sleptAt: now() });
    }
    this.broadcast();
  }

  /** A turn of a session on the managed machine: the user line, «работает», the answer, «ждёт». */
  private reply(sid: string, text: string): void {
    const s = this.hub.sessions.get(sid);
    if (!s) return;
    const n = `mm${++this.seq}`;
    const events = this.hub.events.get(sid) ?? [];
    this.hub.events.set(sid, events);
    const user = { kind: 'line', id: `l:9:0:${n}u`, ts: now(), line: { type: 'user', uuid: `${n}u`, message: { role: 'user', content: text } } };
    events.push(user);
    this.hub.upsert({ ...s, status: 'working', processAlive: true, sleptAt: null, lastInputAt: now(), lastEventAt: now() });
    this.hub.push({ type: 'session.events', sessionId: sid, events: [user] });
    setTimeout(() => {
      const answer = {
        kind: 'line',
        id: `l:9:0:${n}a`,
        ts: now(),
        line: { type: 'assistant', uuid: `${n}a`, message: { id: `m-${n}`, role: 'assistant', content: [{ type: 'text', text: managedAnswer(text) }] } },
      };
      events.push(answer);
      this.hub.push({ type: 'session.events', sessionId: sid, events: [answer] });
      this.hub.upsert({ ...this.hub.sessions.get(sid)!, status: 'waiting', lastTurnEndAt: now(), sleepsAt: new Date(Date.now() + 30 * 60_000).toISOString() });
    }, 400);
  }

  private terminal(ws: WebSocketRoute): void {
    const url = new URL(ws.url());
    const cwd = url.searchParams.get('cwd');
    const where = cwd ? cwd.replace('/home/agent', '~') : '~';
    const prompt = `\x1b[32magent@corp\x1b[0m:\x1b[34m${where}\x1b[0m$ `;
    let line = '';
    // the hub sends the output of the shell as binary frames (the bytes of the pty)
    const out = (text: string) => ws.send(Buffer.from(text, 'utf8'));
    this.terminalSockets++;
    const termId = `term-${++this.termSeq}`;
    ws.onMessage(raw => {
      const f = JSON.parse(String(raw)) as { type: string; data?: string };
      // managed-machines-polish D2: the tab is closed — the shell ends at once
      if (f.type === 'close') {
        this.terminalCloses++;
        if (this.terminals.delete(ws)) this.setReasons(this.reasons.filter(r => r.kind !== 'terminal'));
        void ws.close({ code: 1000, reason: 'closed' });
        return;
      }
      if (f.type !== 'input' || f.data === undefined) return;
      for (const ch of f.data) {
        if (ch !== '\r') {
          line += ch;
          out(ch);
          continue;
        }
        const cmd = line.trim();
        line = '';
        if (cmd === 'exit') {
          out('\r\nexit\r\n');
          this.terminals.delete(ws);
          this.setReasons(this.reasons.filter(r => r.kind !== 'terminal'));
          void ws.close({ code: 4002, reason: 'session_ended' });
          return;
        }
        if (cmd === 'git status') out('\r\nOn branch main\r\nYour branch is up to date with \x1b[31morigin/main\x1b[0m.\r\n\r\nnothing to commit, working tree clean\r\n' + prompt);
        else if (cmd === 'pwd') out(`\r\n${cwd ?? '/home/agent'}\r\n${prompt}`);
        else out(`\r\n${prompt}`);
      }
    });
    ws.onClose(() => {
      if (!this.terminals.delete(ws)) return;
      this.setReasons(this.reasons.filter(r => r.kind !== 'terminal'));
    });
    // the hub says `waking` while it wakes the machine, `ready` once the shell is open
    // the handlers are on the socket at once (a route without them goes to the server); the hub may say nothing for a while — «Подключение…»
    // every socket of the test waits
    const hold = this.opts.terminalHoldMs ?? 0;
    setTimeout(() => {
      if (!this.up) ws.send(JSON.stringify({ type: 'status', status: 'waking' }));
      void this.start().then(() => {
        this.terminals.add(ws);
        this.setReasons([...this.reasons.filter(r => r.kind !== 'terminal'), { kind: 'terminal' }]);
        ws.send(JSON.stringify({ type: 'status', status: 'ready', termId, resumed: false }));
        out(`Debian GNU/Linux 12 · managed machine\r\n${prompt}`);
      });
    }, hold);
  }

  async install(page: Page): Promise<void> {
    const ok = (r: Route, b: unknown, status = 200) => r.fulfill({ status, contentType: 'application/json', body: JSON.stringify(b) });
    const body = (r: Route): Json => {
      try {
        return (r.request().postDataJSON() as Json) ?? {};
      } catch {
        return {};
      }
    };
    const log = (r: Route) => {
      const req = r.request();
      this.requests.push({ method: req.method(), path: new URL(req.url()).pathname, body: body(r) });
    };
    await page.routeWebSocket(/\/ws\/terminal\//, ws => this.terminal(ws));
    await page.route(/\/api\/sidebar/, r => {
      const cron = new URL(r.request().url()).searchParams.get('cron') === '1';
      const sb = this.hub.sidebar(cron);
      return ok(r, { ...sb, runners: [...sb.runners, this.runner()] });
    });
    await page.route(/\/api\/runners$/, r => {
      if (r.request().method() !== 'GET') return r.fallback();
      return ok(r, { runners: [...(this.opts.machines ?? RUNNERS.map(x => ({ ...x, state: 'active' }))), this.runner()], agentVersion: '0.13.0' });
    });
    await page.route(/\/api\/sessions$/, r => {
      const b = body(r);
      if (r.request().method() !== 'POST' || b.runnerId !== MANAGED_ID) return r.fallback();
      log(r);
      if (this.up) return r.fallback();
      void this.start();
      return ok(r, { error: 'machine_starting', message: 'Машина запускается' }, 202);
    });
    await page.route(/\/api\/sessions\/[^/]+\/(messages|wake)$/, r => {
      const path = new URL(r.request().url()).pathname;
      const sid = path.split('/')[3]!;
      const s = this.hub.sessions.get(sid);
      if (!s || s.runnerId !== MANAGED_ID) return r.fallback();
      log(r);
      const text = String(body(r).text ?? '');
      if (this.up) {
        if (text) this.reply(sid, text);
        return ok(r, { session: this.hub.sessions.get(sid) }, 202);
      }
      void this.start().then(() => {
        if (text) this.reply(sid, text);
      });
      return ok(r, { session: s, status: 'waking' }, 202);
    });
    await page.route(/\/api\/managed\//, async r => {
      log(r);
      const req = r.request();
      const path = new URL(req.url()).pathname;
      const method = req.method();
      if (this.opts.role === 'user' && (path.startsWith('/api/managed/pools') || path === '/api/managed/providers')) return ok(r, { error: 'forbidden', message: 'Только администратор' }, 403);
      if (path === `/api/managed/machines/${MANAGED_ID}/sleep` && method === 'POST') {
        if (this.reasons.length && !body(r).force) return ok(r, { error: 'machine_busy', message: 'Машина занята', reasons: this.reasons }, 409);
        this.phase = 'stopping';
        this.broadcast();
        setTimeout(() => this.sleep(), 300);
        return ok(r, { runner: this.runner() }, 202);
      }
      if (path === '/api/managed/providers') return ok(r, { providers: [PROVIDER] });
      if (path === '/api/managed/pools' && method === 'GET') return ok(r, { pools: this.pools });
      if ((path === '/api/managed/pools/check' || (path === '/api/managed/pools' && method === 'POST')) && this.opts.slowMs) await new Promise(res => setTimeout(res, this.opts.slowMs));
      if (path === '/api/managed/pools/check') return ok(r, (body(r).config as Json | undefined)?.apiKey === 'bad' ? { ok: false, reason: 'ключ API отклонён провайдером' } : { ok: true });
      if ((path === '/api/managed/pools' && method === 'POST') || (/^\/api\/managed\/pools\/[^/]+$/.test(path) && method === 'PATCH')) {
        const refused = refusedSettings(body(r).sessionSettings);
        if (refused) return ok(r, refused, 400);
      }
      if (path === '/api/managed/pools' && method === 'POST') {
        const p = pool({ ...body(r), id: `pool-${this.pools.length + 1}`, secretsSet: ['apiKey'], machineCount: 0, agentEnv: [] });
        this.pools.push(p);
        return ok(r, p, 201);
      }
      if (/^\/api\/managed\/pools\/[^/]+\/machines$/.test(path))
        return ok(r, {
          machines: [
            { ...this.view(), runnerId: MANAGED_ID, userId: 'u1', userEmail: 'alice@example.com', startedAt: now(), stoppedAt: null, agentVersion: '0.13.0', lastSeenAt: now() },
            {
              poolId: POOL,
              phase: 'asleep',
              reasons: [],
              sleepsAt: null,
              updateTo: null,
              failure: null,
              diskDeleteAfter: new Date(Date.now() + 25 * 86_400_000).toISOString(),
              runnerId: 'mm-2',
              userId: 'u3',
              userEmail: 'colleague@example.com',
              startedAt: null,
              stoppedAt: new Date(Date.now() - 5 * 86_400_000).toISOString(),
              agentVersion: '0.11.4',
              lastSeenAt: new Date(Date.now() - 5 * 86_400_000).toISOString(),
            },
          ],
        });
      const pm = /^\/api\/managed\/pools\/([^/]+)$/.exec(path);
      if (pm && method === 'PATCH') {
        const i = this.pools.findIndex(p => p.id === pm[1]);
        const { disabled, ...rest } = body(r);
        const status = disabled === undefined ? {} : { status: disabled ? ('disabled' as const) : ('ok' as const) };
        this.pools[i] = { ...this.pools[i], ...rest, ...status, updatedAt: now() };
        return ok(r, this.pools[i]);
      }
      if (pm && method === 'DELETE') return ok(r, { error: 'pool_has_machines', message: 'На площадке есть машины' }, 409);
      return ok(r, { error: 'not_found' }, 404);
    });
    await page.route(/\/api\/git\//, r => {
      log(r);
      const req = r.request();
      const path = new URL(req.url()).pathname;
      const method = req.method();
      if (path === '/api/git/hosts' && method === 'GET') return ok(r, { hosts: this.hosts });
      if (path === '/api/git/credentials' && method === 'GET') return ok(r, { credentials: this.creds });
      const cm = /^\/api\/git\/credentials\/([^/]+)$/.exec(path);
      if (cm && method === 'PUT' && body(r).token === 'glpat-expired') return ok(r, { error: 'invalid_request', message: 'git.example.org отклонил токен: срок действия истёк' }, 400);
      if (cm && method === 'PUT') {
        const h = this.hosts.find(x => x.id === cm[1])!;
        const c = { hostId: h.id, host: h.host, hostKind: h.kind, kind: 'token', username: body(r).username, state: 'ok', createdAt: now(), lastUsedAt: null, rejectedAt: null };
        this.creds = [...this.creds.filter(x => x.hostId !== h.id), c];
        return ok(r, c);
      }
      if (cm && method === 'DELETE') {
        this.creds = this.creds.filter(x => x.hostId !== cm[1]);
        return r.fulfill({ status: 204 });
      }
      if (path === '/api/git/hosts' && method === 'POST') {
        const b = body(r);
        const h = {
          id: `h${this.hosts.length + 1}`,
          host: b.host,
          kind: b.kind,
          oauthClientId: b.oauthClientId ?? null,
          hasSecret: !!b.oauthSecret,
          scopes: b.scopes ?? '',
          redirectUri: 'https://hub.example.com/git/oauth/callback',
          createdAt: now(),
        };
        this.hosts.push(h);
        return ok(r, h, 201);
      }
      return ok(r, { error: 'not_found' }, 404);
    });
    await page.route(/\/api\/preferences\/home-repo$/, r => {
      log(r);
      if (r.request().method() === 'PUT') {
        const b = body(r);
        this.homeRepo = {
          remote: b.remote ?? null,
          folder: b.remote
            ? (b.folder ??
              String(b.remote)
                .split('/')
                .pop()!
                .replace(/\.git$/, ''))
            : null,
        };
      }
      return ok(r, this.homeRepo);
    });
  }
}
