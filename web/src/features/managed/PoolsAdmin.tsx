/**
 * Pools of managed machines on «Настройки → Машины» for the administrator (Requirements «Провайдеры управляемых машин и модули», «Площадка
 * управляемых машин», «Личная машина пользователя в списке машин» — the machines of every user, «Деактивация пользователя»): the list of
 * pools with their status, «Подключить площадку» (only while a provider is loaded), «Изменить», «Приостановить выдачу машин»/«Возобновить
 * выдачу машин» (the spec's «Отключить»/«Включить»), «Удалить» set apart and confirmed (409 `pool_has_machines`) and the machines of a pool with
 * «Усыпить машину» and, in «⋯», «Удалить машину и диск»: the confirmation asks for the e-mail of the owner (UI review 1; a busy machine — 409
 * `machine_busy` with its reasons and «Всё равно удалить», `?force=true`). Inline confirmations are groups with a live region, not alert dialogs.
 * API: GET /api/managed/providers, GET/PATCH/DELETE /api/managed/pools…, GET /api/managed/pools/:id/machines, DELETE /api/managed/machines/:id.
 */
import { useCallback, useEffect, useId, useState } from 'react';
import { ApiError } from '../../api/client';
import type { ManagedPoolMachineView, ManagedPoolView, ManagedProviderView, WakeReason } from '../../api/types';
import { fmt, useT } from '../../i18n';
import { useStore } from '../../store';
import { busyReasons, errorText, managedApi } from './managedApi';
import { machinePhaseText } from './model';
import { PoolWizard } from './PoolWizard';
import { requestMachineSleep } from './sleep';
import { ReasonList } from './WakeReasons';
import { menuKeys, usePopupMenu } from '../toolwindows/useFlipMenu';

type Load = { kind: 'loading' } | { kind: 'error' } | { kind: 'ok'; providers: ManagedProviderView[]; pools: ManagedPoolView[] };

function statusTag(p: ManagedPoolView, t: ReturnType<typeof useT>): { text: string; cls: string } {
  switch (p.status) {
    case 'ok':
      return { text: t('managed.pool.status.ok'), cls: 'ok' };
    case 'disabled':
      return { text: t('managed.pool.status.disabled'), cls: '' };
    case 'provider_missing':
      return { text: t('managed.pool.status.providerMissing'), cls: 'bad' };
    default:
      return { text: t('managed.pool.status.error'), cls: 'bad' };
  }
}

export function PoolsAdmin() {
  const t = useT();
  const [load, setLoad] = useState<Load>({ kind: 'loading' });
  const [editing, setEditing] = useState<ManagedPoolView | 'new' | null>(null);
  const fetchAll = useCallback(() => {
    Promise.all([managedApi.providers(), managedApi.pools()])
      .then(([pr, po]) => setLoad({ kind: 'ok', providers: pr.providers, pools: po.pools }))
      .catch(() => setLoad({ kind: 'error' }));
  }, []);
  useEffect(fetchAll, [fetchAll]);
  if (load.kind === 'loading') return null;
  if (load.kind === 'error')
    return (
      <section className="pools" aria-labelledby="set-pools">
        <h2 id="set-pools">{t('managed.pools.title')}</h2>
        <div className="err-box" role="alert">
          {t('managed.pools.loadError')}{' '}
          <button type="button" className="btn" onClick={fetchAll}>
            {t('settings.common.retry')}
          </button>
        </div>
      </section>
    );
  // spec: no providers — no «Подключить площадку»; pools of a provider that went away stay listed with their status
  if (!load.providers.length && !load.pools.length) return null;
  return (
    <section className="pools" aria-labelledby="set-pools">
      <div className="set-head">
        <h2 id="set-pools">{t('managed.pools.title')}</h2>
        {load.providers.length > 0 && (
          <button type="button" className="btn primary" onClick={() => setEditing('new')}>
            {t('managed.pools.add')}
          </button>
        )}
      </div>
      <p className="hint">{t('managed.pools.hint')}</p>
      {!load.pools.length && <p className="empty-note">{t('managed.pools.empty')}</p>}
      {load.pools.length > 0 && (
        <ul className="mcards">
          {load.pools.map(p => (
            <PoolCard key={p.id} pool={p} providers={load.providers} onEdit={() => setEditing(p)} onChanged={fetchAll} />
          ))}
        </ul>
      )}
      {editing && (
        <PoolWizard
          providers={load.providers}
          pool={editing === 'new' ? null : editing}
          onClose={() => setEditing(null)}
          onSaved={saved => {
            setEditing(null);
            useStore.getState().pushToast({ title: t('managed.pool.savedTitle'), text: saved.name, color: 'var(--ok)' });
            fetchAll();
          }}
        />
      )}
    </section>
  );
}

function PoolCard({ pool, providers, onEdit, onChanged }: { pool: ManagedPoolView; providers: ManagedProviderView[]; onEdit: () => void; onChanged: () => void }) {
  const t = useT();
  const id = useId();
  const [confirm, setConfirm] = useState(false);
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  const [open, setOpen] = useState(false);
  const st = statusTag(pool, t);
  const label = providers.find(p => p.id === pool.providerId)?.label ?? pool.providerId;
  const run = async (fn: () => Promise<unknown>, fail: string) => {
    setBusy(true);
    setErr(null);
    try {
      await fn();
      setConfirm(false);
      onChanged();
    } catch (e) {
      setConfirm(false);
      setErr(e instanceof ApiError && e.code === 'pool_has_machines' ? t('hub.managed.poolHasMachines') : errorText(e, fail));
    } finally {
      setBusy(false);
    }
  };
  const disabled = pool.status === 'disabled';
  return (
    <li className={`mcard${disabled ? ' disabled' : ''}`} aria-label={pool.name}>
      <div className="mc-head">
        <span className={`dot ${st.cls || 'off'}`} aria-hidden="true" />
        <h3 className="mc-name">{pool.name}</h3>
        <span className={`tag ${st.cls}`}>{st.text}</span>
      </div>
      {disabled && <p className="hint">{t('managed.pool.disabledHint')}</p>}
      {pool.statusReason && pool.status !== 'ok' && pool.status !== 'disabled' && (
        <div className="banner warn inline-warn" role="status">
          <div className="b-text">
            <b>{t('managed.pool.errorTitle')}</b> {pool.statusReason}
          </div>
        </div>
      )}
      <dl className="mc-facts">
        <div>
          <dt>{t('managed.pool.provider')}</dt>
          <dd>{label}</dd>
        </div>
        <div>
          <dt>{t('managed.pool.groups')}</dt>
          <dd>{pool.accessGroups.length ? pool.accessGroups.join(', ') : (pool.accessUsers ?? []).length ? '—' : t('managed.pool.everybody')}</dd>
        </div>
        {(pool.accessUsers ?? []).length > 0 && (
          <div>
            <dt>{t('managed.pool.users')}</dt>
            <dd>{pool.accessUsers!.join(', ')}</dd>
          </div>
        )}
        <div>
          <dt>{t('managed.pool.sleepAfter')}</dt>
          <dd>{t('managed.pool.minutes', { count: pool.sleepAfterMin })}</dd>
        </div>
        <div>
          <dt>{t('managed.pool.retention')}</dt>
          <dd>{t('managed.pool.days', { count: pool.diskRetentionDays })}</dd>
        </div>
        <div>
          <dt>{t('managed.pool.checkedAt')}</dt>
          <dd>{pool.checkedAt ? fmt.when(pool.checkedAt) : '—'}</dd>
        </div>
      </dl>
      {err && (
        <div className="err-box" role="alert">
          {err}
        </div>
      )}
      {confirm ? (
        <div
          className="banner warn inline-warn mg-confirm"
          role="group"
          aria-labelledby={`${id}-dq`}
          onKeyDown={e => {
            if (e.key !== 'Escape') return;
            e.stopPropagation();
            setConfirm(false);
          }}
        >
          <div className="b-text" aria-live="polite" id={`${id}-dq`}>
            <b>{t('managed.pool.deleteConfirm', { name: pool.name })}</b> {t('managed.pool.deleteBody')}
          </div>
          <button type="button" className="btn ghost" autoFocus onClick={() => setConfirm(false)}>
            {t('managed.cancel')}
          </button>
          <button type="button" className="btn danger" disabled={busy} onClick={() => void run(() => managedApi.deletePool(pool.id), t('managed.pool.deleteFailed'))}>
            {t('managed.pool.delete')}
          </button>
        </div>
      ) : (
        <div className="mc-actions">
          <button type="button" className="btn" onClick={onEdit}>
            {t('managed.pool.edit')}
          </button>
          <button
            type="button"
            className="btn"
            disabled={busy}
            aria-describedby={disabled ? undefined : `${id}-dh`}
            onClick={() => void run(() => managedApi.patchPool(pool.id, { disabled: !disabled }), t('managed.pool.saveFailed'))}
          >
            {disabled ? t('managed.pool.enable') : t('managed.pool.disable')}
          </button>
          <button type="button" className="btn" aria-expanded={open} onClick={() => setOpen(!open)}>
            {t('managed.pool.machines', { count: pool.machineCount })}
          </button>
          <button
            type="button"
            className="btn ghost danger-text mg-push"
            disabled={pool.machineCount > 0}
            aria-describedby={pool.machineCount > 0 ? `${id}-del` : undefined}
            onClick={() => setConfirm(true)}
          >
            {t('managed.pool.delete')}
          </button>
        </div>
      )}
      {/* design re-review 3: a pool with machines cannot be deleted (409 pool_has_machines) — the button says so before the click */}
      {!confirm && pool.machineCount > 0 && (
        <p className="hint" id={`${id}-del`}>
          {t('managed.pool.deleteBlocked')}{' '}
          <button type="button" className="linkish" aria-expanded={open} onClick={() => setOpen(true)}>
            {t('managed.pool.machines', { count: pool.machineCount })}
          </button>
        </p>
      )}
      {!confirm && !disabled && (
        <p className="hint" id={`${id}-dh`}>
          {t('managed.pool.disableHint')}
        </p>
      )}
      {open && <PoolMachines pool={pool} onChanged={onChanged} />}
    </li>
  );
}

/** «⋯» of a machine of the pool: the destructive action lives here, not in the row. */
function MachineMore({ owner, onDelete }: { owner: string; onDelete: () => void }) {
  const t = useT();
  const [open, setOpen] = useState(false);
  const { box, trigger, menu } = usePopupMenu(open, () => setOpen(false));
  return (
    <span ref={box} className="tw-pop">
      <button
        ref={trigger}
        type="button"
        className="btn ghost mg-more"
        aria-haspopup="menu"
        aria-expanded={open}
        aria-label={t('managed.pool.machineMenu', { owner })}
        title={t('managed.pool.machineMenu', { owner })}
        onClick={() => setOpen(!open)}
      >
        ⋯
      </button>
      {open && (
        <div ref={menu} className="tw-menu" role="menu" aria-label={t('managed.pool.machineMenu', { owner })} onKeyDown={menuKeys}>
          <button
            type="button"
            role="menuitem"
            className="mg-danger-item"
            onClick={() => {
              setOpen(false);
              onDelete();
            }}
          >
            {t('managed.pool.machineDelete')}
          </button>
        </div>
      )}
    </span>
  );
}

/** The last sign of life of a machine of the pool in the shared date format (re-review N10). */
function lastActivity(m: ManagedPoolMachineView): string {
  const at = m.lastSeenAt ?? m.stoppedAt ?? m.startedAt ?? null;
  return at ? fmt.when(at) : '—';
}

function PoolMachines({ pool, onChanged }: { pool: ManagedPoolView; onChanged: () => void }) {
  const t = useT();
  const id = useId();
  const [list, setList] = useState<ManagedPoolMachineView[] | null>(null);
  const [failed, setFailed] = useState(false);
  const [confirm, setConfirm] = useState<string | null>(null);
  const [typed, setTyped] = useState('');
  const [busy, setBusy] = useState<WakeReason[] | null>(null);
  const [deleting, setDeleting] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  const fetchList = useCallback(() => {
    managedApi
      .poolMachines(pool.id)
      .then(r => setList(r.machines))
      .catch(() => setFailed(true));
  }, [pool.id]);
  useEffect(fetchList, [fetchList]);
  if (failed)
    return (
      <div className="err-box" role="alert">
        {t('managed.pool.machinesError')}
      </div>
    );
  if (!list)
    return (
      <p className="hint" role="status">
        <span className="spinner" aria-hidden="true" /> {t('settings.common.loading')}
      </p>
    );
  if (!list.length) return <p className="hint">{t('managed.pool.noMachines')}</p>;
  const remove = async (m: ManagedPoolMachineView, force = false) => {
    setErr(null);
    setDeleting(true);
    try {
      await managedApi.deleteMachine(m.runnerId, force);
      setConfirm(null);
      setBusy(null);
      setTyped('');
      fetchList();
      onChanged();
    } catch (e) {
      const reasons = busyReasons(e);
      if (reasons && !force) setBusy(reasons);
      else setErr(errorText(e, t('managed.pool.machineDeleteFailed')));
    } finally {
      setDeleting(false);
    }
  };
  const cancel = () => {
    setConfirm(null);
    setBusy(null);
    setTyped('');
  };
  return (
    <div className="pool-machines">
      <ul className="pm-list" aria-label={t('managed.pool.machinesOf', { name: pool.name })}>
        {list.map(m => (
          <li key={m.runnerId} className="pm-row" aria-label={m.userEmail}>
            <span className="pm-owner">{m.userEmail}</span>
            <span className="pm-state">{machinePhaseText(m, m.phase === 'running')}</span>
            <span className="pm-ver">{m.agentVersion ? t('machines.tip.agent', { version: m.agentVersion }) : '—'}</span>
            <span className="pm-seen">{t('managed.pool.lastActivity', { time: lastActivity(m) })}</span>
            {confirm !== m.runnerId && (
              <span className="pm-actions">
                {m.phase === 'running' && (
                  <button type="button" className="btn" onClick={() => void requestMachineSleep(m.runnerId, m.userEmail).then(fetchList)}>
                    {t('managed.menu.sleep')}
                  </button>
                )}
                <MachineMore
                  owner={m.userEmail}
                  onDelete={() => {
                    setBusy(null);
                    setTyped('');
                    setConfirm(m.runnerId);
                  }}
                />
              </span>
            )}
            {m.diskDeleteAfter && (
              <span className="pm-disk">
                <span className="tag warn">{t('managed.diskDeleteAfter', { date: fmt.when(m.diskDeleteAfter) })}</span> <span className="hint">{t('managed.diskDeleteWhy')}</span>
              </span>
            )}
            {confirm === m.runnerId && (
              <div
                className="pm-confirm"
                role="group"
                aria-labelledby={`${id}-${m.runnerId}-q`}
                onKeyDown={e => {
                  if (e.key !== 'Escape') return;
                  e.stopPropagation();
                  cancel();
                }}
              >
                <p className="pm-q" id={`${id}-${m.runnerId}-q`} aria-live="polite">
                  {busy ? t('managed.pool.machineDeleteBusy') : t('managed.pool.machineDeleteConfirm', { owner: m.userEmail })}
                </p>
                {busy && busy.length > 0 && <ReasonList reasons={busy} />}
                <div className="field">
                  <label htmlFor={`${id}-${m.runnerId}-e`}>{t('managed.pool.machineDeleteType', { email: m.userEmail })}</label>
                  <input id={`${id}-${m.runnerId}-e`} className="input" autoComplete="off" spellCheck={false} autoFocus value={typed} onChange={e => setTyped(e.target.value)} />
                </div>
                <div className="mc-actions">
                  <button type="button" className="btn ghost" onClick={cancel}>
                    {t('managed.cancel')}
                  </button>
                  <button type="button" className="btn danger" disabled={deleting || typed.trim().toLowerCase() !== m.userEmail.toLowerCase()} onClick={() => void remove(m, busy !== null)}>
                    {busy ? t('managed.pool.machineDeleteForce') : t('managed.pool.machineDelete')}
                  </button>
                </div>
              </div>
            )}
          </li>
        ))}
      </ul>
      {err && (
        <div className="err-box" role="alert">
          {err}
        </div>
      )}
    </div>
  );
}
