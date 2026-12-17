/**
 * Autosave of the editor of a file tab (change file-editing, design D6-D7).
 * - a change is saved 2 s after the last keystroke, and at least every 10 s while the typing goes on;
 * - `flush` saves at once: «Готово», blur of the editor, closing of the tab (unmount), the page going hidden (keepalive);
 * - one save at a time; changes made while it runs go with the next one;
 * - every save carries the modification time the editor started from: a file changed on the machine meanwhile is a `conflict`,
 *   autosave stops until «Загрузить с машины» or «Перезаписать»; a file gone from the machine is not created again;
 * - the file is kept with the line endings it had (CRLF when the loaded text had one), the agent keeps its byte order mark.
 * The text lives in the editor: the hook asks for it through `bind` only when it saves, never on every keystroke.
 * Requirement (file-editing): Автосохранение; Конфликт с изменением на машине; Режим правки текстового файла.
 */
import { useCallback, useEffect, useRef, useState } from 'react';
import { FsError, fsOpenFile, fsWriteFile, isUnsupported } from './filesApi';

export const SAVE_DELAY_MS = 2000;
export const SAVE_MAX_WAIT_MS = 10_000;

export type EditStatus = 'saved' | 'dirty' | 'saving' | 'error' | 'conflict' | 'gone';

/** What the hook needs from the editor: its text (lines joined by \n) and a way to replace it. */
export interface EditorHandle {
  getText: () => string;
  setText: (text: string) => void;
}

interface Options {
  runnerId: string;
  path: string;
  sessionId: string | undefined;
  /** The text of the file as loaded (CRLF kept, the byte order mark dropped by the browser). */
  text: string;
  /** Modification time of the loaded file; null — unknown, the first save goes without the check. */
  mtimeMs: number | null;
}

export interface FileEditor {
  status: EditStatus;
  /** The text of the last failure (`error`). */
  errorText: string;
  /** The text to put into the editor at its start: the loaded file with \n line endings. */
  initialText: string;
  bind: (handle: EditorHandle | null) => void;
  /** The editor changed its text. */
  changed: () => void;
  /** Save what is not saved now; `keepalive` when the page goes away. Resolves when the save (if any) is over. */
  flush: (opts?: { keepalive?: boolean }) => Promise<void>;
  /** Everything of the editor is on the machine (status `saved`): only then «Готово» may leave the edit mode. */
  isSaved: () => boolean;
  /** «Повторить» after an error. */
  retry: () => void;
  /** «Загрузить с машины»: the text of the file replaces the editor's, unsaved changes are dropped. */
  loadFromMachine: () => Promise<void>;
  /** «Перезаписать»: the editor's text goes to the file without the check of the modification time. */
  overwrite: () => Promise<void>;
  /** The live refresh saw a change of the file (`null` — the file is gone). */
  externalChange: (stat: { size: number; mtimeMs: number } | null) => void;
}

/** \r\n and lone \r become \n, as in the editor. */
export function toLf(text: string): string {
  return text.replace(/\r\n?/g, '\n');
}

/** The line ending of a loaded text: CRLF when it has one, LF otherwise. */
export function eolOf(text: string): '\r\n' | '\n' {
  return text.includes('\r\n') ? '\r\n' : '\n';
}

export function useFileEditor({ runnerId, path, sessionId, text, mtimeMs }: Options): FileEditor {
  const [status, setStatusState] = useState<EditStatus>('saved');
  const [errorText, setErrorText] = useState('');
  const [initialText] = useState(() => toLf(text));
  const statusRef = useRef<EditStatus>('saved');
  const editor = useRef<EditorHandle | null>(null);
  const saved = useRef(initialText);
  const base = useRef<number | null>(mtimeMs);
  const eol = useRef(eolOf(text));
  const inFlight = useRef<Promise<void> | null>(null);
  const again = useRef(false);
  const seenWhileSaving = useRef<{ size: number; mtimeMs: number } | null | undefined>(undefined);
  const delayTimer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const maxTimer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const target = useRef({ runnerId, path, sessionId });
  /** The text of an editor that went away before the last save (closing the tab unbinds it first). */
  const snapshot = useRef<string | null>(null);
  const externalRef = useRef<(stat: { size: number; mtimeMs: number } | null) => void>(() => undefined);
  useEffect(() => {
    target.current = { runnerId, path, sessionId };
  }, [runnerId, path, sessionId]);

  const setStatus = useCallback((s: EditStatus) => {
    statusRef.current = s;
    setStatusState(s);
  }, []);

  const clearTimers = useCallback(() => {
    clearTimeout(delayTimer.current);
    clearTimeout(maxTimer.current);
    delayTimer.current = undefined;
    maxTimer.current = undefined;
  }, []);

  const currentText = useCallback(() => editor.current?.getText() ?? snapshot.current ?? saved.current, []);

  const save = useCallback(
    async (opts: { force?: boolean; keepalive?: boolean } = {}): Promise<void> => {
      if (inFlight.current) {
        again.current = true;
        return inFlight.current;
      }
      const s = statusRef.current;
      if (!opts.force && (s === 'conflict' || s === 'gone')) return;
      clearTimers();
      const sent = currentText();
      if (!opts.force && sent === saved.current && s !== 'error') {
        setStatus('saved');
        return;
      }
      const body = eol.current === '\r\n' ? sent.replace(/\n/g, '\r\n') : sent;
      const withBase = !opts.force && base.current !== null;
      const { runnerId: r, path: p, sessionId: sid } = target.current;
      setStatus('saving');
      seenWhileSaving.current = undefined;
      const run = (async () => {
        try {
          const res = await fsWriteFile(r, p, sid, withBase ? { text: body, baseMtimeMs: base.current! } : { text: body }, { keepalive: opts.keepalive });
          base.current = res.mtimeMs;
          saved.current = sent;
          setStatus(currentText() === sent ? 'saved' : 'dirty');
        } catch (err) {
          const e = err instanceof FsError ? err : new FsError('network');
          if (e.code === 'conflict') setStatus('conflict');
          else if (e.code === 'not_found') setStatus('gone');
          else {
            setErrorText(e.text('file'));
            setStatus('error');
          }
        }
      })();
      inFlight.current = run;
      await run;
      inFlight.current = null;
      // a change of the file seen while the save ran: compare it with the new starting point now
      const seen = seenWhileSaving.current;
      seenWhileSaving.current = undefined;
      if (seen !== undefined) externalRef.current(seen);
      if (again.current) {
        again.current = false;
        if (statusRef.current === 'dirty') await save();
      } else if (statusRef.current === 'dirty') {
        delayTimer.current = setTimeout(() => void save(), SAVE_DELAY_MS);
      }
    },
    [clearTimers, currentText, setStatus],
  );

  const changed = useCallback(() => {
    const s = statusRef.current;
    if (s === 'conflict' || s === 'gone') return;
    if (s !== 'saving') setStatus('dirty');
    clearTimeout(delayTimer.current);
    delayTimer.current = setTimeout(() => void save(), SAVE_DELAY_MS);
    if (maxTimer.current === undefined) maxTimer.current = setTimeout(() => void save(), SAVE_MAX_WAIT_MS);
  }, [save, setStatus]);

  const flush = useCallback(
    async (opts: { keepalive?: boolean } = {}) => {
      const s = statusRef.current;
      if (s === 'dirty' || s === 'error') return save(opts);
      if (s === 'saving' && inFlight.current) {
        again.current = true;
        return inFlight.current;
      }
    },
    [save],
  );

  const loadFromMachine = useCallback(async () => {
    clearTimers();
    const { runnerId: r, path: p, sessionId: sid } = target.current;
    try {
      const f = await fsOpenFile(r, p, sid);
      if (isUnsupported(f) || (f.kind !== 'text' && f.kind !== 'markdown')) {
        if (!isUnsupported(f)) void f.response.body?.cancel();
        setErrorText(new FsError('unsupported').text('file'));
        setStatus('error');
        return;
      }
      const loaded = await f.response.text();
      eol.current = eolOf(loaded);
      const lf = toLf(loaded);
      saved.current = lf;
      base.current = f.mtimeMs;
      snapshot.current = null;
      editor.current?.setText(lf);
      setStatus('saved');
    } catch (err) {
      const e = err instanceof FsError ? err : new FsError('network');
      if (e.code === 'not_found') return setStatus('gone');
      setErrorText(e.text('file'));
      setStatus('error');
    }
  }, [clearTimers, setStatus]);

  const overwrite = useCallback(() => save({ force: true }), [save]);
  const isSaved = useCallback(() => statusRef.current === 'saved', []);
  const retry = useCallback(() => void save(), [save]);

  const handleExternal = (stat: { size: number; mtimeMs: number } | null) => {
    if (inFlight.current) {
      // the answer of our own save may not be here yet: decide when it is
      seenWhileSaving.current = stat;
      return;
    }
    const s = statusRef.current;
    if (stat === null) {
      if (s !== 'gone') setStatus('gone');
      return;
    }
    if (stat.mtimeMs === base.current) return;
    if (s === 'conflict') return;
    if (s === 'saved' || (s === 'gone' && currentText() === saved.current)) {
      void loadFromMachine();
      return;
    }
    if (s === 'gone') {
      // the file is back while the editor holds other text: the same choice as a conflict
      setStatus('conflict');
      return;
    }
    clearTimers();
    setStatus('conflict');
  };
  useEffect(() => {
    externalRef.current = handleExternal;
  });
  const externalChange = useCallback((stat: { size: number; mtimeMs: number } | null) => externalRef.current(stat), []);

  const bind = useCallback((handle: EditorHandle | null) => {
    // keep the last text of an editor that goes away: the save on unmount still has it
    if (!handle && editor.current) snapshot.current = editor.current.getText();
    if (handle) snapshot.current = null;
    editor.current = handle;
  }, []);

  // the page goes away or hides: save now; leaving with unsaved text asks the browser to warn
  useEffect(() => {
    const onHide = () => {
      if (document.visibilityState === 'hidden') void flush({ keepalive: true });
    };
    const onBeforeUnload = (e: BeforeUnloadEvent) => {
      const s = statusRef.current;
      if (s === 'dirty' || s === 'saving' || s === 'error' || s === 'conflict') {
        void flush({ keepalive: true });
        e.preventDefault();
      }
    };
    document.addEventListener('visibilitychange', onHide);
    window.addEventListener('beforeunload', onBeforeUnload);
    return () => {
      document.removeEventListener('visibilitychange', onHide);
      window.removeEventListener('beforeunload', onBeforeUnload);
    };
  }, [flush]);

  // closing the tab (or leaving the edit mode) unmounts the editor: what is not saved goes now, the request is not cancelled
  useEffect(
    () => () => {
      clearTimers();
      void flush();
    },
    [clearTimers, flush],
  );

  return { status, errorText, initialText, bind, changed, flush, isSaved, retry, loadFromMachine, overwrite, externalChange };
}
