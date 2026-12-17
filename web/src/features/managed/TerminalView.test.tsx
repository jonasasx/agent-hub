// The terminal tab of a managed machine over a mock WebSocket (change compute-providers, task 10.7; spec machine-terminal): the address, keystrokes
// and resize messages, the binary output written to xterm, the status `waking`/`ready` of the hub, the close codes and «Открыть заново».
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { TERMINAL_INPUT_MAX, TerminalCloseCode } from '../../api/types';
import { useStore } from '../../store';
import { resetStore } from '../../test/factories';
import { ANSI_PALETTE, closeReasonKey, inputFrames, TerminalView, terminalUrl, withCtrl } from './TerminalView';
import { useTermPhase } from './termPhase';
import { managedRunner, MANAGED_ID } from './fixtures';

const xterm = vi.hoisted(() => ({
  instances: [] as Array<{ written: Array<string | Uint8Array>; data?: (d: string) => void; resize?: (s: { cols: number; rows: number }) => void; disposed: boolean }>,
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
      disposed: false,
    };
    constructor() {
      xterm.instances.push(this.rec);
    }
    loadAddon() {}
    open() {}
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
    dispose() {
      this.rec.disposed = true;
    }
  },
}));
vi.mock('@xterm/addon-fit', () => ({
  FitAddon: class {
    fit() {}
  },
}));
vi.mock('@xterm/xterm/css/xterm.css', () => ({}));

class FakeSocket {
  static OPEN = 1;
  static all: FakeSocket[] = [];
  readyState = 0;
  binaryType = 'blob';
  sent: string[] = [];
  onmessage: ((e: { data: string | ArrayBuffer }) => void) | null = null;
  onclose: ((e: { code: number }) => void) | null = null;
  constructor(readonly url: string) {
    FakeSocket.all.push(this);
  }
  send(d: string) {
    this.sent.push(d);
  }
  close() {
    this.readyState = 3;
  }
  open() {
    this.readyState = 1;
  }
  status(status: 'waking' | 'ready') {
    this.onmessage?.({ data: JSON.stringify({ type: 'status', status }) });
  }
  output(text: string) {
    const bytes = new TextEncoder().encode(text);
    this.onmessage?.({ data: bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength) });
  }
  end(code: number) {
    this.readyState = 3;
    this.onclose?.({ code });
  }
}

describe('TerminalView', () => {
  beforeEach(() => {
    resetStore();
    FakeSocket.all = [];
    xterm.instances.length = 0;
    vi.stubGlobal('WebSocket', FakeSocket);
  });
  afterEach(() => vi.unstubAllGlobals());

  it('the address carries the size and the folder of the session', () => {
    expect(terminalUrl('m 1', '/home/agent/app', 120, 30, { protocol: 'https:', host: 'hub.example.com' })).toBe('wss://hub.example.com/ws/terminal/m%201?cols=120&rows=30&cwd=%2Fhome%2Fagent%2Fapp');
    expect(terminalUrl('m1', null, 80, 24, { protocol: 'http:', host: 'localhost:5173' })).toBe('ws://localhost:5173/ws/terminal/m1?cols=80&rows=24');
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
    [TerminalCloseCode.HubRestart, 'Хаб перезапускается'],
    [1006, 'Терминал недоступен'],
    [1008, 'Терминал недоступен'],
  ])('close code %i: «%s» and «Открыть заново» opens a new socket', async (code, text) => {
    useStore.setState({ runners: [managedRunner({ phase: 'running' })] });
    render(<TerminalView tabId={`term:${MANAGED_ID}`} />);
    act(() => FakeSocket.all[0]!.end(code));
    expect(screen.getByRole('status')).toHaveTextContent(text);
    await userEvent.click(screen.getByRole('button', { name: 'Открыть заново' }));
    expect(FakeSocket.all).toHaveLength(2);
    expect(xterm.instances[0]!.disposed).toBe(true);
    expect(screen.getByRole('status')).toHaveTextContent('Подключение…');
  });

  it('the exit of the shell (1000) reads as the end of the session', () => {
    expect(closeReasonKey(1000)).toBe('managed.terminal.closed.ended');
  });

  it('the state of the terminal is on its tab: connecting, open, closed (UI review 1)', () => {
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
    expect(useTermPhase.getState().phases[tab]).toBeUndefined();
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
    expect(ws.sent.map(x => (JSON.parse(x) as { data?: string }).data)).toEqual(['', '	', '[A', '', 'c']);
    expect(within(bar).getByRole('button', { name: 'Ctrl' })).toHaveAttribute('aria-pressed', 'false');
  });

  it('the desktop has no key bar', () => {
    useStore.setState({ runners: [managedRunner({ phase: 'running', terminal: true })], device: 'desktop' });
    render(<TerminalView tabId={`term:${MANAGED_ID}`} />);
    expect(screen.queryByRole('toolbar', { name: 'Клавиши терминала' })).not.toBeInTheDocument();
  });

  it('Ctrl turns a letter into its control character and leaves anything else', () => {
    expect(withCtrl('c')).toBe('');
    expect(withCtrl('D')).toBe('');
    expect(withCtrl('[')).toBe('');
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
