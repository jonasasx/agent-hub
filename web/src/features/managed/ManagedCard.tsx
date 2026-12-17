/**
 * The card of the managed machine of the user on «Настройки → Машины» (change compute-providers; Requirements «Личная машина пользователя в
 * списке машин», «Причины бодрствования видны», «Обновление версии машины», «Клон домашнего репозитория», «Деактивация пользователя»): the
 * state of the machine, what keeps it awake with «Усыпить машину» in the same line, the agent and its providers in three columns (a provider
 * the agent does not have yet comes with the next update by the hub — one line, not a row per provider), the failure of the home repository
 * and the date the disk is deleted with its reason. Actions: «Новая сессия», «Терминал». A managed machine has no «Переименовать»,
 * «Переподключить», «Отключить», no folder picker and no import of local MCP configs: the hub owns it. The common hint is on the page, once.
 */
import { PROVIDER_LABELS, PROVIDERS } from '../../api/types';
import { fmt, useT } from '../../i18n';
import { ProviderRow } from '../machines/ProviderLogin';
import { loginKind, runnerProvider } from '../providers/providers';
import { leaveSettingsInPlace, openSettings } from '../settings/Settings';
import { openDraft, openTerminalTab } from '../workspace/actions';
import { canWake, launchBlockedText, machineUp, phaseDot, phaseText, terminalOffered, type ManagedRunner } from './model';
import { requestMachineSleep } from './sleep';
import { WakeReasons } from './WakeReasons';

export function ManagedCard({ r }: { r: ManagedRunner }) {
  const t = useT();
  const m = r.managed;
  const dot = phaseDot(r);
  const up = machineUp(r);
  // a provider that signs in with the account of the machine is never «not installed» (as ProviderRow)
  const has = (p: (typeof PROVIDERS)[number]) => !!runnerProvider(r, p) || loginKind(p) === 'machine-login';
  const known = PROVIDERS.filter(has);
  const coming = PROVIDERS.filter(p => !has(p)).map(p => PROVIDER_LABELS[p]);
  const blocked = canWake(r) ? null : (launchBlockedText(m) ?? phaseText(r));
  const sleepBtn = up ? (
    <button type="button" className="btn" onClick={() => void requestMachineSleep(r.id, r.name)}>
      {t('managed.menu.sleep')}
    </button>
  ) : null;
  return (
    <li className="mcard mg-card" aria-label={r.name} data-runner={r.id} tabIndex={-1}>
      <div className="mc-head">
        <span className={`dot ${dot}`} aria-hidden="true" />
        <h3 className="mc-name">{r.name}</h3>
        <span className="tag">{t('managed.badge')}</span>
        <span className="mc-status">{phaseText(r)}</span>
      </div>
      <WakeReasons m={m} action={sleepBtn} />
      <dl className="mc-facts">
        <div>
          <dt>{t('settings.machines.factSystem')}</dt>
          <dd>{r.os ?? '—'}</dd>
        </div>
        <div>
          <dt>{t('settings.machines.factAgent')}</dt>
          <dd className="ag">
            <span className="mc-ver">{r.agentVersion ? <span className="num">{r.agentVersion}</span> : '—'}</span>
            {m.updateTo && m.updateTo !== m.updateFailedTo && <span className="tag warn">{t('managed.updateTo', { version: m.updateTo })}</span>}
          </dd>
        </div>
        <div>
          <dt>{t('settings.machines.factActivity')}</dt>
          <dd>{r.lastSeenAt ? fmt.when(r.lastSeenAt) : t('machines.tip.neverConnected')}</dd>
        </div>
      </dl>
      {!!r.agentVersion && known.length > 0 && (
        <dl className="mc-facts mg-provs">
          {known.map(p => (
            <ProviderRow key={p} r={r} provider={p} />
          ))}
        </dl>
      )}
      {!!r.agentVersion && coming.length > 0 && (
        <p className="hint mg-prov-auto">
          {m.updateTo ? t('managed.providersAt', { providers: coming.join(', '), version: m.updateTo }) : t('managed.providersAuto', { providers: coming.join(', ') })}
        </p>
      )}
      {/* the hub recreated the machine for a build, the machine came back on its old one: the hub does not retry this build */}
      {m.updateFailedTo && (
        <div className="banner warn inline-warn" role="status">
          <div className="b-text">{t('managed.updateFailedTo', { version: m.updateFailedTo })}</div>
        </div>
      )}
      {m.homeRepoError && (
        <div className="banner warn inline-warn" role="status">
          <div className="b-text">
            <b>{t('managed.homeRepoFailed', { reason: m.homeRepoError })}</b>{' '}
            <button type="button" className="linkish" onClick={() => openSettings('git')}>
              {t('managed.openGit')}
            </button>
          </div>
        </div>
      )}
      {m.diskDeleteAfter && (
        <div className="banner warn inline-warn" role="status">
          <div className="b-text">
            <b>{t('managed.diskDeleteAfter', { date: fmt.when(m.diskDeleteAfter) })}</b> {t('managed.diskDeleteWhy')}
          </div>
        </div>
      )}
      <div className="mc-actions">
        <button
          type="button"
          className="btn primary"
          disabled={!canWake(r)}
          aria-describedby={blocked ? `${r.id}-blocked` : undefined}
          onClick={() => {
            leaveSettingsInPlace();
            openDraft(r.id);
          }}
        >
          {t('machines.menu.new')}
        </button>
        {terminalOffered(r) && (
          <button
            type="button"
            className="btn"
            onClick={() => {
              leaveSettingsInPlace();
              openTerminalTab(r.id);
            }}
          >
            {t('managed.menu.terminal')}
          </button>
        )}
      </div>
      {/* re-review N11, N14: a disabled «Новая сессия» says why */}
      {blocked && (
        <p className="hint mg-blocked" id={`${r.id}-blocked`}>
          {blocked}
        </p>
      )}
    </li>
  );
}
