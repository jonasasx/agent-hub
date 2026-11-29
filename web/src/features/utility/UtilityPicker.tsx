/**
 * The compact choice of the utility model: the provider (a row with its mark and label, the same for every provider) and the
 * model of its list. Nothing is chosen until the user chooses: no provider is marked, the model waits for the provider; after the
 * provider the first model of its list stands and the note about the limit appears. A provider whose machines reported no list
 * takes the model typed by the user (the hub accepts any then). Shared by «Настройки → Сессии» and the question at the first utility turn.
 */
import { useId } from 'react';
import { useT } from '../../i18n';
import type { Provider, UtilityOption } from '../../api/types';
import { ProviderIcon } from '../chat/ProviderIcon';

export interface UtilityChoice {
  provider: Provider | null;
  model: string;
}

/** The choice a picker starts with: the stored one when its provider is among the options, else nothing. */
export function initialChoice(options: UtilityOption[], stored?: { provider: Provider | null; model: string | null }): UtilityChoice {
  const own = stored?.provider ? options.find(o => o.provider === stored.provider) : undefined;
  if (own && stored?.model) return { provider: own.provider, model: stored.model };
  return { provider: null, model: '' };
}

export function UtilityPicker({ options, choice, onChange }: { options: UtilityOption[]; choice: UtilityChoice; onChange: (next: UtilityChoice) => void }) {
  const t = useT();
  const id = useId();
  const option = options.find(o => o.provider === choice.provider);
  const models = option?.models ?? [];
  return (
    <div className="utility-picker">
      <div className="field">
        <span className="lbl" id={`${id}-p`}>
          {t('settings.utility.provider')}
        </span>
        <div className="lang-list" role="radiogroup" aria-labelledby={`${id}-p`}>
          {options.map(o => (
            <label key={o.provider} className={`lang-opt${o.provider === choice.provider ? ' on' : ''}`}>
              <input type="radio" name={`${id}-provider`} checked={o.provider === choice.provider} onChange={() => onChange({ provider: o.provider, model: o.models[0]?.value ?? '' })} />
              <span aria-hidden="true" className="utility-mark">
                <ProviderIcon provider={o.provider} size={16} />
              </span>
              <span>{o.label}</span>
            </label>
          ))}
        </div>
      </div>
      <div className="field">
        <label htmlFor={`${id}-m`}>{t('settings.utility.model')}</label>
        {!option ? (
          <select id={`${id}-m`} className="input" disabled value="">
            <option value="">{t('settings.utility.modelFirst')}</option>
          </select>
        ) : models.length ? (
          <select id={`${id}-m`} className="input" value={choice.model} onChange={e => onChange({ ...choice, model: e.target.value })}>
            {!models.some(m => m.value === choice.model) && choice.model && <option value={choice.model}>{choice.model}</option>}
            {models.map(m => (
              <option key={m.value} value={m.value}>
                {m.displayName}
              </option>
            ))}
          </select>
        ) : (
          <>
            <input id={`${id}-m`} className="input" value={choice.model} maxLength={200} aria-describedby={`${id}-h`} onChange={e => onChange({ ...choice, model: e.target.value })} />
            <span className="hint" id={`${id}-h`}>
              {t('settings.utility.modelTyped')}
            </span>
          </>
        )}
      </div>
      {option && (
        <p className="utility-cost">
          <span aria-hidden="true">ⓘ </span>
          {t('settings.utility.cost')}
        </p>
      )}
    </div>
  );
}
