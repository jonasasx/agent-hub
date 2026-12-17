// compute-providers 7.1 (D7): the terminal of a managed machine — node-pty loaded lazily, terminal.open/input/resize/close, terminal.output in base64
// pieces of at most 32 KiB at most 1 MiB/s with reading paused while the queue is full, terminal.exit; neither input nor output in the log.
// managed-machines-polish 3.1 (D3): a lost hub connection keeps the shells for 60 s with their output waiting, `list()` for hello.terminals, the welcome
// of a hub of 1.28+ takes them over, of an older hub ends them.
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { TERMINAL_CHUNK_MAX, terminalExitPayload, terminalOutputPayload } from '@agent-hub/shared';
import { createLogger } from '../log.js';
import { loadNodePty, shellEnv, TerminalManager, TERMINAL_DETACH_GRACE_MS, TERMINAL_QUEUE_MAX, type PtyModule, type PtyProcess } from './pty.js';

type Sent = { type: string; payload: Record<string, unknown> };
/** CSI sequences of a terminal (ESC [ … letter). */
const ESCAPES = new RegExp(`${String.fromCharCode(27)}\\[[0-9;?]*[A-Za-z]`, 'g');

/** A pty the test drives: what the shell prints, how it ends; it records what it was told. */
class FakePty implements PtyProcess {
  readonly pid = 4242;
  readonly written: string[] = [];
  readonly sizes: Array<[number, number]> = [];
  paused = false;
  killed = false;
  private data: Array<(d: string) => void> = [];
  private exit: Array<(e: { exitCode: number; signal?: number }) => void> = [];
  constructor(readonly spawnArgs: { file: string; cwd: string; env: Record<string, string>; cols: number; rows: number }) {}
  onData(l: (d: string) => void) {
    this.data.push(l);
    return { dispose: () => undefined };
  }
  onExit(l: (e: { exitCode: number; signal?: number }) => void) {
    this.exit.push(l);
    return { dispose: () => undefined };
  }
  write(d: string) {
    this.written.push(d);
  }
  resize(cols: number, rows: number) {
    this.sizes.push([cols, rows]);
  }
  kill() {
    this.killed = true;
    this.end(0, 1);
  }
  pause() {
    this.paused = true;
  }
  resume() {
    this.paused = false;
  }
  print(d: string) {
    for (const l of this.data) l(d);
  }
  end(exitCode: number, signal?: number) {
    for (const l of this.exit) l({ exitCode, ...(signal ? { signal } : {}) });
  }
}

function world(o: { bytesPerSec?: number; max?: number } = {}) {
  const sent: Sent[] = [];
  const logs: string[] = [];
  const ptys: FakePty[] = [];
  const module: PtyModule = {
    spawn: (file, _args, opts) => {
      const p = new FakePty({ file, cwd: opts.cwd, env: opts.env, cols: opts.cols, rows: opts.rows });
      ptys.push(p);
      return p;
    },
  };
  const home = mkdtempSync(join(tmpdir(), 'agent-term-home-'));
  const m = new TerminalManager({
    send: (type, payload) => {
      sent.push({ type, payload: payload as Record<string, unknown> });
      return true;
    },
    log: createLogger({ level: 'debug', write: l => void logs.push(l) }),
    load: async () => module,
    home,
    shell: '/bin/test-shell',
    env: { PATH: '/usr/bin', AGENT_TOKEN: 'must-not-leak', AGENT_HUB_RUN_DIR: '/run/agent' },
    ...(o.bytesPerSec ? { bytesPerSec: o.bytesPerSec } : {}),
    ...(o.max ? { maxTerminals: o.max } : {}),
  });
  const output = (termId: string) =>
    Buffer.concat(sent.filter(s => s.type === 'terminal.output' && s.payload.termId === termId).map(s => Buffer.from(String(s.payload.data), 'base64'))).toString('utf8');
  return { m, sent, logs, ptys, home, output, dispose: () => rmSync(home, { recursive: true, force: true }) };
}

async function until(cond: () => boolean, ms = 10_000): Promise<void> {
  const end = Date.now() + ms;
  while (!cond()) {
    if (Date.now() > end) throw new Error('timed out');
    await new Promise(r => setTimeout(r, 10));
  }
}

describe('TerminalManager (fake pty)', () => {
  let w: ReturnType<typeof world>;
  afterEach(() => w?.dispose());

  it('without node-pty the terminal is unavailable and open is refused', async () => {
    w = world();
    const m = new TerminalManager({ send: () => true, log: createLogger({ level: 'error', write: () => undefined }), load: async () => null });
    expect(await m.init()).toBe(false);
    expect(m.available).toBe(false);
    await expect(m.open({ termId: 't', cols: 80, rows: 24 })).rejects.toMatchObject({ code: 'terminal_unavailable' });
  });

  it('opens the shell in the home folder with the environment of the agent without its token; input, resize, output, exit', async () => {
    w = world();
    expect(await w.m.init()).toBe(true);
    const r = await w.m.open({ termId: 't1', cols: 100, rows: 30 });
    expect(r).toEqual({ termId: 't1', pid: 4242 });
    const pty = w.ptys[0]!;
    expect(pty.spawnArgs).toMatchObject({ file: '/bin/test-shell', cwd: w.home, cols: 100, rows: 30 });
    expect(pty.spawnArgs.env.AGENT_TOKEN).toBeUndefined();
    expect(pty.spawnArgs.env).toMatchObject({ AGENT_HUB_RUN_DIR: '/run/agent', TERM: 'xterm-256color' });
    w.m.input({ termId: 't1', data: 'git status\r' });
    w.m.resize({ termId: 't1', cols: 120, rows: 40 });
    expect(pty.written).toEqual(['git status\r']);
    expect(pty.sizes).toEqual([[120, 40]]);
    pty.print('On branch main\r\n');
    expect(w.output('t1')).toBe('On branch main\r\n');
    for (const s of w.sent.filter(x => x.type === 'terminal.output')) expect(terminalOutputPayload.safeParse(s.payload).success).toBe(true);
    expect(w.m.wakeReasons()).toEqual([{ kind: 'terminal', detail: '1 open' }]);
    pty.end(3);
    await until(() => w.sent.some(s => s.type === 'terminal.exit'));
    const exit = w.sent.find(s => s.type === 'terminal.exit')!.payload;
    expect(exit).toEqual({ termId: 't1', code: 3 });
    expect(terminalExitPayload.safeParse(exit).success).toBe(true);
    expect(w.m.count).toBe(0);
    expect(w.m.wakeReasons()).toEqual([]);
    // input to a closed terminal goes nowhere
    w.m.input({ termId: 't1', data: 'x' });
    expect(pty.written).toEqual(['git status\r']);
  });

  it('close ends the shell; an end by a signal has no exit code', async () => {
    w = world();
    await w.m.init();
    await w.m.open({ termId: 't1', cols: 80, rows: 24 });
    w.m.close('t1');
    expect(w.ptys[0]!.killed).toBe(true);
    await until(() => w.sent.some(s => s.type === 'terminal.exit'));
    expect(w.sent.find(s => s.type === 'terminal.exit')!.payload).toEqual({ termId: 't1', code: null });
  });

  it('opens in the folder of a session (~ is the home), refuses a missing folder, a repeated id and too many terminals', async () => {
    w = world({ max: 2 });
    await w.m.init();
    await w.m.open({ termId: 'a', cols: 80, rows: 24, cwd: '~' });
    expect(w.ptys[0]!.spawnArgs.cwd).toBe(w.home);
    await expect(w.m.open({ termId: 'a', cols: 80, rows: 24 })).rejects.toMatchObject({ code: 'already_open' });
    await expect(w.m.open({ termId: 'b', cols: 80, rows: 24, cwd: join(w.home, 'no-such') })).rejects.toMatchObject({ code: 'cwd_not_found' });
    await w.m.open({ termId: 'b', cols: 80, rows: 24 });
    await expect(w.m.open({ termId: 'c', cols: 80, rows: 24 })).rejects.toMatchObject({ code: 'too_many_terminals' });
    w.m.closeAll();
    await until(() => w.m.count === 0);
  });

  it('sends output in pieces of at most 32 KiB, not faster than the rate, pausing the pty while the queue is full', async () => {
    // 256 KiB/s: 2 MiB of output takes about 8 s; the test only watches the first second
    w = world({ bytesPerSec: 256 * 1024 });
    await w.m.init();
    await w.m.open({ termId: 't1', cols: 80, rows: 24 });
    const pty = w.ptys[0]!;
    const started = Date.now();
    pty.print('x'.repeat(2 * 1024 * 1024));
    expect(pty.paused).toBe(true);
    await new Promise(r => setTimeout(r, 1000));
    const pieces = w.sent.filter(s => s.type === 'terminal.output').map(s => Buffer.from(String(s.payload.data), 'base64').length);
    expect(Math.max(...pieces)).toBeLessThanOrEqual(TERMINAL_CHUNK_MAX);
    const sentBytes = pieces.reduce((a, b) => a + b, 0);
    const elapsed = (Date.now() - started) / 1000;
    // the bucket starts full (one second of budget) and refills at the rate
    expect(sentBytes).toBeLessThanOrEqual(256 * 1024 * (1 + elapsed) + TERMINAL_CHUNK_MAX);
    expect(sentBytes).toBeGreaterThan(256 * 1024);
    // the queue drains below a quarter of its limit: reading resumes
    await until(() => !pty.paused, 15_000);
    expect(TERMINAL_QUEUE_MAX).toBe(1024 * 1024);
    w.m.closeAll();
  }, 30_000);

  it('never writes the input or the output to the log', async () => {
    w = world();
    await w.m.init();
    await w.m.open({ termId: 't1', cols: 80, rows: 24 });
    w.m.input({ termId: 't1', data: 'echo secret-input-123\r' });
    w.ptys[0]!.print('secret-output-456\r\n');
    w.ptys[0]!.end(0);
    await until(() => w.sent.some(s => s.type === 'terminal.exit'));
    expect(w.logs.join('\n')).not.toMatch(/secret-input-123|secret-output-456/);
    expect(w.logs.some(l => l.includes('terminal opened'))).toBe(true);
  });

  describe('a lost hub connection (D3)', () => {
    afterEach(() => vi.useRealTimers());

    async function opened() {
      w = world();
      await w.m.init();
      await w.m.open({ termId: 't1', cols: 80, rows: 24 });
      w.ptys[0]!.print('before\r\n');
      vi.useFakeTimers();
      return w.ptys[0]!;
    }

    it('a drop of 30 s and back: the shell lives, the output of the drop arrives after the welcome, in order', async () => {
      const pty = await opened();
      w.m.detach();
      pty.print('one\r\n');
      vi.advanceTimersByTime(15_000);
      pty.print('two\r\n');
      vi.advanceTimersByTime(15_000);
      expect(w.output('t1')).toBe('before\r\n');
      expect(w.m.list()).toEqual([{ termId: 't1' }]);
      expect(w.m.wakeReasons()).toEqual([{ kind: 'terminal', detail: '1 open' }]);
      w.m.attach(true);
      expect(w.output('t1')).toBe('before\r\none\r\ntwo\r\n');
      // the deadline is the hub's now: the agent never ends the shell by itself
      vi.advanceTimersByTime(TERMINAL_DETACH_GRACE_MS * 2);
      expect(pty.killed).toBe(false);
      expect(w.m.count).toBe(1);
      w.m.input({ termId: 't1', data: 'ls\r' });
      expect(pty.written).toEqual(['ls\r']);
    });

    it('a drop of 61 s: the shell ends, the hub hears nothing of it, the next welcome finds nothing', async () => {
      const pty = await opened();
      w.m.detach();
      vi.advanceTimersByTime(TERMINAL_DETACH_GRACE_MS - 1000);
      expect(pty.killed).toBe(false);
      vi.advanceTimersByTime(2000);
      expect(pty.killed).toBe(true);
      expect(w.m.count).toBe(0);
      expect(w.m.list()).toEqual([]);
      expect(w.m.wakeReasons()).toEqual([]);
      w.m.attach(true);
      expect(w.sent.some(s => s.type === 'terminal.exit')).toBe(false);
    });

    it('the welcome of a hub of 1.27 ends the kept shells', async () => {
      const pty = await opened();
      w.m.detach();
      pty.print('lost\r\n');
      vi.advanceTimersByTime(5000);
      w.m.attach(false);
      expect(pty.killed).toBe(true);
      expect(w.m.count).toBe(0);
      expect(w.output('t1')).toBe('before\r\n');
    });

    it('the queue fills during the drop: the pty pauses, nothing is lost, reading resumes once the hub is back', async () => {
      const pty = await opened();
      w.m.detach();
      pty.print('y'.repeat(TERMINAL_QUEUE_MAX));
      expect(pty.paused).toBe(true);
      w.m.attach(true);
      for (let i = 0; i < 200 && pty.paused; i++) vi.advanceTimersByTime(20);
      expect(pty.paused).toBe(false);
      for (let i = 0; i < 200 && w.output('t1').length < TERMINAL_QUEUE_MAX + 8; i++) vi.advanceTimersByTime(20);
      expect(w.output('t1')).toBe(`before\r\n${'y'.repeat(TERMINAL_QUEUE_MAX)}`);
    });

    it('a shell that ended during the drop is not listed; its output and exit go out with the welcome', async () => {
      const pty = await opened();
      w.m.detach();
      pty.print('bye\r\n');
      pty.end(0);
      expect(w.m.list()).toEqual([]);
      w.m.attach(true);
      expect(w.output('t1')).toBe('before\r\nbye\r\n');
      expect(w.sent.find(s => s.type === 'terminal.exit')!.payload).toEqual({ termId: 't1', code: 0 });
      expect(w.m.count).toBe(0);
    });
  });

  it('the environment of the shell drops the token of the agent', () => {
    expect(shellEnv({ AGENT_TOKEN: 't', HOME: '/home/agent' })).toEqual({ HOME: '/home/agent', TERM: 'xterm-256color', COLORTERM: 'truecolor' });
  });
});

describe('TerminalManager with the real node-pty', () => {
  let home = '';
  afterEach(() => {
    if (home) rmSync(home, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
    home = '';
  });

  it('echo, resize and exit through a real pseudo-terminal', async ({ skip }) => {
    const pty = await loadNodePty();
    if (!pty) skip('node-pty is not installed here');
    home = mkdtempSync(join(tmpdir(), 'agent-pty-'));
    const sent: Sent[] = [];
    const m = new TerminalManager({
      send: (type, payload) => {
        sent.push({ type, payload: payload as Record<string, unknown> });
        return true;
      },
      log: createLogger({ level: 'error', write: () => undefined }),
      home,
    });
    expect(await m.init()).toBe(true);
    await m.open({ termId: 'real', cols: 80, rows: 24 });
    const out = () =>
      Buffer.concat(sent.filter(s => s.type === 'terminal.output').map(s => Buffer.from(String(s.payload.data), 'base64')))
        .toString('utf8')
        // the Windows console repaints with escape sequences between the letters of a line
        .replace(ESCAPES, '');
    const win = process.platform === 'win32';
    m.input({ termId: 'real', data: `echo hello-pty-${win ? '%USERNAME%' : '$((40+2))'}\r` });
    await until(() => (win ? /hello-pty-(?!%)/.test(out()) : out().includes('hello-pty-42')), 20_000);
    m.resize({ termId: 'real', cols: 132, rows: 43 });
    if (!win) {
      m.input({ termId: 'real', data: 'stty size\r' });
      await until(() => out().includes('43 132'), 20_000);
    }
    m.input({ termId: 'real', data: 'exit 3\r' });
    await until(() => sent.some(s => s.type === 'terminal.exit'), 20_000);
    expect(sent.find(s => s.type === 'terminal.exit')!.payload).toEqual({ termId: 'real', code: 3 });
  }, 60_000);
});
