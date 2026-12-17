/**
 * The part «Настройки сессий» of the form of a pool (managed-machines-polish D4, design review of 7.2): a JSON field per provider with the capability
 * `sessionSettings`. The error is shown on leaving the field and, after the first one, while typing (300 ms after the last key); the error and the hint
 * (the example once, the link to the documentation on its own line) are read together; an empty field offers the example.
 */
import { useEffect, useRef } from 'react';
import { PROVIDER_LABELS, SESSION_SETTINGS_PROVIDERS, providerDescriptor, type Provider } from '../../api/types';
import { useT } from '../../i18n';
import { ProviderIcon } from '../chat/ProviderIcon';
import { normalizeQuotes, sessionSettingsMessage, takesSessionSettings } from './sessionSettings';

const DEBOUNCE_MS = 300;
const MIN_ROWS = 3;
const MAX_ROWS = 12;

/** The browser sizes a textarea by its content (`field-sizing`); without it the rows follow the lines of the text. */
function growsByItself(): boolean {
  return typeof CSS !== 'undefined' && typeof CSS.supports === 'function' && CSS.supports('field-sizing', 'content');
}

function rowsOf(text: string): number {
  return Math.min(MAX_ROWS, Math.max(MIN_ROWS, text.split('\n').length));
}

function prettyExample(example: string): string {
  try {
    return JSON.stringify(JSON.parse(example), null, 2);
  } catch {
    return example;
  }
}

export function SessionSettingsSection({
  idBase,
  settings,
  errors,
  assertive,
  open,
  onToggle,
  onText,
  onError,
}: {
  idBase: string;
  settings: Record<Provider, string>;
  errors: Record<string, string>;
  /** The fields whose error is the answer of a save (an alert); the others are announced politely. */
  assertive: ReadonlySet<string>;
  open: boolean;
  onToggle: (open: boolean) => void;
  onText: (provider: Provider, text: string) => void;
  onError: (provider: Provider, message: string | null) => void;
}) {
  const t = useT();
  const timers = useRef<Partial<Record<Provider, number>>>({});
  const armed = useRef(new Set<Provider>());
  useEffect(
    () => () => {
      for (const timer of Object.values(timers.current)) window.clearTimeout(timer);
    },
    [],
  );
  const fixed = growsByItself();
  const filled = SESSION_SETTINGS_PROVIDERS.filter(pid => takesSessionSettings(pid) && settings[pid].trim()).length;
  const failed = SESSION_SETTINGS_PROVIDERS.some(pid => errors[`ss-${pid}`]);

  const stop = (pid: Provider) => {
    window.clearTimeout(timers.current[pid]);
    delete timers.current[pid];
  };
  const verdict = (pid: Provider, text: string) => {
    const message = sessionSettingsMessage(t, text, pid);
    if (message) armed.current.add(pid);
    onError(pid, message);
  };
  const change = (pid: Provider, text: string) => {
    onText(pid, text);
    stop(pid);
    // after the first error the field is checked while typing; a refusal of the hub goes away at once, the new text is checked the same way
    if (armed.current.has(pid) || errors[`ss-${pid}`]) timers.current[pid] = window.setTimeout(() => verdict(pid, text), DEBOUNCE_MS);
  };
  const leave = (pid: Provider, text: string) => {
    stop(pid);
    const clean = normalizeQuotes(text);
    if (clean !== text) onText(pid, clean);
    verdict(pid, clean);
  };

  return (
    <details className="pool-set pool-settings-set" open={open} onToggle={e => onToggle(e.currentTarget.open)}>
      <summary>
        {t('managed.pool.sessionSettingsCount', { count: filled })}
        {failed && !open && <span className="tag bad ss-mark">{t('managed.pool.sessionSettingsErrorMark')}</span>}
      </summary>
      <p className="hint">{t('managed.pool.sessionSettingsHint')}</p>
      {SESSION_SETTINGS_PROVIDERS.map(pid => {
        const help = providerDescriptor(pid).sessionSettingsHelp;
        if (!takesSessionSettings(pid)) {
          // an empty allowlist: nothing to type, nothing is sent
          return (
            <div key={pid} className="field ss-unsupported">
              <span className="ss-label">
                <ProviderIcon provider={pid} size={14} decorative />
                {PROVIDER_LABELS[pid]}
              </span>
              <p className="hint">{t('managed.pool.sessionSettingsUnsupported', { provider: PROVIDER_LABELS[pid] })}</p>
            </div>
          );
        }
        const key = `ss-${pid}`;
        const fid = `${idBase}-${key}`;
        const text = settings[pid];
        const described = [errors[key] ? `${fid}-e` : '', help ? `${fid}-h` : ''].filter(Boolean).join(' ');
        return (
          <div key={pid} className="field">
            <label htmlFor={fid} className="ss-label">
              <ProviderIcon provider={pid} size={14} decorative />
              {PROVIDER_LABELS[pid]}
            </label>
            <textarea
              id={fid}
              className="input mono"
              rows={fixed ? MIN_ROWS : rowsOf(text)}
              autoCapitalize="off"
              autoCorrect="off"
              autoComplete="off"
              spellCheck={false}
              value={text}
              onChange={e => change(pid, e.target.value)}
              onBlur={e => leave(pid, e.target.value)}
              aria-invalid={!!errors[key] || undefined}
              aria-describedby={described || undefined}
            />
            {/* the region is there before the error comes: typing re-checks the field, a polite region does not re-announce on each key; only the error of a save is an alert */}
            <div aria-live="polite">
              {errors[key] && (
                <span className="field-error" id={`${fid}-e`} role={assertive.has(key) ? 'alert' : undefined}>
                  {errors[key]}
                </span>
              )}
            </div>
            {help && (
              <>
                <div className="ss-example-row">
                  <span className="hint" id={`${fid}-h`}>
                    <span className="ss-ex-label">{t('managed.pool.sessionSettingsExample')}</span> <code className="mono ss-example">{help.example}</code>
                  </span>
                </div>
                {!text.trim() && (
                  <div className="ss-insert-row">
                    <button
                      type="button"
                      className="btn ss-insert"
                      onClick={() => {
                        onText(pid, prettyExample(help.example));
                        document.getElementById(fid)?.focus();
                      }}
                    >
                      {t('managed.pool.sessionSettingsInsert')}
                    </button>
                  </div>
                )}
                <div className="ss-docs-row">
                  <a className="ss-docs" href={help.docs} target="_blank" rel="noreferrer" aria-label={t('managed.pool.sessionSettingsDocsAria', { provider: PROVIDER_LABELS[pid] })}>
                    {t('managed.pool.sessionSettingsDocs')} <span aria-hidden="true">↗</span>
                  </a>
                </div>
              </>
            )}
          </div>
        );
      })}
    </details>
  );
}
