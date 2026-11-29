/**
 * «Служебная модель» in «Настройки → Сессии» (change provider-unification, 6.6): the provider and the model that name sessions,
 * write handoff drafts and detect projects. States: chosen / not chosen (nothing is marked) / nothing to choose from; when the hub
 * chose by itself (the only provider, the first model of its list) a warning card asks to check the model and the picker waits
 * under «Выбрать другую». One view for every provider.
 */
import { useEffect, useId, useState } from 'react';
import { PROVIDER_LABELS, PROVIDERS, type UtilityPreferences } from '../../api/types';
import { api, ApiError } from '../../api/client';
import { useLocale, useT } from '../../i18n';
import { useStore } from '../../store';
import { openSettings } from '../settings/Settings';
import { ProviderIcon } from '../chat/ProviderIcon';
import { LinkedText } from './LinkedText';
import { LINK_MARK } from './linkMark';
import { chosenAutomatically, knownModelName, markConfirmed, rememberNames, saveUtilityChoice } from './utility';
import { initialChoice, UtilityPicker, type UtilityChoice } from './UtilityPicker';

export function UtilityModelBlock() {
  const t = useT();
  const locale = useLocale(s => s.locale);
  const id = useId();
  const pushToast = useStore(s => s.pushToast);
  const [prefs, setPrefs] = useState<UtilityPreferences | null>(null);
  const [failed, setFailed] = useState(false);
  const [choice, setChoice] = useState<UtilityChoice>({ provider: null, model: '' });
  const [busy, setBusy] = useState(false);
  const [other, setOther] = useState(false);
  const [, bump] = useState(0);

  const apply = (p: UtilityPreferences) => {
    rememberNames(p.options);
    setPrefs(p);
    setChoice(initialChoice(p.options, p));
  };

  useEffect(() => {
    let alive = true;
    api
      .getUtilityPreferences()
      .then(p => {
        if (alive) apply(p);
      })
      .catch(() => {
        if (alive) setFailed(true);
      });
    return () => {
      alive = false;
    };
  }, []);

  const save = async () => {
    if (busy || !choice.provider || !choice.model.trim()) return;
    setBusy(true);
    try {
      apply(await saveUtilityChoice(choice.provider, choice.model.trim()));
      setOther(false);
    } catch (err) {
      const text = err instanceof ApiError && err.serverMessage ? err.serverMessage : t('workspace.actions.hubNoAnswer');
      pushToast({ title: t('settings.utility.saveFailedTitle'), text, color: 'var(--bad)' });
    } finally {
      setBusy(false);
    }
  };

  const keep = () => {
    if (!prefs?.provider || !prefs.model) return;
    markConfirmed(prefs.provider, prefs.model);
    bump(n => n + 1);
  };

  const current = prefs?.provider && prefs.model ? { provider: prefs.provider, model: prefs.model } : null;
  const modelName = (provider: NonNullable<typeof current>['provider'], model: string) =>
    prefs?.options.find(o => o.provider === provider)?.models.find(m => m.value === model)?.displayName ?? knownModelName(provider, model);
  const changed = !!current && (choice.provider !== current.provider || choice.model.trim() !== current.model);
  const auto = !!prefs && chosenAutomatically(prefs);
  const noOptions = !!prefs && prefs.options.length === 0;
  const providers = new Intl.ListFormat(locale, { type: 'disjunction' }).format(PROVIDERS.map(p => PROVIDER_LABELS[p]));

  return (
    <section aria-labelledby={`${id}-h`} className="utility-block">
      <div className="set-head">
        <h2 id={`${id}-h`}>{t('settings.utility.title')}</h2>
      </div>
      <p className="hint">{t('settings.utility.uses')}</p>
      {failed ? (
        <p className="hint">{t('settings.utility.loadFailed')}</p>
      ) : prefs ? (
        <>
          {noOptions ? (
            <>
              {current && (
                <p className="utility-current utility-warn" role="status">
                  <ProviderIcon provider={current.provider} size={16} decorative />
                  {t('settings.utility.stale', { provider: PROVIDER_LABELS[current.provider], model: modelName(current.provider, current.model), reason: t('settings.utility.staleReason') })}
                </p>
              )}
              <p className="utility-warn" role="status">
                <LinkedText text={t('settings.utility.none', { providers, link: LINK_MARK })} label={t('utility.machinesLink')} onClick={() => openSettings('machines')} />
              </p>
            </>
          ) : (
            <p className="utility-current" role="status">
              {current ? (
                <>
                  <ProviderIcon provider={current.provider} size={16} decorative />
                  {t('settings.utility.current', { provider: PROVIDER_LABELS[current.provider], model: modelName(current.provider, current.model) })}
                </>
              ) : (
                t('settings.utility.notChosen')
              )}
            </p>
          )}
          {auto && (
            <div className="utility-auto" role="note">
              <p>
                <span aria-hidden="true" className="utility-auto-icon">
                  ⚠
                </span>
                {t('settings.utility.auto', { provider: PROVIDER_LABELS[prefs.provider!], model: modelName(prefs.provider!, prefs.model!) })} <b>{t('settings.utility.autoCheck')}</b>{' '}
                {t('settings.utility.autoWhy')}
              </p>
              <div className="utility-auto-acts">
                <button type="button" className="btn primary" onClick={keep}>
                  {t('settings.utility.keep')}
                </button>
                {!other && (
                  <button type="button" className="btn" onClick={() => setOther(true)}>
                    {t('settings.utility.other')}
                  </button>
                )}
              </div>
            </div>
          )}
          {!noOptions && (!auto || other) && (
            <>
              <UtilityPicker options={prefs.options} choice={choice} onChange={setChoice} />
              <div className="utility-actions">
                <button type="button" className="btn primary" disabled={busy || !choice.provider || !choice.model.trim() || (!!current && !changed)} onClick={() => void save()}>
                  {t('settings.utility.save')}
                </button>
              </div>
            </>
          )}
        </>
      ) : null}
    </section>
  );
}
