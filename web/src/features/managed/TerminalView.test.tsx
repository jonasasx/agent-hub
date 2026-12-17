// The terminal tab of a managed machine over a mock WebSocket (change compute-providers, task 10.7; spec machine-terminal): the address, keystrokes
// and resize messages, the binary output written to xterm, the status `waking`/`ready` of the hub, the close codes and «Открыть заново».
// managed-machines-polish 5.1–5.2 (D1): the registry keeps the terminal when the view goes (one socket, one xterm), the tab leaving the layout and the
// sign-out send `{type:'close'}` and close with 1000; a drop reconnects with `attach` (1, 2, 4, 8 s), `resumed: false` and `skipped` write their lines,
// 65 s after the drop a new session opens, 4001 ends without a retry; a reload attaches with the id kept in sessionStorage.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { TERMINAL_INPUT_MAX, TerminalCloseCode } from '../../api/types';
import { useStore } from '../../store';
import { resetStore } from '../../test/factories';
import { emptyWorkspace } from '../layout/layout';
import { ANSI_PALETTE, closeReasonKey, inputFrames, TerminalView, terminalUrl, withCtrl } from './TerminalView';
import { closeAllTerminals, useTermPhase } from './termPhase';
import { releaseAllTerminals, terminalEntries } from './terminalHost';
import { managedRunner, MANAGED_ID } from './fixtures';

const xterm = vi.hoisted(() => ({
  instances: [] as Array<{
    written: Array<string | Uint8Array>;
    data?: (d: string) => void;
    resize?: (s: { cols: number; rows: number }) => void;
    render?: () => void;
    disposed: boolean;
  }>,
  /** For each fit: was the container of the terminal in the document (A1). */
  fits: [] as boolean[],
  host: null as HTMLElement | null,
}));

vi.mock('@xterm/xterm', () => ({
  Terminal: class {
    cols = 80;
    rows = 24;
    options: Record<string, unknown> = {};
    rec = {
      written: [] as Array<string | Uint8Array>,
      data: undefined as ((d: string) => void) | undefined,
      resize: undefined as ((s: { cols: number; rows: number }) => void) | undefined,
      render: undefined as (() => void) | undefined,
      disposed: false,
    };
    constructor() {
      xterm.instances.push(this.rec);
    }
    loadAddon() {}
    open(el: HTMLElement) {
      xterm.host = el;
    }
    focus() {}
    write(d: string | Uint8Array) {
      this.rec.written.push(d);
    }
    onData(fn: (d: string) => void) {
      this.rec.data = fn;
      return { dispose() {} };
    }
    onResize(fn: (s: { cols: number; rows: number }) => void) {
      this.rec.resize = fn;
      return { dispose() {} };
    }
    onRender(fn: () => void) {
      this.rec.render = fn;
      const rec = this.rec;
      return {
        dispose() {
          rec.render = undefined;
        },
      };
    }
    dispose() {
      this.rec.disposed = true;
    }
  },
}));
vi.mock('@xterm/addon-fit', () => ({
  FitAddon: class {
    fit() {
      xterm.fits.push(!!xterm.host?.isConnected);
    }
  },
}));
vi.mock('@xterm/xterm/css/xterm.css', () => ({}));

class FakeSocket {
  static CONNECTING = 0;
  static OPEN = 1;
  static CLOSED = 3;
  static all: FakeSocket[] = [];
  readyState = 0;
  binaryType = 'blob';
  sent: string[] = [];
  closedWith: number | null = null;
  onmessage: ((e: { data: string | ArrayBuffer }) => void) | null = null;
  onclose: ((e: { code: number }) => void) | null = null;
  onopen: (() => void) | null = null;
  bufferedAmount = 0;
  constructor(readonly url: string) {
    FakeSocket.all.push(this);
  }
  send(d: string) {
    this.sent.push(d);
  }
  close(code?: number) {
    this.closedWith = code ?? 1005;
    this.readyState = 3;
  }
  open() {
    this.readyState = 1;
    this.onopen?.();
  }
  status(status: 'waking' | 'ready') {
    this.onmessage?.({ data: JSON.stringify({ type: 'status', status }) });
  }
  ready(termId: string, extra: { resumed?: boolean; skipped?: number } = {}) {
    this.readyState = 1;
    this.onmessage?.({ data: JSON.stringify({ type: 'status', status: 'ready', termId, resumed: false, ...extra }) });
  }
  output(text: string) {
    const bytes = new TextEncoder().encode(text);
    this.onmessage?.({ data: bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength) });
  }
  end(code: number) {
    this.readyState = 3;
    this.onclose?.({ code });
  }
  messages() {
    return this.sent.map(s => JSON.parse(s) as { type: string });
  }
}

/** The text written to the first xterm (strings and bytes). */
function written(i = 0): string {
  return xterm.instances[i]!.written.map(w => (typeof w === 'string' ? w : new TextDecoder().decode(w))).join('');
}

describe('TerminalView', () => {
  beforeEach(() => {
    void releaseAllTerminals();
    sessionStorage.clear();
    resetStore();
    FakeSocket.all = [];
    xterm.instances.length = 0;
    xterm.fits.length = 0;
    xterm.host = null;
    vi.stubGlobal('WebSocket', FakeSocket);
  });
  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  it('the address carries the size, the folder of the session and the terminal to attach to', () => {
    expect(terminalUrl('m 1', '/home/agent/app', 120, 30, { protocol: 'https:', host: 'hub.example.com' })).toBe('wss://hub.example.com/ws/terminal/m%201?cols=120&rows=30&cwd=%2Fhome%2Fagent%2Fapp');
    expect(terminalUrl('m1', null, 80, 24, { protocol: 'http:', host: 'localhost:5173' })).toBe('ws://localhost:5173/ws/terminal/m1?cols=80&rows=24');
    expect(terminalUrl('m1', null, 80, 24, { protocol: 'http:', host: 'localhost:5173' }, 't-1')).toBe('ws://localhost:5173/ws/terminal/m1?cols=80&rows=24&attach=t-1');
  });

  it('a long paste goes in pieces the hub accepts', () => {
    const frames = inputFrames('x'.repeat(TERMINAL_INPUT_MAX + 5));
    expect(frames.map(f => (f.type === 'input' ? f.data.length : 0))).toEqual([TERMINAL_INPUT_MAX, 5]);
  });

  it('opens the shell in the folder, sends keystrokes and the size, writes the output', () => {
    useStore.setState({ runners: [managedRunner({ phase: 'running', terminal: true })] });
    render(<TerminalView tabId={`term:${MANAGED_ID}:/home/agent/app`} />);
    const ws = FakeSocket.all[0]!;
    expect(ws.url).toMatch(new RegExp(`/ws/terminal/${MANAGED_ID}\\?cols=80&rows=24&cwd=%2Fhome%2Fagent%2Fapp$`));
    expect(screen.getByRole('status')).toHaveTextContent('Подключение…');
    expect(screen.getByLabelText('Терминал машины Корпоративные машины')).toHaveTextContent('/home/agent/app');
    expect(ws.binaryType).toBe('arraybuffer');
    act(() => {
      ws.open();
      ws.status('ready');
    });
    expect(screen.queryByRole('status')).not.toBeInTheDocument();
    act(() => xterm.instances[0]!.data!('git status\r'));
    act(() => xterm.instances[0]!.resize!({ cols: 100, rows: 30 }));
    expect(ws.sent.map(s => JSON.parse(s))).toEqual([
      // A2: the size of the tab with every `ready`
      { type: 'resize', cols: 80, rows: 24 },
      { type: 'input', data: 'git status\r' },
      { type: 'resize', cols: 100, rows: 30 },
    ]);
    act(() => ws.output('On branch main — чисто\r\n'));
    expect(new TextDecoder().decode(xterm.instances[0]!.written[0] as Uint8Array)).toBe('On branch main — чисто\r\n');
  });

  it('a sleeping machine: «Машина просыпается» until the shell is open; the home folder without a folder in the id', () => {
    useStore.setState({ runners: [managedRunner({ phase: 'asleep' })] });
    render(<TerminalView tabId={`term:${MANAGED_ID}`} />);
    expect(FakeSocket.all[0]!.url).not.toContain('cwd=');
    expect(screen.getByRole('status')).toHaveTextContent('Машина «Корпоративные машины» просыпается…');
    expect(screen.getByLabelText('Терминал машины Корпоративные машины')).toHaveTextContent('домашняя папка');
  });

  it('the hub says `waking` for a machine the web still shows as up: «Машина просыпается» until `ready`', () => {
    useStore.setState({ runners: [managedRunner({ phase: 'running', terminal: true })] });
    render(<TerminalView tabId={`term:${MANAGED_ID}`} />);
    const ws = FakeSocket.all[0]!;
    act(() => {
      ws.open();
      ws.status('waking');
    });
    expect(screen.getByRole('status')).toHaveTextContent('Машина «Корпоративные машины» просыпается…');
    act(() => ws.status('ready'));
    expect(screen.queryByRole('status')).not.toBeInTheDocument();
  });

  it.each([
    [TerminalCloseCode.SessionEnded, 'Сеанс завершён'],
    [TerminalCloseCode.MachineAsleep, 'Машина уснула'],
    [TerminalCloseCode.MachineGone, 'Машина остановилась'],
    [TerminalCloseCode.HubRestart, 'Хаб перезапускался, сеанс не восстановлен'],
    [1006, 'Терминал недоступен'],
    [1008, 'Терминал недоступен'],
  ])('close code %i before the shell is open: «%s» and «Открыть заново» opens a new socket', async (code, text) => {
    useStore.setState({ runners: [managedRunner({ phase: 'running' })] });
    render(<TerminalView tabId={`term:${MANAGED_ID}`} />);
    act(() => FakeSocket.all[0]!.end(code));
    expect(screen.getByRole('status')).toHaveTextContent(text);
    await userEvent.click(screen.getByRole('button', { name: 'Открыть заново' }));
    expect(FakeSocket.all).toHaveLength(2);
    expect(FakeSocket.all[1]!.url).not.toContain('attach=');
    expect(xterm.instances[0]!.disposed).toBe(true);
    expect(screen.getByRole('status')).toHaveTextContent('Подключение…');
  });

  it('the exit of the shell (1000) reads as the end of the session', () => {
    expect(closeReasonKey(1000)).toBe('managed.terminal.closed.ended');
  });

  it('the state of the terminal is on its tab: connecting, open, closed (UI review 1); it outlives the view', () => {
    useStore.setState({ runners: [managedRunner({ phase: 'running', terminal: true })] });
    const tab = `term:${MANAGED_ID}`;
    const view = render(<TerminalView tabId={tab} />);
    expect(useTermPhase.getState().phases[tab]).toBe('connecting');
    act(() => {
      FakeSocket.all[0]!.open();
      FakeSocket.all[0]!.status('ready');
    });
    expect(useTermPhase.getState().phases[tab]).toBe('open');
    act(() => FakeSocket.all[0]!.end(TerminalCloseCode.SessionEnded));
    expect(useTermPhase.getState().phases[tab]).toBe('closed');
    // the tab says the same words as the strip (re-review N9)
    expect(useTermPhase.getState().reasons[tab]).toBe('managed.terminal.closed.ended');
    // «Открыть заново» comes first in the bar and is the main action
    expect(screen.getByRole('button', { name: 'Открыть заново' })).toHaveClass('primary');
    view.unmount();
    expect(useTermPhase.getState().phases[tab]).toBe('closed');
    act(() => void releaseAllTerminals());
    expect(useTermPhase.getState().phases[tab]).toBeUndefined();
  });

  it('5.1: the view goes and comes back — the same socket, the same xterm, the output of the hidden time; no close is sent', () => {
    useStore.setState({ runners: [managedRunner({ phase: 'running', terminal: true })] });
    const tab = `term:${MANAGED_ID}`;
    const first = render(<TerminalView tabId={tab} />);
    const ws = FakeSocket.all[0]!;
    act(() => ws.ready('t-1'));
    first.unmount();
    act(() => ws.output('while hidden\r\n'));
    expect(ws.closedWith).toBeNull();
    expect(ws.messages().some(m => m.type === 'close')).toBe(false);
    expect(useTermPhase.getState().phases[tab]).toBe('open');
    render(<TerminalView tabId={tab} />);
    expect(FakeSocket.all).toHaveLength(1);
    expect(xterm.instances).toHaveLength(1);
    expect(written()).toContain('while hidden');
    expect(screen.getByTestId('terminal').querySelector('.term-host')).not.toBeNull();
    // the hub learns the size of the tab with `ready` and when it is shown again
    expect(ws.messages().filter(m => m.type === 'resize')).toHaveLength(2);
  });

  it('A1: the size is fitted again once the terminal is in the document — in the next frame and after its first render', async () => {
    useStore.setState({ runners: [managedRunner({ phase: 'running', terminal: true })] });
    render(<TerminalView tabId={`term:${MANAGED_ID}`} />);
    const before = xterm.fits.length;
    await act(async () => {
      await new Promise(r => setTimeout(r, 50));
    });
    expect(xterm.fits.length).toBeGreaterThan(before);
    expect(xterm.fits.at(-1)).toBe(true);
    const afterFrame = xterm.fits.length;
    act(() => xterm.instances[0]!.render!());
    expect(xterm.fits.length).toBe(afterFrame + 1);
    expect(xterm.fits.at(-1)).toBe(true);
    // once: the next render does not fit again
    expect(xterm.instances[0]!.render).toBeUndefined();
  });

  it('A2: an attach after a drop sends the size of the tab with `ready`', () => {
    vi.useFakeTimers();
    useStore.setState({ runners: [managedRunner({ phase: 'running', terminal: true })] });
    render(<TerminalView tabId={`term:${MANAGED_ID}`} />);
    act(() => FakeSocket.all[0]!.ready('t-1'));
    act(() => FakeSocket.all[0]!.end(1006));
    act(() => vi.advanceTimersByTime(1000));
    const again = FakeSocket.all[1]!;
    act(() => again.ready('t-1', { resumed: true }));
    expect(again.messages()).toEqual([{ type: 'resize', cols: 80, rows: 24 }]);
  });

  it('A3: the tab closed between two attempts of a reconnect ends its shell with a short socket `attach&close=1`', () => {
    vi.useFakeTimers();
    const tab = `term:${MANAGED_ID}`;
    useStore.setState({ runners: [managedRunner({ phase: 'running', terminal: true })], ws: emptyWorkspace([tab]) });
    render(<TerminalView tabId={tab} />);
    act(() => FakeSocket.all[0]!.ready('t-1'));
    act(() => FakeSocket.all[0]!.end(1006));
    act(() => useStore.setState({ ws: emptyWorkspace(['session-2']) }));
    expect(FakeSocket.all).toHaveLength(2);
    expect(FakeSocket.all[1]!.url).toContain('attach=t-1&close=1');
    // the pending attempt does not run any more
    act(() => vi.advanceTimersByTime(10_000));
    expect(FakeSocket.all).toHaveLength(2);
  });

  it('A3: the tab closed while its attach socket is opening sends `{type:close}` once it opens', () => {
    vi.useFakeTimers();
    const tab = `term:${MANAGED_ID}`;
    useStore.setState({ runners: [managedRunner({ phase: 'running', terminal: true })], ws: emptyWorkspace([tab]) });
    render(<TerminalView tabId={tab} />);
    act(() => FakeSocket.all[0]!.ready('t-1'));
    act(() => FakeSocket.all[0]!.end(1006));
    act(() => vi.advanceTimersByTime(1000));
    const opening = FakeSocket.all[1]!;
    expect(opening.readyState).toBe(0);
    act(() => useStore.setState({ ws: emptyWorkspace(['session-2']) }));
    expect(opening.sent).toEqual([]);
    act(() => opening.open());
    expect(opening.messages()).toEqual([{ type: 'close' }]);
    expect(opening.closedWith).toBe(1000);
    expect(FakeSocket.all).toHaveLength(2);
  });

  it('a closed terminal leaving the layout opens no socket', () => {
    const tab = `term:${MANAGED_ID}`;
    useStore.setState({ runners: [managedRunner({ phase: 'running', terminal: true })], ws: emptyWorkspace([tab]) });
    render(<TerminalView tabId={tab} />);
    act(() => FakeSocket.all[0]!.ready('t-1'));
    act(() => FakeSocket.all[0]!.end(TerminalCloseCode.SessionEnded));
    act(() => useStore.setState({ ws: emptyWorkspace(['session-2']) }));
    expect(FakeSocket.all).toHaveLength(1);
  });

  it('5.1: the tab leaving the layout sends `{type:close}` and closes with 1000; the id leaves sessionStorage', () => {
    const tab = `term:${MANAGED_ID}`;
    useStore.setState({ runners: [managedRunner({ phase: 'running', terminal: true })], ws: emptyWorkspace([tab]) });
    render(<TerminalView tabId={tab} />);
    const ws = FakeSocket.all[0]!;
    act(() => ws.ready('t-1'));
    expect(sessionStorage.getItem(`agenthub.term.${tab}`)).toBe('t-1');
    // another tab of the layout changes: the terminal stays
    act(() => useStore.setState({ ws: emptyWorkspace([tab, 'session-2']) }));
    expect(ws.closedWith).toBeNull();
    act(() => useStore.setState({ ws: emptyWorkspace(['session-2']) }));
    expect(ws.messages().at(-1)).toEqual({ type: 'close' });
    expect(ws.closedWith).toBe(1000);
    expect(xterm.instances[0]!.disposed).toBe(true);
    expect(terminalEntries().size).toBe(0);
    expect(sessionStorage.getItem(`agenthub.term.${tab}`)).toBeNull();
  });

  it('5.1: the sign-out closes every terminal of the window', async () => {
    useStore.setState({ runners: [managedRunner({ phase: 'running', terminal: true })] });
    render(<TerminalView tabId={`term:${MANAGED_ID}`} />);
    const ws = FakeSocket.all[0]!;
    act(() => ws.ready('t-1'));
    let done = false;
    act(() => {
      void closeAllTerminals().then(() => {
        done = true;
      });
    });
    expect(ws.messages().at(-1)).toEqual({ type: 'close' });
    expect(ws.closedWith).toBe(1000);
    // the sign-out waits for the close to leave the window
    await act(async () => {
      await new Promise(r => setTimeout(r, 0));
    });
    expect(done).toBe(true);
  });

  it('5.1: a reload attaches to the terminal kept in sessionStorage; `resumed: false` writes «Прежний сеанс завершён, открыт новый»', () => {
    const tab = `term:${MANAGED_ID}`;
    sessionStorage.setItem(`agenthub.term.${tab}`, 't-old');
    useStore.setState({ runners: [managedRunner({ phase: 'running', terminal: true })] });
    render(<TerminalView tabId={tab} />);
    expect(FakeSocket.all[0]!.url).toContain('attach=t-old');
    act(() => FakeSocket.all[0]!.ready('t-new', { resumed: false }));
    expect(written()).toContain('Прежний сеанс завершён, открыт новый');
    expect(sessionStorage.getItem(`agenthub.term.${tab}`)).toBe('t-new');
  });

  it('5.2: a drop → «Переподключение…» and `attach` after 1, 2, 4 s; `resumed: true` with `skipped` → «Часть вывода пропущена», no new-session line', () => {
    vi.useFakeTimers();
    useStore.setState({ runners: [managedRunner({ phase: 'running', terminal: true })] });
    const tab = `term:${MANAGED_ID}`;
    render(<TerminalView tabId={tab} />);
    act(() => FakeSocket.all[0]!.ready('t-1'));
    act(() => FakeSocket.all[0]!.end(1006));
    expect(screen.getByRole('status')).toHaveTextContent('Переподключение…');
    expect(useTermPhase.getState().phases[tab]).toBe('reconnecting');
    act(() => vi.advanceTimersByTime(999));
    expect(FakeSocket.all).toHaveLength(1);
    act(() => vi.advanceTimersByTime(1));
    expect(FakeSocket.all[1]!.url).toContain('attach=t-1');
    act(() => FakeSocket.all[1]!.end(1006));
    act(() => vi.advanceTimersByTime(2000));
    expect(FakeSocket.all).toHaveLength(3);
    act(() => FakeSocket.all[2]!.end(TerminalCloseCode.HubRestart));
    act(() => vi.advanceTimersByTime(3999));
    expect(FakeSocket.all).toHaveLength(3);
    act(() => vi.advanceTimersByTime(1));
    expect(FakeSocket.all[3]!.url).toContain('attach=t-1');
    act(() => FakeSocket.all[3]!.ready('t-1', { resumed: true, skipped: 4096 }));
    expect(screen.queryByRole('status')).not.toBeInTheDocument();
    expect(written()).toContain('Часть вывода пропущена');
    expect(written()).not.toContain('Прежний сеанс');
    expect(xterm.instances).toHaveLength(1);
  });

  it('5.2: 65 s after the drop a new session opens without `attach` and says so; a failed one ends in «Хаб перезапускался…»', () => {
    vi.useFakeTimers();
    useStore.setState({ runners: [managedRunner({ phase: 'running', terminal: true })] });
    render(<TerminalView tabId={`term:${MANAGED_ID}`} />);
    act(() => FakeSocket.all[0]!.ready('t-1'));
    act(() => FakeSocket.all[0]!.end(1006));
    for (let i = 0; i < 20; i++) {
      act(() => vi.advanceTimersByTime(8000));
      const last = FakeSocket.all.at(-1)!;
      if (!last.url.includes('attach=')) break;
      act(() => last.end(1006));
    }
    const fresh = FakeSocket.all.at(-1)!;
    expect(fresh.url).not.toContain('attach=');
    // 1 + 2 + 4 + 8 × n s: the attempts stopped attaching once 65 s had passed
    expect(FakeSocket.all.length).toBeGreaterThanOrEqual(9);
    act(() => fresh.ready('t-2', { resumed: false }));
    expect(written()).toContain('Прежний сеанс завершён, открыт новый');
    act(() => fresh.end(TerminalCloseCode.HubRestart));
    act(() => vi.advanceTimersByTime(8000));
    // the new session dropped too: a new reconnect cycle to it
    expect(FakeSocket.all.at(-1)!.url).toContain('attach=t-2');
  });

  it('5.2: a fresh session that fails before it opens ends the tab with the reason of its code', () => {
    vi.useFakeTimers();
    useStore.setState({ runners: [managedRunner({ phase: 'running', terminal: true })] });
    render(<TerminalView tabId={`term:${MANAGED_ID}`} />);
    act(() => FakeSocket.all[0]!.ready('t-1'));
    act(() => FakeSocket.all[0]!.end(TerminalCloseCode.HubRestart));
    for (let i = 0; i < 20; i++) {
      act(() => vi.advanceTimersByTime(8000));
      const last = FakeSocket.all.at(-1)!;
      if (!last.url.includes('attach=')) break;
      act(() => last.end(TerminalCloseCode.HubRestart));
    }
    act(() => FakeSocket.all.at(-1)!.end(TerminalCloseCode.HubRestart));
    expect(screen.getByRole('status')).toHaveTextContent('Хаб перезапускался, сеанс не восстановлен');
    const count = FakeSocket.all.length;
    act(() => vi.advanceTimersByTime(60_000));
    expect(FakeSocket.all).toHaveLength(count);
  });

  it('5.2: 4001 after the shell was open ends the tab without a retry', () => {
    vi.useFakeTimers();
    useStore.setState({ runners: [managedRunner({ phase: 'running', terminal: true })] });
    render(<TerminalView tabId={`term:${MANAGED_ID}`} />);
    act(() => FakeSocket.all[0]!.ready('t-1'));
    act(() => FakeSocket.all[0]!.end(TerminalCloseCode.MachineAsleep));
    expect(screen.getByRole('status')).toHaveTextContent('Машина уснула');
    act(() => vi.advanceTimersByTime(30_000));
    expect(FakeSocket.all).toHaveLength(1);
  });

  it('the phone has the key bar: Esc, Tab, arrows; Ctrl applies to the next key (Ctrl+C)', async () => {
    useStore.setState({ runners: [managedRunner({ phase: 'running', terminal: true })], device: 'phone' });
    render(<TerminalView tabId={`term:${MANAGED_ID}`} />);
    const ws = FakeSocket.all[0]!;
    act(() => {
      ws.open();
      ws.status('ready');
    });
    const bar = screen.getByRole('toolbar', { name: 'Клавиши терминала' });
    await userEvent.click(within(bar).getByRole('button', { name: 'Esc' }));
    await userEvent.click(within(bar).getByRole('button', { name: 'Tab' }));
    await userEvent.click(within(bar).getByRole('button', { name: 'Вверх' }));
    await userEvent.click(within(bar).getByRole('button', { name: 'Ctrl' }));
    expect(within(bar).getByRole('button', { name: 'Ctrl' })).toHaveAttribute('aria-pressed', 'true');
    act(() => xterm.instances[0]!.data!('c'));
    act(() => xterm.instances[0]!.data!('c'));
    expect(ws.sent.map(x => (JSON.parse(x) as { data?: string }).data).filter(d => d !== undefined)).toEqual(['\x1b', '\t', '\x1b[A', '\x03', 'c']);
    expect(within(bar).getByRole('button', { name: 'Ctrl' })).toHaveAttribute('aria-pressed', 'false');
  });

  it('the desktop has no key bar', () => {
    useStore.setState({ runners: [managedRunner({ phase: 'running', terminal: true })], device: 'desktop' });
    render(<TerminalView tabId={`term:${MANAGED_ID}`} />);
    expect(screen.queryByRole('toolbar', { name: 'Клавиши терминала' })).not.toBeInTheDocument();
  });

  it('Ctrl turns a letter into its control character and leaves anything else', () => {
    expect(withCtrl('c')).toBe('\x03');
    expect(withCtrl('D')).toBe('\x04');
    expect(withCtrl('[')).toBe('\x1b');
    expect(withCtrl('1')).toBe('1');
    expect(withCtrl('ab')).toBe('ab');
  });

  it('every ANSI colour of each theme reaches 4.5:1 on the background of the theme', () => {
    const lum = (hex: string) => {
      const [r, g, b] = [1, 3, 5].map(i => parseInt(hex.slice(i, i + 2), 16) / 255).map(v => (v <= 0.03928 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4));
      return 0.2126 * r! + 0.7152 * g! + 0.0722 * b!;
    };
    const ratio = (a: string, b: string) => {
      const [x, y] = [lum(a), lum(b)].sort((p, q) => q - p);
      return (x! + 0.05) / (y! + 0.05);
    };
    const bg = { dark: '#12151a', light: '#f3f4f6' } as const;
    const low: string[] = [];
    for (const theme of ['dark', 'light'] as const)
      for (const [name, color] of Object.entries(ANSI_PALETTE[theme])) if (ratio(String(color), bg[theme]) < 4.5) low.push(`${theme} ${name} ${ratio(String(color), bg[theme]).toFixed(2)}`);
    expect(low).toEqual([]);
  });
});
