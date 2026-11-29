/**
 * The question at the first utility turn (change provider-unification, 6.6): the hub answered 409 `utility_not_configured`, the
 * user chooses the provider and the model from the options of the answer. «Выбрать и продолжить» saves the choice and the asking
 * action is repeated (`withUtilityChoice`); «Отмена» changes nothing. One host for the title, the handoff form and the project line.
 */
import { useEffect, useId, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { ApiError } from '../../api/client';
import { useT } from '../../i18n';
import { useStore } from '../../store';
import { useDialog } from '../ui/a11y';
import { LinkedText } from './LinkedText';
import { LINK_MARK } from './linkMark';
import { initialChoice, UtilityPicker, type UtilityChoice } from './UtilityPicker';
import { finishUtilityAsk, openUtilitySettings, saveUtilityChoice, useUtilityAsk } from './utility';

export function UtilityChoiceHost() {
  const req = useUtilityAsk(s => s.req);
  if (!req) return null;
  return <Dialog key={req.options.map(o => o.provider).join()} />;
}

function Dialog() {
  const t = useT();
  const req = useUtilityAsk.getState().req!;
  const { options } = req;
  const [choice, setChoice] = useState<UtilityChoice>(() => initialChoice(options));
  const [busy, setBusy] = useState(false);
  // the saving is under way: cancel, Esc and a click on the scrim do nothing (the PUT goes through, the action must not be dropped)
  const busyRef = useRef(false);
  const [error, setError] = useState<string | null>(null);
  const dialog = useRef<HTMLDivElement>(null);
  const titleId = useId();
  const cancel = () => {
    if (!busyRef.current) finishUtilityAsk(false, req);
  };
  useDialog(dialog, cancel);
  // the focus starts on the marked provider, or on the dialog when nothing is marked (after the focus of the dialog itself)
  useEffect(() => {
    const radios = dialog.current?.querySelectorAll<HTMLInputElement>('input[type="radio"]');
    // nothing marked: the focus stays on the dialog itself, a ring on an unmarked radio would read as «chosen, but not marked»
    (Array.from(radios ?? []).find(r => r.checked) ?? dialog.current)?.focus({ preventScroll: true });
  }, []);
  const save = async () => {
    if (!choice.provider || !choice.model.trim()) return;
    busyRef.current = true;
    setBusy(true);
    setError(null);
    try {
      const saved = await saveUtilityChoice(choice.provider, choice.model.trim());
      useStore.getState().pushToast({
        title: t('settings.utility.title'),
        text: t('utility.chosenToast', { provider: options.find(o => o.provider === saved.provider)?.label ?? '', model: saved.model ?? '' }),
        color: 'var(--accent)',
      });
      finishUtilityAsk(true, req);
    } catch (err) {
      busyRef.current = false;
      setBusy(false);
      setError(err instanceof ApiError && err.serverMessage ? err.serverMessage : t('workspace.actions.hubNoAnswer'));
    }
  };
  return createPortal(
    <div className="scrim modal-top" onMouseDown={e => e.target === e.currentTarget && cancel()}>
      <div className="modal confirm-modal utility-modal" role="dialog" aria-modal="true" aria-labelledby={titleId} aria-describedby={`${titleId}-d`} ref={dialog} tabIndex={-1}>
        <div className="modal-head">
          <h2 id={titleId}>{t('utility.choose.title')}</h2>
          <p id={`${titleId}-d`}>
            {t('utility.choose.body')}{' '}
            <LinkedText
              text={t('utility.choose.later', { link: LINK_MARK })}
              label={t('utility.settingsLink')}
              onClick={() => {
                if (busyRef.current) return;
                finishUtilityAsk(false, req);
                openUtilitySettings();
              }}
            />
          </p>
        </div>
        <div className="modal-body">
          {options.length ? (
            <>
              <UtilityPicker options={options} choice={choice} onChange={setChoice} />
            </>
          ) : (
            <p className="hint" role="status">
              {t('utility.choose.empty')}{' '}
              <button
                type="button"
                className="linklike"
                onClick={() => {
                  if (busyRef.current) return;
                  finishUtilityAsk(false, req);
                  openUtilitySettings();
                }}
              >
                {t('utility.changeLink')}
              </button>
            </p>
          )}
          {error && (
            <p className="field-error" role="alert">
              {error}
            </p>
          )}
        </div>
        <div className="modal-foot">
          <button type="button" className="btn ghost" onClick={cancel}>
            {t('utility.choose.cancel')}
          </button>
          {options.length > 0 && (
            <button type="button" className="btn primary" disabled={busy || !choice.provider || !choice.model.trim()} onClick={() => void save()}>
              {t('utility.choose.confirm')}
            </button>
          )}
        </div>
      </div>
    </div>,
    document.body,
  );
}
