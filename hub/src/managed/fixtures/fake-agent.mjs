// A scripted agent of a managed machine for the integration tests of the hub (change compute-providers): the `process` provider runs it instead of the
// real agent, so the hub is tested against the protocol 1.27 only. It connects with HUB_URL and AGENT_TOKEN, says hello as the machine
// AGENT_HUB_MANAGED_MACHINE_ID and answers the commands of the hub. What it does is steered by files in $HOME/.fake-agent/ (the test writes them):
// `sleep` — `refuse` or `silent` (machine.sleep.check), `clone-fail` — the text of a failed clone. A prompt with `[hold]` keeps the turn running until
// the session is stopped or interrupted. Env: FAKE_AGENT_HELLO (`none` — no hello, `plain` — no `managed`), FAKE_AGENT_VERSION, FAKE_AGENT_PROTOCOL,
// FAKE_AGENT_PROVIDERS (JSON of providerRegistry), FAKE_AGENT_HELLO_DELAY_MS (the hello waits). More files: `clone-delay` — a clone takes this many ms,
// `reconnect` — a lost connection is opened again after this many ms with the same token (else the agent exits), `reattach` — `1`: the agent declares
// `terminal.reattach` (protocol 1.28) and lists its open terminals in hello (managed-machines-polish D3). Each terminal has a pid of its own: `echo $$` prints
// it; `terminal.close` appends the id of the terminal to `closed`, `terminal.resize` appends `<id> <cols>x<rows>` to `resized`. Every session.start and
// session.resume is written as a line of JSON `{type, payload}`
// to $HOME/.fake-agent/launches.jsonl (the test reads what the hub sent).
import { appendFileSync, existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { hostname } from 'node:os';
import { join } from 'node:path';
import { WebSocket } from 'ws';

const home = process.env.HOME;
const control = join(home, '.fake-agent');
let ws = null;
let sleeping = false;
/** Hub session id → `working` | `waiting`. */
const sessions = new Map();
/** Open terminals: id → the pid of its shell. */
const terminals = new Map();
let nextPid = 4100;

const send = (type, payload, extra = {}) => ws.send(JSON.stringify({ v: 1, type, ts: Date.now(), payload, ...extra }));
const ok = (id, result) => send('cmd.ok', result === undefined ? {} : { result }, { re: id });
const fail = (id, code, message) => send('cmd.error', { code, message }, { re: id });
const flag = name => (existsSync(join(control, name)) ? readFileSync(join(control, name), 'utf8').trim() : '');

const PROVIDERS = process.env.FAKE_AGENT_PROVIDERS
  ? JSON.parse(process.env.FAKE_AGENT_PROVIDERS)
  : ['claude', 'codex', 'qwen'].map(id => ({ id, version: '1.0.0', login: 'ok', models: [{ value: 'm1', displayName: 'M1' }], capabilities: {} }));

function state(sessionId, s, processAlive = true) {
  sessions.set(sessionId, s);
  send('session.state', { sessionId, state: s, processAlive });
}

function turn(sessionId, prompt) {
  state(sessionId, 'working');
  if (String(prompt ?? '').includes('[hold]')) return;
  setTimeout(() => {
    if (sessions.get(sessionId) === 'working') state(sessionId, 'waiting');
  }, 30);
}

function hello() {
  const mode = process.env.FAKE_AGENT_HELLO ?? 'managed';
  if (mode === 'none') return;
  const reattach = flag('reattach') === '1';
  send('hello', {
    protocol: process.env.FAKE_AGENT_PROTOCOL ?? (reattach ? '1.28' : '1.27'),
    agentVersion: process.env.FAKE_AGENT_VERSION ?? '0.13.0',
    sdkVersion: '0.3.310',
    claudeCodeVersion: '2.1.310',
    hostname: `${hostname()}-${process.env.AGENT_HUB_MANAGED_MACHINE_ID}`,
    os: process.platform === 'win32' ? 'Windows' : 'Linux',
    homeDir: home,
    vaultRoot: null,
    liveSessions: [],
    files: [],
    clockMs: Date.now(),
    capabilities: ['terminal.pty', 'workspace.clone', 'git.credentials', 'machine.sleep', ...(reattach ? ['terminal.reattach'] : [])],
    ...(reattach && terminals.size ? { terminals: [...terminals.keys()].map(termId => ({ termId })) } : {}),
    providerRegistry: PROVIDERS,
    ...(mode === 'plain' ? {} : { managed: { machineId: process.env.AGENT_HUB_MANAGED_MACHINE_ID } }),
  });
}

function onOpen() {
  const delay = Number(process.env.FAKE_AGENT_HELLO_DELAY_MS ?? 0);
  if (delay > 0) setTimeout(hello, delay);
  else hello();
}

function onMessage(raw) {
  const m = JSON.parse(raw.toString());
  const p = m.payload ?? {};
  switch (m.type) {
    case 'welcome':
    case 'peers.reply':
    case 'git.credential.reply':
      return;
    case 'fs.stat': {
      try {
        const st = statSync(p.path);
        return ok(m.id, { exists: true, isDir: st.isDirectory(), size: st.size, mtimeMs: st.mtimeMs });
      } catch {
        return ok(m.id, { exists: false, isDir: false });
      }
    }
    case 'session.start':
    case 'session.resume': {
      mkdirSync(control, { recursive: true });
      appendFileSync(join(control, 'launches.jsonl'), `${JSON.stringify({ type: m.type, payload: p })}\n`);
      if (sleeping) return fail(m.id, 'machine_sleeping', 'the machine is falling asleep');
      ok(m.id, { models: [] });
      if (m.type === 'session.start' || p.prompt) turn(p.sessionId, p.prompt);
      else state(p.sessionId, 'waiting');
      return;
    }
    case 'session.send':
      ok(m.id);
      return turn(p.sessionId, p.text);
    case 'session.interrupt':
      ok(m.id);
      return state(p.sessionId, 'waiting');
    case 'session.stop':
      ok(m.id);
      sessions.delete(p.sessionId);
      return send('session.exited', { sessionId: p.sessionId, code: 0, reason: 'stopped' });
    case 'machine.sleep.check': {
      const verdict = flag('sleep');
      if (verdict === 'silent') return;
      if (verdict === 'refuse') return ok(m.id, { ok: false, reasons: [{ kind: 'background', detail: 'a process started from a session' }] });
      sleeping = true;
      return ok(m.id, { ok: true, reasons: [] });
    }
    case 'machine.sleep.cancel':
      sleeping = false;
      return ok(m.id);
    case 'workspace.clone': {
      if (existsSync(p.dir)) return ok(m.id, { dir: p.dir, cloned: false });
      send('workspace.clone.progress', { cmdId: m.id, text: `Cloning into '${p.dir}'...` });
      const failure = flag('clone-fail');
      if (failure) return fail(m.id, 'clone_failed', failure);
      const finish = () => {
        mkdirSync(p.dir, { recursive: true });
        writeFileSync(join(p.dir, 'README.md'), `${p.remote}\n`);
        ok(m.id, { dir: p.dir, cloned: true });
      };
      const delay = Number(flag('clone-delay') || 0);
      if (delay > 0) return void setTimeout(finish, delay);
      return finish();
    }
    case 'terminal.open':
      terminals.set(p.termId, nextPid++);
      ok(m.id);
      return send('terminal.output', { termId: p.termId, data: Buffer.from(`fake shell in ${p.cwd ?? home}\r\n`).toString('base64') });
    case 'terminal.input':
      if (p.data.includes('exit\r')) {
        terminals.delete(p.termId);
        return send('terminal.exit', { termId: p.termId, code: 0 });
      }
      if (p.data.includes('echo $$')) return send('terminal.output', { termId: p.termId, data: Buffer.from(`pid ${terminals.get(p.termId)}\r\n`).toString('base64') });
      // `later <ms> <bytes> <text>`: after <ms>, <bytes> bytes of output that end with <text> (output while nobody watches)
      if (p.data.startsWith('later ')) {
        const [, ms, bytes, text] = p.data.trim().split(' ');
        const body = `${'.'.repeat(Math.max(0, Number(bytes) - text.length))}${text}`;
        return void setTimeout(() => {
          for (let i = 0; i < body.length; i += 1024) send('terminal.output', { termId: p.termId, data: Buffer.from(body.slice(i, i + 1024)).toString('base64') });
        }, Number(ms));
      }
      return send('terminal.output', { termId: p.termId, data: Buffer.from(p.data).toString('base64') });
    case 'terminal.close':
      if (!terminals.delete(p.termId)) return;
      mkdirSync(control, { recursive: true });
      appendFileSync(join(control, 'closed'), `${p.termId}\n`);
      return send('terminal.exit', { termId: p.termId, code: null });
    case 'terminal.resize':
      mkdirSync(control, { recursive: true });
      appendFileSync(join(control, 'resized'), `${p.termId} ${p.cols}x${p.rows}\n`);
      return;
    default:
      if (m.id) ok(m.id);
  }
}

function connect() {
  ws = new WebSocket(process.env.HUB_URL, { headers: { Authorization: `Bearer ${process.env.AGENT_TOKEN}` } });
  ws.on('open', onOpen);
  ws.on('message', onMessage);
  ws.on('error', () => undefined);
  ws.on('close', () => {
    const again = Number(flag('reconnect') || 0);
    if (again > 0) return void setTimeout(connect, again);
    process.exit(0);
  });
}

connect();
process.on('SIGTERM', () => {
  ws.close();
  process.exit(0);
});
