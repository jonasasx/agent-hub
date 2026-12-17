// Component tests of the edit mode of a file tab (change file-editing, task 4.4) against a stub of the hub that keeps files
// like a machine: GET fs/file and fs/stat read them, PUT fs/file writes them and answers 409 conflict on a stale base.
// The CodeMirror chunk is replaced by a textarea with the same contract (bind / onChange / onFlush); FileEditor itself has its own test.
// Requirements (file-editing): Режим правки текстового файла; Автосохранение; Конфликт с изменением на машине.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, fireEvent, render, screen } from '@testing-library/react';
import { useEffect, useRef } from 'react';
import { useStore } from '../../store';
import { resetStore, runner } from '../../test/factories';
import type { FileEditorProps } from './FileEditor';
import { FileViewer, resetEditingTabs } from './FileViewer';
import { resetFiles } from './filesStore';
import { SAVE_DELAY_MS, SAVE_MAX_WAIT_MS } from './useFileEditor';

vi.mock('./FileEditor', () => ({
  default: function StubEditor({ initialText, bind, onChange, onFlush, label }: FileEditorProps) {
    const ref = useRef<HTMLTextAreaElement>(null);
    useEffect(() => {
      const el = ref.current!;
      el.value = initialText;
      bind({ getText: () => el.value, setText: text => void (el.value = text) });
      return () => bind(null);
      // eslint-disable-next-line react-hooks/exhaustive-deps
    }, []);
    return <textarea ref={ref} aria-label={label} data-testid="stub-editor" onChange={onChange} onBlur={onFlush} />;
  },
}));

interface Machine {
  files: Map<string, { text: string; mtimeMs: number }>;
  puts: Array<{ path: string; text: string; baseMtimeMs?: number; keepalive?: boolean }>;
  /** answer of the next PUT instead of the write (once) */
  failNext: { status: number; json: unknown } | null;
  /** a PUT waits for this before it answers */
  hold: Promise<void> | null;
}

let m: Machine;
let clock = 1000;

function stubMachine(files: Record<string, string>) {
  m = { files: new Map(Object.entries(files).map(([p, text]) => [p, { text, mtimeMs: (clock += 1000) }])), puts: [], failNext: null, hold: null };
  vi.stubGlobal(
    'fetch',
    vi.fn(async (url: string, init?: RequestInit) => {
      const u = new URL(url, 'http://x');
      const path = u.searchParams.get('path') ?? '';
      const f = m.files.get(path);
      if (init?.method === 'PUT') {
        const body = JSON.parse(String(init.body)) as { text: string; baseMtimeMs?: number };
        m.puts.push({ path, ...body, keepalive: init.keepalive });
        if (m.hold) await m.hold;
        if (m.failNext) {
          const r = m.failNext;
          m.failNext = null;
          return Response.json(r.json, { status: r.status });
        }
        if (!f) return Response.json({ error: 'not_found' }, { status: 404 });
        if (body.baseMtimeMs !== undefined && body.baseMtimeMs !== f.mtimeMs) return Response.json({ error: 'conflict' }, { status: 409 });
        const next = { text: body.text, mtimeMs: (clock += 1000) };
        m.files.set(path, next);
        return Response.json({ size: body.text.length, mtimeMs: next.mtimeMs });
      }
      if (!f) return Response.json({ error: 'not_found' }, { status: 404 });
      if (u.pathname.endsWith('/fs/stat')) return Response.json({ size: f.text.length, mtimeMs: f.mtimeMs });
      return new Response(f.text, {
        headers: { 'content-type': 'text/plain', 'x-file-kind': path.endsWith('.md') ? 'markdown' : 'text', 'x-file-size': String(f.text.length), 'x-file-mtime': String(f.mtimeMs) },
      });
    }),
  );
}

/** Another writer on the machine (the agent of the session). */
const writeOnMachine = (path: string, text: string) => m.files.set(path, { text, mtimeMs: (clock += 1000) });

const tab = (path: string) => `file:vm:${path}`;
const setRunner = (protocolVersion = '1.26', online = true) => useStore.setState({ runners: [runner({ id: 'vm', name: 'ВМ', homeDir: '/home/u', protocolVersion, online })] });
const tick = async (ms: number) => {
  await act(async () => {
    await vi.advanceTimersByTimeAsync(ms);
  });
};
const type = (text: string) => {
  const el = screen.getByTestId('stub-editor') as HTMLTextAreaElement;
  fireEvent.change(el, { target: { value: text } });
};

async function openEditor(path: string) {
  render(<FileViewer tabId={tab(path)} />);
  await tick(50);
  fireEvent.click(screen.getByTestId('edit-start'));
  await tick(50);
  return screen.getByTestId('stub-editor');
}

describe('FileViewer edit mode', () => {
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval', 'Date'] });
    resetStore();
    resetFiles();
    resetEditingTabs();
    setRunner();
  });
  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  it('«Правка» replaces the rendered Markdown by the source in the editor; «только чтение» is gone', async () => {
    stubMachine({ '/home/u/notes.md': '# Title\n\ntext\n' });
    render(<FileViewer tabId={tab('/home/u/notes.md')} />);
    await tick(50);
    expect(screen.getByRole('heading', { name: 'Title' })).toBeInTheDocument();
    expect(screen.queryByText('только чтение')).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: /Править файл/ }));
    await tick(50);
    expect((screen.getByTestId('stub-editor') as HTMLTextAreaElement).value).toBe('# Title\n\ntext\n');
    expect(screen.queryByRole('heading', { name: 'Title' })).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Исходник' })).not.toBeInTheDocument();
    expect(screen.getByTestId('save-state')).toHaveTextContent('Сохранено');
  });

  it('saves 2 s after the last change with the mtime it started from, then shows «Сохранено»', async () => {
    stubMachine({ '/home/u/a.ts': 'const a = 1;\n' });
    const start = m.files.get('/home/u/a.ts')!.mtimeMs;
    await openEditor('/home/u/a.ts');
    type('const a = 2;\n');
    expect(screen.getByTestId('save-state')).toHaveTextContent('Не сохранено');
    await tick(SAVE_DELAY_MS - 100);
    expect(m.puts).toHaveLength(0);
    await tick(200);
    expect(m.puts).toEqual([{ path: '/home/u/a.ts', text: 'const a = 2;\n', baseMtimeMs: start, keepalive: false }]);
    expect(m.files.get('/home/u/a.ts')!.text).toBe('const a = 2;\n');
    expect(screen.getByTestId('save-state')).toHaveTextContent('Сохранено');
    // the next save starts from the mtime of the first one: no conflict with itself
    type('const a = 3;\n');
    await tick(SAVE_DELAY_MS + 10);
    expect(m.puts[1]!.baseMtimeMs).toBe(m.files.get('/home/u/a.ts')!.mtimeMs - 1000);
    expect(m.files.get('/home/u/a.ts')!.text).toBe('const a = 3;\n');
  });

  it('continuous typing is saved at least every 10 s', async () => {
    stubMachine({ '/home/u/a.txt': 'x' });
    await openEditor('/home/u/a.txt');
    for (let i = 0; i < 25; i += 1) {
      type(`x${i}`);
      await tick(1000);
    }
    expect(m.puts.length).toBeGreaterThanOrEqual(2);
    await tick(SAVE_DELAY_MS + 10);
    expect(m.files.get('/home/u/a.txt')!.text).toBe('x24');
    expect(SAVE_MAX_WAIT_MS).toBe(10_000);
  });

  it('keeps CRLF of the file: the editor holds \\n, the save writes \\r\\n', async () => {
    stubMachine({ '/home/u/w.txt': 'a\r\nb\r\n' });
    const ed = (await openEditor('/home/u/w.txt')) as HTMLTextAreaElement;
    expect(ed.value).toBe('a\nb\n');
    type('a\nc\n');
    await tick(SAVE_DELAY_MS + 10);
    expect(m.files.get('/home/u/w.txt')!.text).toBe('a\r\nc\r\n');
  });

  it('«Готово» saves at once and returns the view with the new text', async () => {
    stubMachine({ '/home/u/n.md': '# Old\n' });
    await openEditor('/home/u/n.md');
    type('# New\n');
    fireEvent.click(screen.getByTestId('edit-done'));
    await tick(50);
    expect(m.puts).toHaveLength(1);
    expect(screen.getByRole('heading', { name: 'New' })).toBeInTheDocument();
    expect(screen.queryByTestId('stub-editor')).not.toBeInTheDocument();
  });

  it('«Готово» stays in the edit mode when the save fails: the text is not dropped', async () => {
    stubMachine({ '/home/u/f.md': '# Old\n' });
    const ed = (await openEditor('/home/u/f.md')) as HTMLTextAreaElement;
    m.failNext = { status: 504, json: { error: 'agent_timeout' } };
    type('# Mine\n');
    fireEvent.click(screen.getByTestId('edit-done'));
    await tick(50);
    expect(screen.getByTestId('stub-editor')).toBe(ed);
    expect(ed.value).toBe('# Mine\n');
    expect(screen.getByTestId('edit-error')).toBeInTheDocument();
    // the conflict keeps it too
    writeOnMachine('/home/u/f.md', '# Agent\n');
    fireEvent.click(screen.getByRole('button', { name: 'Повторить' }));
    await tick(50);
    fireEvent.click(screen.getByTestId('edit-done'));
    await tick(50);
    expect(screen.getByTestId('edit-conflict')).toBeInTheDocument();
    expect(ed.value).toBe('# Mine\n');
  });

  it('closing the tab (unmount) saves what is not saved', async () => {
    stubMachine({ '/home/u/c.txt': 'one' });
    const { unmount } = render(<FileViewer tabId={tab('/home/u/c.txt')} />);
    await tick(50);
    fireEvent.click(screen.getByTestId('edit-start'));
    await tick(50);
    screen.getByTestId('stub-editor');
    type('two');
    // the tab goes away before the delay is over
    unmount();
    await tick(10);
    expect(m.puts).toHaveLength(1);
    expect(m.files.get('/home/u/c.txt')!.text).toBe('two');
  });

  it('a change of the file on the machine with unsaved edits is a conflict: nothing is written until the choice', async () => {
    stubMachine({ '/home/u/s.md': 'base\n' });
    await openEditor('/home/u/s.md');
    type('mine\n');
    writeOnMachine('/home/u/s.md', 'agent\n');
    await tick(SAVE_DELAY_MS + 10);
    expect(screen.getByTestId('edit-conflict')).toHaveTextContent('Файл изменён на машине');
    expect(m.files.get('/home/u/s.md')!.text).toBe('agent\n');
    const puts = m.puts.length;
    type('mine more\n');
    await tick(SAVE_DELAY_MS * 3);
    expect(m.puts.length).toBe(puts);
    // «Перезаписать» writes the editor's text without the check
    fireEvent.click(screen.getByRole('button', { name: 'Перезаписать' }));
    await tick(50);
    expect(m.files.get('/home/u/s.md')!.text).toBe('mine more\n');
    expect(m.puts.at(-1)!.baseMtimeMs).toBeUndefined();
    expect(screen.queryByTestId('edit-conflict')).not.toBeInTheDocument();
    expect(screen.getByTestId('save-state')).toHaveTextContent('Сохранено');
  });

  it('«Загрузить с машины» replaces the editor text and autosave works again', async () => {
    stubMachine({ '/home/u/s.md': 'base\n' });
    const ed = (await openEditor('/home/u/s.md')) as HTMLTextAreaElement;
    type('mine\n');
    writeOnMachine('/home/u/s.md', 'agent\n');
    await tick(SAVE_DELAY_MS + 10);
    fireEvent.click(screen.getByRole('button', { name: 'Загрузить с машины' }));
    await tick(50);
    expect(ed.value).toBe('agent\n');
    type('agent edited\n');
    await tick(SAVE_DELAY_MS + 10);
    expect(m.files.get('/home/u/s.md')!.text).toBe('agent edited\n');
  });

  it('a change on the machine without own edits shows the new text without a question', async () => {
    stubMachine({ '/home/u/q.md': 'v1\n' });
    const ed = (await openEditor('/home/u/q.md')) as HTMLTextAreaElement;
    writeOnMachine('/home/u/q.md', 'v2\n');
    await tick(2100);
    expect(ed.value).toBe('v2\n');
    expect(screen.queryByTestId('edit-conflict')).not.toBeInTheDocument();
  });

  it('its own save is not a change on the machine for the live refresh', async () => {
    stubMachine({ '/home/u/o.md': 'v1\n' });
    const ed = (await openEditor('/home/u/o.md')) as HTMLTextAreaElement;
    type('v2\n');
    await tick(SAVE_DELAY_MS + 10);
    type('v2 and more\n');
    // the poll sees the mtime of the save: no conflict, no reload over the newer text
    await tick(2100);
    expect(screen.queryByTestId('edit-conflict')).not.toBeInTheDocument();
    expect(ed.value).toBe('v2 and more\n');
  });

  it('a file removed from the machine is not created again; the text stays', async () => {
    stubMachine({ '/home/u/g.txt': 'one' });
    const ed = (await openEditor('/home/u/g.txt')) as HTMLTextAreaElement;
    type('two');
    m.files.delete('/home/u/g.txt');
    await tick(SAVE_DELAY_MS + 10);
    expect(screen.getByTestId('edit-gone')).toBeInTheDocument();
    expect(m.files.has('/home/u/g.txt')).toBe(false);
    expect(ed.value).toBe('two');
  });

  it('a failed save keeps the text and says why; «Повторить» saves', async () => {
    stubMachine({ '/home/u/e.txt': 'one' });
    const ed = (await openEditor('/home/u/e.txt')) as HTMLTextAreaElement;
    m.failNext = { status: 409, json: { error: 'runner_offline' } };
    type('two');
    await tick(SAVE_DELAY_MS + 10);
    expect(screen.getByTestId('edit-error')).toHaveTextContent('Ошибка сохранения');
    expect(ed.value).toBe('two');
    fireEvent.click(screen.getByRole('button', { name: 'Повторить' }));
    await tick(50);
    expect(m.files.get('/home/u/e.txt')!.text).toBe('two');
    expect(screen.queryByTestId('edit-error')).not.toBeInTheDocument();
  });

  it('one save at a time: changes made while it runs go with the next one', async () => {
    stubMachine({ '/home/u/p.txt': '0' });
    await openEditor('/home/u/p.txt');
    let release!: () => void;
    m.hold = new Promise<void>(r => (release = r));
    type('1');
    await tick(SAVE_DELAY_MS + 10);
    expect(m.puts).toHaveLength(1);
    expect(screen.getByTestId('save-state')).toHaveTextContent('Сохранение');
    type('12');
    fireEvent.blur(screen.getByTestId('stub-editor'));
    await tick(10);
    expect(m.puts).toHaveLength(1);
    m.hold = null;
    release();
    await tick(SAVE_DELAY_MS + 10);
    expect(m.puts.map(p => p.text)).toEqual(['1', '12']);
    expect(m.files.get('/home/u/p.txt')!.text).toBe('12');
  });

  it('the page going hidden saves at once with keepalive', async () => {
    stubMachine({ '/home/u/h.txt': 'one' });
    await openEditor('/home/u/h.txt');
    type('two');
    Object.defineProperty(document, 'visibilityState', { configurable: true, value: 'hidden' });
    try {
      await act(async () => {
        document.dispatchEvent(new Event('visibilitychange'));
      });
      await tick(10);
      expect(m.puts).toHaveLength(1);
      expect(m.puts[0]!.keepalive).toBe(true);
    } finally {
      Object.defineProperty(document, 'visibilityState', { configurable: true, value: 'visible' });
    }
  });

  it('an agent without fs.write: «Правка» is dimmed with a hint, «только чтение» stays', async () => {
    setRunner('1.25');
    stubMachine({ '/home/u/a.txt': 'x' });
    render(<FileViewer tabId={tab('/home/u/a.txt')} />);
    await tick(50);
    const btn = screen.getByTestId('edit-start');
    expect(btn).toBeDisabled();
    expect(btn).toHaveAttribute('title', 'Обновите агента на ВМ, чтобы править файлы');
    expect(screen.getByText('только чтение')).toBeInTheDocument();
  });

  it('no «Правка» for a picture', async () => {
    stubMachine({});
    render(<FileViewer tabId={tab('/home/u/p.png')} />);
    await tick(50);
    expect(screen.queryByTestId('edit-start')).not.toBeInTheDocument();
  });
});
