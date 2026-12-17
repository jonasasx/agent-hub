// Component tests of the file viewer. Requirements (file-explorer): Просмотрщик; Крошки и действия над файлом; Машина не в сети и ошибки; Скачивание файла.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { useStore } from '../../store';
import { resetStore, runner } from '../../test/factories';
import { FileViewer } from './FileViewer';
import { resetFiles } from './filesStore';
import { dir, stubFs } from './testkit';

// pdfjs needs a canvas and a worker: the lazy chunk is replaced in jsdom
vi.mock('./PdfView', () => ({ default: ({ data }: { data: ArrayBuffer }) => <div data-testid="pdf-stub">{data.byteLength}</div> }));

const tab = (path: string) => `file:vm:${path}`;
const setRunner = (over: Partial<Parameters<typeof runner>[0]> = {}) => useStore.setState({ runners: [runner({ id: 'vm', name: 'ВМ', homeDir: '/home/u', protocolVersion: '1.14', ...over })] });

describe('FileViewer', () => {
  beforeEach(() => {
    resetStore();
    resetFiles();
    setRunner();
  });
  afterEach(() => vi.unstubAllGlobals());

  it('text: line numbers by lines, the meta says the size and the kind, «только чтение»', async () => {
    stubFs({ list: {}, files: { '/home/u/a.txt': { kind: 'text', body: 'one\n\nthree\n' } } });
    render(<FileViewer tabId={tab('/home/u/a.txt')} />);
    const view = await screen.findByTestId('text-view');
    expect(view.querySelectorAll('span')).toHaveLength(3);
    expect(screen.getByText(/текст/)).toBeInTheDocument();
    expect(screen.getByText('только чтение')).toBeInTheDocument();
  });

  it('markdown: rendered by default, «Исходник» shows the source', async () => {
    stubFs({ list: {}, files: { '/home/u/a.md': { kind: 'markdown', body: '# Title\n\ntext' } } });
    render(<FileViewer tabId={tab('/home/u/a.md')} />);
    expect(await screen.findByRole('heading', { name: 'Title' })).toBeInTheDocument();
    await userEvent.click(screen.getByRole('button', { name: 'Исходник' }));
    expect(screen.queryByRole('heading', { name: 'Title' })).not.toBeInTheDocument();
    expect(screen.getByText('# Title')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Исходник' })).toHaveAttribute('aria-pressed', 'true');
  });

  it('html: a sandboxed frame of the page endpoint, «Исходник» shows the source, the meta says HTML', async () => {
    stubFs({ list: {}, files: { '/home/u/r.html': { kind: 'text', body: '<h1>Report</h1>\n<script>draw()</script>\n' } } });
    render(<FileViewer tabId={tab('/home/u/r.html')} />);
    const frame = await screen.findByTestId('html-view');
    expect(frame.getAttribute('src')).toBe('/api/runners/vm/fs/html?path=%2Fhome%2Fu%2Fr.html');
    expect(frame.getAttribute('sandbox')).toContain('allow-scripts');
    expect(frame.getAttribute('sandbox')).not.toContain('allow-same-origin');
    expect(frame).toHaveAttribute('referrerpolicy', 'no-referrer');
    expect(screen.getByText(/· HTML/)).toBeInTheDocument();
    await userEvent.click(screen.getByRole('button', { name: 'Исходник' }));
    expect(screen.queryByTestId('html-view')).not.toBeInTheDocument();
    expect((await screen.findByTestId('text-view')).querySelectorAll('span')).toHaveLength(2);
  });

  it('a .txt file with HTML inside stays text', async () => {
    stubFs({ list: {}, files: { '/home/u/r.txt': { kind: 'text', body: '<h1>Report</h1>' } } });
    render(<FileViewer tabId={tab('/home/u/r.txt')} />);
    expect(await screen.findByTestId('text-view')).toBeInTheDocument();
    expect(screen.queryByTestId('html-view')).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Исходник' })).not.toBeInTheDocument();
  });

  it('a picture is shown by <img> with the zoom switch; the size comes from the listing', async () => {
    stubFs({ list: { '/home/u': dir('/home/u', [{ name: 'p.png', kind: 'file', size: 2048 } as never]) }, files: {} });
    render(<FileViewer tabId={tab('/home/u/p.png')} />);
    const img = await screen.findByRole('img', { name: 'p.png' });
    expect(img.getAttribute('src')).toContain('/fs/file?path=');
    expect(await screen.findByText(/2 КБ/)).toBeInTheDocument();
    expect(screen.getByRole('button', { name: '100%' })).toBeInTheDocument();
  });

  it('a picture the <img> cannot show: one probe, then «Не удалось показать изображение» with «Повторить», no loop', async () => {
    const calls = stubFs({ list: {}, files: { '/home/u/bad.png': { kind: 'image', body: new Uint8Array(4), mime: 'image/png' } } });
    render(<FileViewer tabId={tab('/home/u/bad.png')} />);
    fireEvent.error(await screen.findByRole('img', { name: 'bad.png' }));
    const img = await screen.findByRole('img', { name: 'bad.png' });
    fireEvent.error(img);
    expect(await screen.findByText('Не удалось показать изображение')).toBeInTheDocument();
    const fileCalls = () => calls.filter(u => u.includes('/fs/file')).length;
    const before = fileCalls();
    await new Promise(r => setTimeout(r, 30));
    expect(fileCalls()).toBe(before);
    expect(before).toBeLessThanOrEqual(1);
    expect(screen.getByRole('button', { name: 'Повторить' })).toBeInTheDocument();
  });

  it('a PDF goes to the lazy viewer', async () => {
    stubFs({ list: {}, files: { '/home/u/a.pdf': { kind: 'pdf', body: new Uint8Array(10), mime: 'application/pdf' } } });
    render(<FileViewer tabId={tab('/home/u/a.pdf')} />);
    // the lazy chunk of the editor (change file-editing) makes the first dynamic import of the file slower on a busy machine
    expect(await screen.findByTestId('pdf-stub', {}, { timeout: 5000 })).toHaveTextContent('10');
    expect(screen.getByRole('button', { name: 'Крупнее' })).toBeInTheDocument();
  });

  it('the binary class: «Нельзя показать» with the size and «Скачать» in the card and in the header', async () => {
    setRunner({ protocolVersion: '1.16' });
    stubFs({ list: {}, files: { '/home/u/a.zip': { status: 415, json: { error: 'unsupported', kind: 'binary', size: 1048576, mime: 'application/zip' } } } });
    const click = vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(function (this: HTMLAnchorElement) {
      clicked.push({ href: this.getAttribute('href'), download: this.download });
    });
    const clicked: Array<{ href: string | null; download: string }> = [];
    render(<FileViewer tabId={tab('/home/u/a.zip')} />);
    expect(await screen.findByText(/Нельзя показать/)).toBeInTheDocument();
    const buttons = screen.getAllByRole('button', { name: 'Скачать a.zip' });
    expect(buttons).toHaveLength(2);
    await userEvent.click(buttons[1]!);
    await waitFor(() => expect(clicked).toHaveLength(1));
    expect(clicked[0]!.href).toBe('/api/runners/vm/fs/download?path=%2Fhome%2Fu%2Fa.zip');
    expect(clicked[0]!.download).toBe('a.zip');
    expect(document.querySelector('a[download]')).toBeNull();
    click.mockRestore();
  });

  it('a refused download is a toast with the text of the hub, no navigation', async () => {
    setRunner({ protocolVersion: '1.16' });
    stubFs({ list: {}, files: { '/home/u/a.txt': { kind: 'text', body: 'x', download: { status: 403, json: { error: 'restricted' } } } } });
    const click = vi.spyOn(HTMLAnchorElement.prototype, 'click');
    render(<FileViewer tabId={tab('/home/u/a.txt')} />);
    await screen.findByTestId('text-view');
    await userEvent.click(screen.getByRole('button', { name: 'Скачать a.txt' }));
    await waitFor(() => expect(useStore.getState().toasts).toHaveLength(1));
    expect(useStore.getState().toasts[0]).toMatchObject({ title: 'Не удалось скачать a.txt', text: 'Закрытый путь' });
    expect(click).not.toHaveBeenCalled();
    click.mockRestore();
  });

  it('an agent without fs.download: «Скачать» is dimmed with a hint to update the agent', async () => {
    stubFs({ list: {}, files: { '/home/u/a.txt': { kind: 'text', body: 'x' } } });
    render(<FileViewer tabId={tab('/home/u/a.txt')} />);
    await screen.findByTestId('text-view');
    const btn = screen.getByTestId('file-download');
    expect(btn).toBeDisabled();
    expect(btn).toHaveAccessibleName('Обновите агента на ВМ, чтобы скачивать файлы');
  });

  it('a file over the limit: «Файл слишком большой» with the size from the listing', async () => {
    stubFs({
      list: { '/home/u': dir('/home/u', [{ name: 'big.log', kind: 'file', size: 5 * 1024 * 1024 } as never]) },
      files: { '/home/u/big.log': { status: 413, json: { error: 'too_large' } } },
    });
    render(<FileViewer tabId={tab('/home/u/big.log')} />);
    expect(await screen.findByText(/Файл слишком большой/)).toBeInTheDocument();
    expect(screen.getByText(/5 МБ/)).toBeInTheDocument();
    expect(screen.getAllByTestId('file-download')).toHaveLength(2);
  });

  it('an offline machine: its own state, no request', () => {
    setRunner({ online: false });
    const calls = stubFs({ list: {}, files: {} });
    render(<FileViewer tabId={tab('/home/u/a.txt')} />);
    expect(screen.getByText('Машина не в сети')).toBeInTheDocument();
    expect(screen.queryByTestId('file-download')).not.toBeInTheDocument();
    expect(calls).toHaveLength(0);
  });

  it('an error has «Повторить»; a missing file is «Файл не найден»', async () => {
    stubFs({ list: {}, files: {} });
    render(<FileViewer tabId={tab('/home/u/gone.txt')} />);
    expect(await screen.findByText('Файл не найден')).toBeInTheDocument();
    stubFs({ list: {}, files: { '/home/u/gone.txt': { kind: 'text', body: 'back' } } });
    await userEvent.click(screen.getByRole('button', { name: 'Повторить' }));
    expect(await screen.findByTestId('text-view')).toHaveTextContent('back');
  });

  it('a timeout of the machine says so', async () => {
    stubFs({ list: {}, files: { '/home/u/t.txt': { status: 504, json: { error: 'agent_timeout' } } } });
    render(<FileViewer tabId={tab('/home/u/t.txt')} />);
    expect(await screen.findByText('Машина не отвечает')).toBeInTheDocument();
  });

  it('the action «В сообщение» is off without a session', async () => {
    stubFs({ list: {}, files: { '/home/u/a.txt': { kind: 'text', body: 'x' } } });
    render(<FileViewer tabId={tab('/home/u/a.txt')} />);
    await screen.findByTestId('text-view');
    expect(screen.getByRole('button', { name: 'В сообщение' })).toBeDisabled();
  });

  it('a broken tab id is «Файл не найден»', () => {
    render(<FileViewer tabId="file:x" />);
    expect(screen.getByText('Файл не найден')).toBeInTheDocument();
  });

  // change `file-live-refresh`: the viewer asks fs/stat every 2 s and loads the file again in place when it changed
  describe('live refresh', () => {
    type Files = Parameters<typeof stubFs>[0]['files'];
    const tick = async (ms = 2000) => {
      await act(() => vi.advanceTimersByTimeAsync(ms));
      await act(() => vi.advanceTimersByTimeAsync(0));
    };
    beforeEach(() => {
      setRunner({ protocolVersion: '1.24' });
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    });
    afterEach(() => vi.useRealTimers());

    it('shows the new text after the file changed, without «Загрузка» and with the mode kept', async () => {
      const files: Files = { '/home/u/a.md': { kind: 'markdown', body: '# One', mtimeMs: 10 } };
      const calls = stubFs({ list: {}, files });
      render(<FileViewer tabId={tab('/home/u/a.md')} />);
      await tick(0);
      expect(screen.getByRole('heading', { name: 'One' })).toBeInTheDocument();
      fireEvent.click(screen.getByRole('button', { name: 'Исходник' }));
      expect(screen.getByText('# One')).toBeInTheDocument();
      await tick();
      const reads = () => calls.filter(c => c.includes('/fs/file')).length;
      expect(reads()).toBe(1);
      files['/home/u/a.md'] = { kind: 'markdown', body: '# Two', mtimeMs: 20 };
      await tick();
      expect(screen.getByText('# Two')).toBeInTheDocument();
      expect(screen.queryByText('Загрузка…')).not.toBeInTheDocument();
      expect(screen.getByRole('button', { name: 'Исходник' })).toHaveAttribute('aria-pressed', 'true');
      expect(reads()).toBe(2);
      // nothing changed: no more reads
      await tick(6000);
      expect(reads()).toBe(2);
    });

    it('a change between the load and the first poll is not lost (the mtime of the load is the baseline)', async () => {
      // the load saw mtime 10, the first answer of stat already says 11: the file changed in between
      let reads = 0;
      const files: Files = {
        '/home/u/a.txt': {
          kind: 'text',
          get body() {
            reads += 1;
            return reads === 1 ? 'old' : 'new';
          },
          mtimeMs: 10,
          stat: { status: 200, json: { size: 3, mtimeMs: 11 } },
        },
      };
      stubFs({ list: {}, files });
      render(<FileViewer tabId={tab('/home/u/a.txt')} />);
      await tick(0);
      expect(screen.getByTestId('text-view')).toHaveTextContent('new');
      await tick(6000);
      expect(reads).toBe(2);
    });

    it('a picture gets a new <img> when the file changed', async () => {
      const files: Files = { '/home/u/p.png': { kind: 'image', body: 'x', mtimeMs: 10 } };
      stubFs({ list: { '/home/u': dir('/home/u', [{ name: 'p.png' }]) }, files });
      render(<FileViewer tabId={tab('/home/u/p.png')} />);
      await tick(0);
      const first = screen.getByRole('img');
      await tick();
      expect(screen.getByRole('img')).toBe(first);
      files['/home/u/p.png'] = { kind: 'image', body: 'xy', mtimeMs: 20 };
      await tick();
      expect(screen.getByRole('img')).not.toBe(first);
    });

    it('a file that was deleted becomes «Файл не найден», and comes back by itself', async () => {
      const files: Files = { '/home/u/a.txt': { kind: 'text', body: 'one', mtimeMs: 10 } };
      stubFs({ list: {}, files });
      render(<FileViewer tabId={tab('/home/u/a.txt')} />);
      await tick(0);
      await tick();
      delete files['/home/u/a.txt'];
      await tick();
      expect(screen.getByText('Файл не найден')).toBeInTheDocument();
      files['/home/u/a.txt'] = { kind: 'text', body: 'again', mtimeMs: 30 };
      await tick(8000);
      expect(screen.getByTestId('text-view')).toHaveTextContent('again');
    });

    it('a failed refresh keeps the content that is shown', async () => {
      const files: Files = { '/home/u/a.txt': { kind: 'text', body: 'one', mtimeMs: 10 } };
      stubFs({ list: {}, files });
      render(<FileViewer tabId={tab('/home/u/a.txt')} />);
      await tick(0);
      files['/home/u/a.txt'] = { kind: 'text', body: 'two', mtimeMs: 20, status: 500, json: { error: 'io_error' } };
      await tick();
      expect(screen.getByTestId('text-view')).toHaveTextContent('one');
      // the machine recovers: the next polls read the new version although the file did not change again
      files['/home/u/a.txt'] = { kind: 'text', body: 'two', mtimeMs: 20 };
      await tick(8000);
      expect(screen.getByTestId('text-view')).toHaveTextContent('two');
    });

    it('a file that changes all the time is read once per poll, not back to back', async () => {
      let mtime = 10;
      const files: Files = {
        '/home/u/a.txt': {
          kind: 'text',
          get body() {
            return `v${mtime}`;
          },
          get mtimeMs() {
            return mtime;
          },
        },
      };
      const calls = stubFs({ list: {}, files });
      render(<FileViewer tabId={tab('/home/u/a.txt')} />);
      await tick(0);
      for (let i = 0; i < 3; i += 1) {
        mtime += 1;
        await tick();
      }
      // 1 load + at most one read per poll
      expect(calls.filter(c => c.includes('/fs/file')).length).toBeLessThanOrEqual(5);
      expect(screen.getByTestId('text-view')).toHaveTextContent('v13');
    });

    it('a stop of the polling stays after the page is shown again', async () => {
      const stat = { status: 409, json: { error: 'capability_unavailable' } };
      const calls = stubFs({ list: {}, files: { '/home/u/a.txt': { kind: 'text', body: 'one', mtimeMs: 10, stat } } });
      render(<FileViewer tabId={tab('/home/u/a.txt')} />);
      await tick(0);
      await act(async () => {
        document.dispatchEvent(new Event('visibilitychange'));
        await vi.advanceTimersByTimeAsync(0);
      });
      expect(calls.filter(c => c.includes('/fs/stat'))).toHaveLength(1);
    });

    it('an agent without fs.download is not polled', async () => {
      setRunner({ protocolVersion: '1.15' });
      const calls = stubFs({ list: {}, files: { '/home/u/a.txt': { kind: 'text', body: 'one', mtimeMs: 10 } } });
      render(<FileViewer tabId={tab('/home/u/a.txt')} />);
      await tick(0);
      await tick(6000);
      expect(calls.filter(c => c.includes('/fs/stat'))).toHaveLength(0);
    });

    it('stops polling when the machine says it cannot', async () => {
      const stat = { status: 409, json: { error: 'capability_unavailable' } };
      const calls = stubFs({ list: {}, files: { '/home/u/a.txt': { kind: 'text', body: 'one', mtimeMs: 10, stat } } });
      render(<FileViewer tabId={tab('/home/u/a.txt')} />);
      await tick(0);
      await tick(10_000);
      expect(calls.filter(c => c.includes('/fs/stat'))).toHaveLength(1);
    });

    it('does not ask while the page is hidden, and asks at once when it is back', async () => {
      const files: Files = { '/home/u/a.txt': { kind: 'text', body: 'one', mtimeMs: 10 } };
      const calls = stubFs({ list: {}, files });
      render(<FileViewer tabId={tab('/home/u/a.txt')} />);
      await tick(0);
      const stats = () => calls.filter(c => c.includes('/fs/stat')).length;
      const visibility = vi.spyOn(document, 'visibilityState', 'get').mockReturnValue('hidden');
      await tick(6000);
      expect(stats()).toBe(1);
      files['/home/u/a.txt'] = { kind: 'text', body: 'two', mtimeMs: 20 };
      visibility.mockReturnValue('visible');
      await act(async () => {
        document.dispatchEvent(new Event('visibilitychange'));
        await vi.advanceTimersByTimeAsync(0);
      });
      expect(screen.getByTestId('text-view')).toHaveTextContent('two');
      visibility.mockRestore();
    });
  });
});
