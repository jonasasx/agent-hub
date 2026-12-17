/**
 * Watches the open file for a change (change file-live-refresh). The browser asks the hub for the size and the mtime of the file
 * (`fs/stat`, one cheap command of the agent) every few seconds and calls `onChange` when they differ from the previous answer,
 * so the viewer shows the new content at once. Only a mounted viewer asks (a hidden tab is not mounted), and not while the page is hidden.
 * The first answer is compared with `baseline` (the mtime the load saw), so a change between the load and the first poll is not lost;
 * the watch does not restart after a refresh, so a file that changes all the time is read at most once per poll, not back to back.
 * A refresh that failed (`stale`) is asked for again at the next poll, with a growing pause. Errors slow the polling down (up to 30 s);
 * a machine that cannot answer (`capability_unavailable`, old agent) stops it for good.
 * Requirement (file-explorer): Просмотрщик — живое обновление.
 */
import { useEffect, useRef } from 'react';
import { FsError, fsStat } from './filesApi';

export const WATCH_INTERVAL_MS = 2000;
export const WATCH_MAX_BACKOFF_MS = 30_000;

/** Errors that will not go away by asking again: the machine cannot do it, the path is not allowed. */
const STOP_CODES: ReadonlySet<string> = new Set(['capability_unavailable', 'outside_root', 'restricted', 'invalid_path', 'forbidden_origin', 'runner_not_found']);

interface Watch {
  runnerId: string;
  path: string;
  sessionId: string | undefined;
  enabled: boolean;
  /** mtime of the content on the screen when the watch starts; null — unknown, the first answer becomes the starting point. */
  baseline: number | null;
  /** The viewer shows an error: the first successful answer means the file is back, it is a change. */
  changeOnFirst: boolean;
  /** The last refresh failed: the next successful poll asks for it again. */
  stale: boolean;
  /** The file changed: `stat` is the answer that saw it, null when the file is gone (change file-editing D7 tells its own save by it). */
  onChange: (stat: { size: number; mtimeMs: number } | null) => void;
}

export function useFileWatch({ runnerId, path, sessionId, enabled, baseline, changeOnFirst, stale, onChange }: Watch): void {
  const cb = useRef(onChange);
  const baselineRef = useRef(baseline);
  const staleRef = useRef(stale);
  useEffect(() => {
    cb.current = onChange;
    baselineRef.current = baseline;
    staleRef.current = stale;
  }, [onChange, baseline, stale]);

  useEffect(() => {
    if (!enabled) return;
    const ctl = new AbortController();
    let timer: ReturnType<typeof setTimeout> | undefined;
    let last: { size: number; mtimeMs: number } | null = null;
    let delay = WATCH_INTERVAL_MS;
    let stopped = false;
    let halted = false;
    let busy = false;

    const schedule = () => {
      if (!stopped && !halted) timer = setTimeout(() => void poll(), delay);
    };
    const poll = async () => {
      if (busy || halted) return;
      if (document.visibilityState !== 'visible') return schedule();
      busy = true;
      try {
        const st = await fsStat(runnerId, path, sessionId, ctl.signal);
        delay = WATCH_INTERVAL_MS;
        const base = baselineRef.current;
        if (last === null) {
          last = st;
          if (changeOnFirst || (base !== null && base !== st.mtimeMs)) cb.current(st);
        } else if (st.mtimeMs !== last.mtimeMs || st.size !== last.size) {
          last = st;
          cb.current(st);
        } else if (staleRef.current) {
          // the screen is older than the file and nothing new happened: try the read again, less and less often
          cb.current(st);
          delay = Math.min(delay * 2, WATCH_MAX_BACKOFF_MS);
        }
      } catch (err) {
        if (ctl.signal.aborted) return;
        const code = err instanceof FsError ? err.code : 'network';
        if (STOP_CODES.has(code)) {
          halted = true;
          return;
        }
        // the file is gone: show it once (the viewer says «Файл не найден»), then wait for it to come back
        if (code === 'not_found' && last !== null) {
          last = null;
          cb.current(null);
        }
        delay = Math.min(delay * 2, WATCH_MAX_BACKOFF_MS);
      } finally {
        busy = false;
      }
      schedule();
    };
    // a page that comes back to the screen checks at once
    const onVisible = () => {
      if (document.visibilityState !== 'visible' || stopped || halted || busy) return;
      clearTimeout(timer);
      void poll();
    };
    document.addEventListener('visibilitychange', onVisible);
    timer = setTimeout(() => void poll(), 0);
    return () => {
      stopped = true;
      ctl.abort();
      clearTimeout(timer);
      document.removeEventListener('visibilitychange', onVisible);
    };
  }, [runnerId, path, sessionId, enabled, changeOnFirst]);
}
