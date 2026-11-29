/**
 * Device-code sign-in of subscriptions and the provider rows of «Настройки → Машины» (change provider-parity, design D3, D12;
 * provider-unification 4.4). A subscription of a provider with a device-code sign-in is done on a machine through the hub:
 * `CodexLoginFlow` (used on «Подписки» to add a subscription or to sign in again) shows the link and the one-time code and waits
 * for the WS provider.login that carries the subscription id; «Отмена» cancels it on the machine. `ProviderRow` on «Машины» is
 * one row of one kind for every provider of the machine's registry, its state and actions follow the kind of the sign-in.
 * API: POST /api/subscriptions/codex-login, DELETE /api/runners/:id/providers/:p/login/:loginId.
 */
import { useEffect, useState, type ReactNode } from 'react';
import { ApiError, api } from '../../api/client';
import {
  DEVICE_SUBSCRIPTION_PROVIDER,
  PROVIDER_LABELS,
  providerLaunchBlock,
  type DeviceLoginProvider,
  type Provider,
  type ProviderLoginStartView,
  type RunnerProviderView,
  type RunnerView,
} from '../../api/types';
import { t, useT } from '../../i18n';
import { useStore } from '../../store';
import { loadSubscriptions } from '../subscriptions/actions';
import { hasActive } from '../subscriptions/model';
import { loginKind, needsMachineLogin, providerCan, runnerProvider } from '../providers/providers';
import { ProviderIcon } from '../chat/ProviderIcon';
import { openSettings } from '../settings/Settings';

type LoginEnd = { runnerId: string; provider: DeviceLoginProvider; loginId: string; ok: boolean; error?: string; subscriptionId?: string };
const listeners = new Set<(e: LoginEnd) => void>();

/** WS provider.login (workspace/actions.ts): the end of a sign-in, to the open flows. */
export function providerLoginArrived(e: LoginEnd): void {
  for (const l of listeners) l(e);
  if (e.ok && e.subscriptionId) void loadSubscriptions();
}

/** Online machines that can sign a subscription of the device-code provider in (the capability `deviceLogin`). */
export function deviceLoginRunners(runners: RunnerView[]): RunnerView[] {
  return runners.filter(r => r.online && providerCan(r, DEVICE_SUBSCRIPTION_PROVIDER, 'deviceLogin'));
}

export function loginError(err: unknown): string {
  if (err instanceof ApiError) {
    if (err.code === 'name_taken') return t('machines.login.nameTaken');
    if (err.code === 'runner_offline') return t('machines.login.runnerOffline');
    if (err.code === 'agent_outdated') return t('machines.login.agentOutdated');
    if (err.code === 'subscriptions_disabled') return t('machines.login.storageOff');
    if (err.serverMessage) return err.serverMessage;
  }
  return t('machines.login.notStarted');
}

/**
 * The sign-in of one Codex subscription: `name` creates a new one, `subscriptionId` replaces the sign-in of an
 * existing one. `onStart` lets the caller check the name before anything leaves.
 */
export function CodexLoginFlow({ name, subscriptionId, label, onStart, onEnd }: { name?: string; subscriptionId?: string; label: string; onStart?: () => boolean; onEnd?: (ok: boolean) => void }) {
  const tr = useT();
  const runners = deviceLoginRunners(useStore(s => s.runners));
  const [runnerId, setRunnerId] = useState('');
  const [flow, setFlow] = useState<{ view: ProviderLoginStartView; runnerId: string } | null>(null);
  const [busy, setBusy] = useState(false);
  const [msg, setMsg] = useState<{ ok: boolean; text: string } | null>(null);
  const [copied, setCopied] = useState(false);
  const machine = runners.find(r => r.id === runnerId) ?? runners[0];

  useEffect(() => {
    const l = (e: LoginEnd) => {
      if (e.loginId !== flow?.view.loginId) return;
      setFlow(null);
      setMsg(e.ok ? { ok: true, text: t('machines.login.done') } : { ok: false, text: e.error ? t('machines.login.failedWith', { error: e.error }) : t('machines.login.failed') });
      onEnd?.(e.ok);
    };
    listeners.add(l);
    return () => void listeners.delete(l);
  }, [flow?.view.loginId, onEnd]);

  const start = async () => {
    if (!machine || (onStart && !onStart())) return;
    setBusy(true);
    setMsg(null);
    setCopied(false);
    try {
      const view = await api.codexLogin({ runnerId: machine.id, ...(subscriptionId ? { subscriptionId } : { name: (name ?? '').trim() }) });
      setFlow({ view, runnerId: machine.id });
    } catch (err) {
      setMsg({ ok: false, text: loginError(err) });
    } finally {
      setBusy(false);
    }
  };
  const cancel = async () => {
    const f = flow;
    setFlow(null);
    if (f) await api.providerLoginCancel(f.runnerId, DEVICE_SUBSCRIPTION_PROVIDER, f.view.loginId).catch(() => undefined);
  };

  if (runners.length === 0) return <p className="hint">{tr('machines.login.noRunner')}</p>;
  return (
    <div className="prov-login">
      {!flow && (
        <div className="subs-edit-row">
          {runners.length > 1 && (
            <select className="input" aria-label={tr('machines.login.machineLabel')} value={machine?.id ?? ''} onChange={e => setRunnerId(e.target.value)}>
              {runners.map(r => (
                <option key={r.id} value={r.id}>
                  {r.name}
                </option>
              ))}
            </select>
          )}
          <button type="button" className="btn primary" disabled={busy} onClick={() => void start()}>
            {busy ? tr('machines.login.requesting') : label}
          </button>
        </div>
      )}
      {flow && (
        <div className="prov-flow" role="status">
          <span>
            {tr('machines.login.flowBefore')}{' '}
            <a href={flow.view.verificationUrl} target="_blank" rel="noreferrer">
              {flow.view.verificationUrl}
            </a>{' '}
            {tr('machines.login.flowAfter')}
          </span>
          <span className="prov-code">
            <code>{flow.view.userCode}</code>
            <button
              type="button"
              className="btn ghost"
              onClick={() => {
                void navigator.clipboard?.writeText(flow.view.userCode).then(() => setCopied(true));
              }}
            >
              {copied ? tr('machines.login.copied') : tr('machines.login.copy')}
            </button>
          </span>
          <span className="hint">
            <span className="spinner" aria-hidden="true" />{' '}
            {(() => {
              const waitingOn = runners.find(r => r.id === flow.runnerId)?.name;
              return waitingOn ? tr('machines.login.waiting', { name: waitingOn }) : tr('machines.login.waitingFallback');
            })()}
          </span>
          <span>
            <button type="button" className="btn ghost" onClick={() => void cancel()}>
              {tr('machines.login.cancel')}
            </button>
          </span>
        </div>
      )}
      {msg && (
        <span className={msg.ok ? 'hint' : 'field-error'} role={msg.ok ? 'status' : 'alert'}>
          {msg.text}
        </span>
      )}
    </div>
  );
}

/**
 * One provider on «Машины» (provider-unification 4.4): every provider of the registry has a row of one shape — the mark and the
 * label, the version, the state, a note, an action. The state and the action follow the kind of the sign-in: `machine-login` —
 * the account of the machine (its command is in the banner under the facts), `device-code` — the sign-in is a subscription
 * (a link to «Подписки»), `endpoint` — the reachability of the endpoint of the machine, no sign-in. A provider the machine does
 * not report has the same row with «не установлен» in the slot of the state.
 */
export function ProviderRow({ r, provider }: { r: RunnerView; provider: Provider }) {
  const tr = useT();
  const record = runnerProvider(r, provider);
  const kind = loginKind(provider);
  const subsActive = useStore(st => hasActive(st.subs, provider));
  const account = record?.account ? [record.account.email, record.account.plan].filter(Boolean).join(' · ') : '';
  // the badge is always there: a state the machine did not report or did not check says so
  let state: ReactNode = <span className="tag mute">{tr('settings.machines.loginUnchecked')}</span>;
  let note: ReactNode = null;
  let action: ReactNode = null;
  if (!record && kind !== 'machine-login') {
    state = <span className="tag mute">{tr('newSession.provider.missing')}</span>;
  } else if (record && kind === 'endpoint') {
    const ok = record.login === 'ok';
    state = ok ? <span className="tag ok">{tr('machines.endpoint.ok')}</span> : <span className="tag bad">{tr('machines.endpoint.down')}</span>;
    note = <span className="mc-note">{ok ? tr('machines.endpoint.hint') : `${tr('machines.endpoint.hint')}. ${tr('machines.endpoint.fix')}`}</span>;
  } else if (record) {
    if (record.login === 'ok') state = <span className="tag ok">{tr('settings.machines.loginOk')}</span>;
    else if (needsMachineLogin(r, provider) || (kind === 'device-code' && (record.login === 'missing' || record.login === 'rejected')))
      state = (
        <span className={subsActive ? 'tag warn' : 'tag bad'}>
          {tr(subsActive && providerLaunchBlock(provider, record, true) === null ? 'settings.machines.loginNoSubs' : 'settings.machines.loginNo')}
        </span>
      );
    if (account) note = <span className="mc-note">{account}</span>;
    if (kind === 'device-code')
      action = (
        <button type="button" className="mc-link" onClick={() => openSettings('subscriptions')}>
          {tr('machines.row.signIn')}
        </button>
      );
  }
  return (
    <div className="prov-row" data-provider={provider}>
      <dt>
        <ProviderIcon provider={provider} size={16} decorative /> {PROVIDER_LABELS[provider]}
      </dt>
      <dd className="ag">
        <span className="mc-ver">{record?.version ? <span className="num">{record.version}</span> : null}</span>
        <span className="mc-state">{state}</span>
        {(note || action) && (
          <span className="mc-extra">
            {note}
            {action}
          </span>
        )}
      </dd>
    </div>
  );
}

/** The records of the registry that are not signed in with the account of the machine and need it: the banner of `MachinesPage` names them. */
export function providersNeedingLogin(r: RunnerView): RunnerProviderView[] {
  return (r.providerRegistry ?? []).filter(p => needsMachineLogin(r, p.id));
}
