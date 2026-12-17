// Unit tests of the client of the file routes. Requirements (file-explorer): Просмотрщик; Машина не в сети и ошибки; Совместимость со старым агентом.
import { afterEach, describe, expect, it, vi } from 'vitest';
import { FsError, fsDownloadProbe, fsDownloadUrl, fsFileUrl, fsList, fsListUrl, fsOpenFile, fsWriteFile, isUnsupported, KEEPALIVE_MAX_BYTES, limitFor } from './filesApi';
import { dir, stubFs } from './testkit';

afterEach(() => vi.unstubAllGlobals());

describe('filesApi', () => {
  it('builds URLs without a root: path, session and hidden only', () => {
    expect(fsListUrl('x 1', {})).toBe('/api/runners/x%201/fs/list');
    expect(fsListUrl('x1', { path: '/a b', sessionId: 's', hidden: true })).toBe('/api/runners/x1/fs/list?path=%2Fa+b&sessionId=s&hidden=1');
    expect(fsFileUrl('x1', '/a.md', 's')).not.toContain('root');
  });

  it('the download URL carries the path, the session and the probe flag; the probe checks the answer', async () => {
    expect(fsDownloadUrl('x 1', '/a b.mp4')).toBe('/api/runners/x%201/fs/download?path=%2Fa+b.mp4');
    expect(fsDownloadUrl('x1', '/a', 's', true)).toBe('/api/runners/x1/fs/download?path=%2Fa&sessionId=s&probe=1');
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(Response.json({ name: 'a.mp4', size: 90, mtimeMs: 5 })));
    await expect(fsDownloadProbe('x1', '/a.mp4')).resolves.toEqual({ name: 'a.mp4', size: 90, mtimeMs: 5 });
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(Response.json({ name: 'a.mp4' })));
    await expect(fsDownloadProbe('x1', '/a.mp4')).rejects.toMatchObject({ code: 'bad_response' });
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(Response.json({ error: 'restricted' }, { status: 403 })));
    await expect(fsDownloadProbe('x1', '/a.mp4')).rejects.toMatchObject({ code: 'restricted' });
  });

  it('lists a folder', async () => {
    stubFs({ list: { '/p': dir('/p', ['a.md']) }, files: {} });
    const r = await fsList('x1', { path: '/p' });
    expect(r.entries[0]!.name).toBe('a.md');
  });

  it('capability_unavailable says to update the agent', async () => {
    stubFs({ list: { '/p': { error: 'capability_unavailable', status: 409 } }, files: {} });
    const err = await fsList('x1', { path: '/p' }).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(FsError);
    expect((err as FsError).code).toBe('capability_unavailable');
    expect((err as FsError).text()).toBe('Обновите агента');
  });

  it('a network failure and a bad answer are client codes', async () => {
    vi.stubGlobal('fetch', vi.fn().mockRejectedValue(new Error('down')));
    await expect(fsList('x1')).rejects.toMatchObject({ code: 'network' });
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(Response.json({ nope: 1 })));
    await expect(fsList('x1')).rejects.toMatchObject({ code: 'bad_response' });
  });

  it('a 504 without a body is a timeout of the machine', async () => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(new Response('gateway', { status: 504 })));
    await expect(fsList('x1')).rejects.toMatchObject({ code: 'agent_timeout' });
  });

  it('the file answer carries the class and the size; 415 is the binary class', async () => {
    stubFs({
      list: {},
      files: { '/a.md': { kind: 'markdown', body: '# hi' }, '/b.bin': { status: 415, json: { error: 'unsupported', kind: 'binary', size: 5, mime: 'application/zip' } } },
    });
    const f = await fsOpenFile('x1', '/a.md');
    expect(isUnsupported(f)).toBe(false);
    if (!isUnsupported(f)) {
      expect(f.kind).toBe('markdown');
      expect(await f.response.text()).toBe('# hi');
    }
    const b = await fsOpenFile('x1', '/b.bin');
    expect(b).toEqual({ unsupported: true, size: 5, mime: 'application/zip' });
  });

  it('too_large is an error of the hub; limits by class', async () => {
    stubFs({ list: {}, files: { '/big.txt': { status: 413, json: { error: 'too_large' } } } });
    await expect(fsOpenFile('x1', '/big.txt')).rejects.toMatchObject({ code: 'too_large' });
    expect(limitFor('text')).toBe(2 * 1024 * 1024);
    expect(limitFor('pdf')).toBe(20 * 1024 * 1024);
    expect(limitFor('binary')).toBeNull();
  });

  it('a caller abort is reported as aborted', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn((_u: string, init: RequestInit) => new Promise((_r, rej) => init.signal!.addEventListener('abort', () => rej(new Error('abort'))))),
    );
    const ctl = new AbortController();
    const p = fsList('x1', {}, ctl.signal);
    ctl.abort();
    await expect(p).rejects.toMatchObject({ code: 'aborted' });
  });
  // change file-editing
  it('fsWriteFile: PUT with JSON, keepalive only for a small body, the codes of the hub as FsError', async () => {
    const seen: Array<{ url: string; init: RequestInit }> = [];
    let answer: Response = Response.json({ size: 3, mtimeMs: 42 });
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: string, init: RequestInit) => {
        seen.push({ url, init });
        return answer;
      }),
    );
    expect(await fsWriteFile('vm', '/a/b.md', 's1', { text: 'abc', baseMtimeMs: 7 }, { keepalive: true })).toEqual({ size: 3, mtimeMs: 42 });
    expect(seen[0]!.url).toBe('/api/runners/vm/fs/file?path=%2Fa%2Fb.md&sessionId=s1');
    expect(seen[0]!.init).toMatchObject({ method: 'PUT', keepalive: true, body: JSON.stringify({ text: 'abc', baseMtimeMs: 7 }) });
    answer = Response.json({ size: 3, mtimeMs: 43 });
    await fsWriteFile('vm', '/a/b.md', undefined, { text: 'x'.repeat(KEEPALIVE_MAX_BYTES) }, { keepalive: true });
    expect(seen[1]!.init.keepalive).toBe(false);
    answer = Response.json({ error: 'conflict' }, { status: 409 });
    const e = await fsWriteFile('vm', '/a/b.md', undefined, { text: 'x' }).catch((err: unknown) => err);
    expect(e).toBeInstanceOf(FsError);
    expect((e as FsError).code).toBe('conflict');
    expect((e as FsError).text()).toBe('Файл изменён на машине');
  });
});
