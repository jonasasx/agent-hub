/**
 * «Агент» of the new-session and handoff forms (change agent-providers, design D12): the providers of the registry. A provider the
 * machine cannot start (not there, its endpoint down, not signed in) is disabled with the reason; the rule is the hub's
 * (`providerLaunchBlock`), the capabilities and models come from the machine's record (`features/providers`).
 */
import { useT } from '../../i18n';
import { PROVIDER_LABELS, PROVIDERS, type Provider, type RunnerView } from '../../api/types';
import { providerSubline, providerUnavailable } from '../providers/providers';
import { useStore } from '../../store';
import { ProviderIcon } from '../chat/ProviderIcon';
import { sendsSubscription } from '../subscriptions/SubscriptionField';

export function ProviderField({ id, runner, value, onChange }: { id: string; runner: RunnerView | undefined; value: Provider; onChange: (p: Provider) => void }) {
  const t = useT();
  const subs = useStore(s => s.subs);
  return (
    <div className="field">
      <span className="lbl" id={`${id}-lbl`}>
        {t('newSession.provider.label')}
      </span>
      <div className="runner-opts" role="radiogroup" aria-labelledby={`${id}-lbl`}>
        {PROVIDERS.map(p => {
          const why = providerUnavailable(runner, p, sendsSubscription(subs, runner, p));
          return (
            <button
              key={p}
              type="button"
              role="radio"
              aria-checked={p === value}
              className={`seg-opt${p === value ? ' on' : ''}`}
              disabled={!!why}
              onClick={() => onChange(p)}
              title={why ?? undefined}
            >
              <b>
                <ProviderIcon provider={p} size={16} decorative /> {PROVIDER_LABELS[p]}
              </b>
              <span>{why ?? providerSubline(runner, p)}</span>
            </button>
          );
        })}
      </div>
    </div>
  );
}
