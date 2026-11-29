/**
 * The reason a utility turn did not run (change provider-unification, 6.6) with the way out: the choice in «Настройки → Сессии».
 * The handoff form and the project line show it; the title shows the same text in a toast. The hub never tries another provider
 * by itself, so the note only points to the setting.
 */
import { useEffect, useState } from 'react';
import { api } from '../../api/client';
import { PROVIDER_LABELS, UTILITY_NOT_CONFIGURED, UTILITY_UNAVAILABLE, type UtilityErrorCode, type UtilityUnavailableReason } from '../../api/types';
import { useT } from '../../i18n';
import { askUtilityChoice, openUtilitySettings, problemText, type UtilityProblem } from './utility';

/** «Служебная модель недоступна: …» and the link to the setting. */
export function UtilityProblemText({ problem, className, skipped }: { problem: UtilityProblem; className?: string; skipped?: boolean }) {
  const t = useT();
  const text = problemText(problem);
  return (
    <span className={className}>
      {skipped ? t('utility.project.skipped', { reason: text }) : text}{' '}
      <button type="button" className="linklike" onClick={openUtilitySettings}>
        {t('utility.changeLink')}
      </button>
    </span>
  );
}

/** The label of the provider the user chose as the utility one (the project line gets the reason without the provider). */
function useChosenProviderLabel(enabled: boolean): string | null {
  const [label, setLabel] = useState<string | null>(null);
  useEffect(() => {
    if (!enabled) return;
    let alive = true;
    api
      .getUtilityPreferences()
      .then(p => {
        if (alive && p.provider) setLabel(PROVIDER_LABELS[p.provider]);
      })
      .catch(() => undefined);
    return () => {
      alive = false;
    };
  }, [enabled]);
  return label;
}

/**
 * The note of the project line when the classifier was skipped because of the utility model (`projectSuggestion.utility`):
 * not chosen — «Выбрать» opens the same question as the title and the handoff (the classifier runs in the background, so the
 * choice is saved and the next message is classified); unavailable — the reason and the link to the setting.
 */
export function ProjectUtilityNote({ utility }: { utility: { code: UtilityErrorCode; reason?: UtilityUnavailableReason } }) {
  const t = useT();
  const label = useChosenProviderLabel(utility.code === UTILITY_UNAVAILABLE);
  if (utility.code === UTILITY_NOT_CONFIGURED) {
    return (
      <span className="evidence utility-note" role="status">
        {t('utility.project.skipped', { reason: t('utility.notConfigured') })}{' '}
        <button
          type="button"
          className="evidence-change"
          onClick={() =>
            void api.getUtilityPreferences().then(
              p => askUtilityChoice(p.options),
              () => undefined,
            )
          }
        >
          {t('utility.choose.link')}
        </button>
      </span>
    );
  }
  const problem: UtilityProblem = { code: UTILITY_UNAVAILABLE, reason: utility.reason ?? null, providerLabel: label, options: [] };
  return <UtilityProblemText className="evidence utility-note" problem={problem} skipped />;
}
