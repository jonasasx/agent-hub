/**
 * «Настройки → Машины» (change `multi-user`).
 * Requirement (runner-enrollment): Экран «Машины» — name, OS, status («в сети» / «не в сети с …»), agent version with
 * «устарела», one row per provider of the machine (version, sign-in), last activity; «Переименовать», «Добавить машину», «Переподключить»,
 * «Отключить» with the uninstall command. Scenarios «Отключение машины», «Нет входа в Claude».
 * Requirement: macOS — the warning about the full disk access. Requirement: Самообновление агента — «обновление не удалось».
 * API: GET /api/runners, PATCH /api/runners/:id, POST /api/runners/:id/disable (D10).
 * Requirement (machine-mcp-onboarding): Повторный импорт со страницы машины — the MCP block: registry state, skipped
 * servers of the auto-import and «Импортировать MCP» (disabled for an agent without `mcp.import.v2`), change `mcp-hub-only`.
 * Change mcp-gateway-session-limits: the gateway limits of the machine (owner only; disabled for an agent without
 * `mcp.gateway.limits`), GET/PUT /api/mcp/registry/machines/:machineId/gateway-limits.
 */
import { useCallback, useEffect, useId, useState } from 'react';
import { ApiError, api } from '../../api/client';
import type { McpGatewayLimitsView, McpRegistryAgentStatus } from '../../api/mcpRegistryTypes';
import { PROVIDERS, PROVIDER_LABELS, type RunnerDetail, type RunnerView } from '../../api/types';
import { fmt, t, useT } from '../../i18n';
import { useStore } from '../../store';
import { MCP_GATEWAY_LIMIT_BOUNDS, MCP_GATEWAY_LIMITS_CAPABILITY, MCP_IMPORT_V2_CAPABILITY, type McpGatewayLimitsUpdate } from '@agent-hub/shared';
import { CommandBox, MacDiskWarning } from '../machines/EnrollModal';
import { machineLoginCommand, osFamily } from '../machines/machines';
import { useUnsavedInput } from '../update/unsaved';
import { ProviderRow, providersNeedingLogin } from '../machines/ProviderLogin';
import { McpImportDialog } from '../mcp/McpImportDialog';
import { hasActive } from '../subscriptions/model';
import { isManaged } from '../managed/model';
import { ManagedCard } from '../managed/ManagedCard';
import { PoolsAdmin } from '../managed/PoolsAdmin';

type Load = { kind: 'loading' } | { kind: 'error' } | { kind: 'ok'; runners: RunnerView[]; managed: RunnerView[]; agentVersion: string | null };

function statusLine(r: RunnerView): { text: string; cls: string } {
  if (r.state === 'disabled') return { text: t('settings.machines.statusDisabled'), cls: 'off' };
  if (r.state === 'pending') return { text: t('settings.machines.statusPending'), cls: 'warn' };
  if (r.online) return { text: t('machines.status.online'), cls: 'ok' };
  const seen = r.lastSeenAt ? fmt.when(r.lastSeenAt) : null;
  return { text: seen ? t('machines.tip.offlineSince', { since: seen }) : t('machines.status.offline'), cls: 'bad' };
}

function Rename({ r, onDone }: { r: RunnerView; onDone: (r: RunnerView | null) => void }) {
  const tr = useT();
  const id = useId();
  const [name, setName] = useState(r.name);
  const [err, setErr] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  useUnsavedInput(name !== r.name);
  const save = async (e: { preventDefault(): void }) => {
    e.preventDefault();
    const n = name.trim();
    if (!n) return setErr(tr('settings.machines.nameRequired'));
    if (n === r.name) return onDone(null);
    setBusy(true);
    try {
      onDone(await api.renameRunner(r.id, n));
    } catch (e2) {
      setErr(e2 instanceof ApiError && e2.code === 'name_taken' ? tr('settings.machines.nameTaken') : tr('settings.machines.saveFailed'));
    } finally {
      setBusy(false);
    }
  };
  return (
    <form className="rename" onSubmit={e => void save(e)}>
      <label className="sr-only" htmlFor={id}>
        {tr('settings.machines.renameLabel', { name: r.name })}
      </label>
      <input
        id={id}
        className="input"
        value={name}
        maxLength={64}
        autoFocus
        onChange={e => setName(e.target.value)}
        onKeyDown={e => e.key === 'Escape' && (e.stopPropagation(), onDone(null))}
        aria-invalid={!!err}
        aria-describedby={err ? `${id}-err` : undefined}
      />
      <button type="submit" className="btn primary" disabled={busy}>
        {tr('settings.machines.save')}
      </button>
      <button type="button" className="btn ghost" onClick={() => onDone(null)}>
        {tr('settings.machines.cancel')}
      </button>
      {err && (
        <span className="field-error" id={`${id}-err`} role="alert">
          {err}
        </span>
      )}
    </form>
  );
}

function MachineCard({
  r,
  agentVersion,
  mcp,
  onChange,
  onMcpImported,
}: {
  r: RunnerView;
  agentVersion: string | null;
  mcp: McpRegistryAgentStatus | undefined;
  onChange: (r: RunnerView) => void;
  onMcpImported: () => void;
}) {
  const tr = useT();
  // change machine-login-subscriptions: with an active subscription of the provider only sessions without one need the login
  const subs = useStore(st => st.subs);
  const [renaming, setRenaming] = useState(false);
  const [confirm, setConfirm] = useState(false);
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  const [disabled, setDisabled] = useState<RunnerDetail | null>(null);
  const st = statusLine(r);
  const isMac = osFamily(r.os) === 'macos';
  const off = r.state === 'disabled';
  const disable = async () => {
    setBusy(true);
    setErr(null);
    try {
      const d = await api.disableRunner(r.id);
      setDisabled(d);
      setConfirm(false);
      onChange(d);
    } catch {
      setErr(tr('settings.machines.disableFailed'));
    } finally {
      setBusy(false);
    }
  };
  const uninstall = disabled?.uninstallCommand;
  return (
    <li className={`mcard${off ? ' disabled' : ''}`} aria-label={r.name} data-runner={r.id} tabIndex={-1}>
      <div className="mc-head">
        <span className={`dot ${st.cls}`} aria-hidden="true" />
        {renaming ? (
          <Rename
            r={r}
            onDone={nr => {
              setRenaming(false);
              if (nr) onChange(nr);
            }}
          />
        ) : (
          <h3 className="mc-name">{r.name}</h3>
        )}
        <span className="mc-status">{st.text}</span>
      </div>
      <dl className="mc-facts">
        <div>
          <dt>{tr('settings.machines.factSystem')}</dt>
          <dd>{r.os ?? '—'}</dd>
        </div>
        <div>
          <dt>{tr('settings.machines.factAgent')}</dt>
          {/* UI review H2/M4: the version is its own flex item (the tags get a gap), numbers in the mono face of «.ver-line b» */}
          <dd className="ag">
            <span className="mc-ver">
              {r.agentVersion ? <span className="num">{r.agentVersion}</span> : '—'}
              {r.agentVersion && r.protocolVersion ? (
                <>
                  {` · ${tr('settings.machines.protocol')} `}
                  <span className="num">{r.protocolVersion}</span>
                </>
              ) : null}
            </span>
            {r.outdated && (
              <span className="tag warn" title={agentVersion ? tr('settings.machines.currentVersion', { version: agentVersion }) : undefined}>
                {tr('settings.machines.outdated')}
              </span>
            )}
            {r.update?.status === 'failed' && <span className="tag bad">{tr('settings.machines.updateFailed')}</span>}
            {r.update && r.update.status !== 'failed' && <span className="tag">{tr('settings.machines.updatingTo', { version: r.update.version })}</span>}
          </dd>
        </div>
        {/* provider-unification 4.4: one row of one kind per provider of the machine's registry */}
        {!off && r.state !== 'pending' && PROVIDERS.map(p => <ProviderRow key={p} r={r} provider={p} />)}
        <div>
          <dt>{tr('settings.machines.factActivity')}</dt>
          <dd>{r.lastSeenAt ? fmt.when(r.lastSeenAt) : tr('machines.tip.neverConnected')}</dd>
        </div>
      </dl>
      {!off &&
        providersNeedingLogin(r).map(p => {
          const subsActive = hasActive(subs, p.id);
          return (
            <div key={p.id} className="banner warn inline-warn" role="status">
              <div className="b-text">
                <b>{tr('machines.enroll.noLoginTitle', { provider: PROVIDER_LABELS[p.id] })}</b> {tr(subsActive ? 'settings.machines.noLoginBodySubs' : 'settings.machines.noLoginBody')}
                <CommandBox command={machineLoginCommand(r.os)} label={tr('settings.machines.loginCmdLabel', { provider: PROVIDER_LABELS[p.id], name: r.name })} />
              </div>
            </div>
          );
        })}
      {!off && isMac && r.protectedDirsOk === false && <MacDiskWarning />}
      {!off && r.runsAsRoot === true && (
        <div className="banner warn inline-warn" role="status">
          <div className="b-text">
            <b>{tr('settings.machines.rootTitle')}</b> {tr('settings.machines.rootBody')}
          </div>
        </div>
      )}
      {off && !uninstall && <p className="hint">{tr('settings.machines.offNote')}</p>}
      {uninstall && (
        <div className="banner inline-warn" role="status">
          <div className="b-text">
            <b>{tr('settings.machines.uninstallTitle')}</b> {tr('settings.machines.uninstallBody')}
            <CommandBox command={osFamily(r.os) === 'windows' ? uninstall.windows : uninstall.unix} label={tr('settings.machines.uninstallLabel', { name: r.name })} />
            <span className="hint">{tr('settings.machines.uninstallNote')}</span>
          </div>
        </div>
      )}
      {confirm && (
        <div
          className="banner warn inline-warn"
          role="alertdialog"
          aria-label={tr('settings.machines.confirmLabel', { name: r.name })}
          onKeyDown={e => e.key === 'Escape' && (e.stopPropagation(), setConfirm(false))}
        >
          <div className="b-text">
            <b>{tr('settings.machines.confirmLabel', { name: r.name })}</b> {tr('settings.machines.confirmBody')}
          </div>
          <button type="button" className="btn ghost" autoFocus onClick={() => setConfirm(false)}>
            {tr('settings.machines.cancel')}
          </button>
          <button type="button" className="btn danger" disabled={busy} onClick={() => void disable()}>
            {busy ? tr('settings.machines.disabling') : tr('settings.machines.disable')}
          </button>
        </div>
      )}
      {err && (
        <div className="err-box" role="alert">
          {err}
        </div>
      )}
      {!off && !renaming && !confirm && (
        <div className="mc-actions">
          {r.state === 'pending' ? (
            <button type="button" className="btn primary" onClick={() => useStore.setState({ modal: { type: 'enroll', runnerId: r.id } })}>
              {tr('settings.machines.showCommand')}
            </button>
          ) : (
            <button type="button" className="btn" onClick={() => useStore.setState({ modal: { type: 'enroll', runnerId: r.id } })}>
              {tr('settings.machines.reconnect')}
            </button>
          )}
          <button type="button" className="btn" onClick={() => setRenaming(true)}>
            {tr('settings.machines.rename')}
          </button>
          <button type="button" className="btn ghost danger-text" onClick={() => setConfirm(true)}>
            {tr('settings.machines.disable')}
          </button>
        </div>
      )}
      {/* UI review M5: the MCP block after the machine's own buttons, in a box of its own */}
      {!off && r.state !== 'pending' && mcp && <MachineMcp r={r} mcp={mcp} onImported={onMcpImported} />}
    </li>
  );
}

function MachineMcp({ r, mcp, onImported }: { r: RunnerView; mcp: McpRegistryAgentStatus | undefined; onImported: () => void }) {
  const tr = useT();
  const [open, setOpen] = useState(false);
  const supported = !!mcp?.capabilities.includes(MCP_IMPORT_V2_CAPABILITY);
  const pending = mcp?.importState === 'auto-pending';
  const skipped = mcp?.importReport?.skipped ?? [];
  const reason = !supported ? tr('settings.machines.mcp.needsUpdate') : !r.online ? tr('settings.machines.mcp.offline') : null;
  return (
    <div className="mc-mcp" data-testid="machine-mcp">
      <div className="mc-mcp-head">
        <b>{tr('settings.machines.mcp.title')}</b>
        <span className={`pill ${pending ? 'warn' : 'ok'}`}>{pending ? tr('settings.machines.mcp.pending') : tr('settings.machines.mcp.done')}</span>
        <button type="button" className="btn" disabled={!!reason} title={reason ?? undefined} onClick={() => setOpen(true)}>
          {tr('settings.machines.mcp.import')}
        </button>
      </div>
      {reason && <span className="hint">{reason}</span>}
      {skipped.length > 0 && <span className="hint">{tr('settings.machines.mcp.skipped', { count: skipped.length, names: skipped.join(', ') })}</span>}
      {open && <McpImportDialog machineId={r.id} machineName={r.name} onClose={() => setOpen(false)} onImported={() => onImported()} />}
      <MachineGatewayLimits r={r} supported={!!mcp?.capabilities.includes(MCP_GATEWAY_LIMITS_CAPABILITY)} />
    </div>
  );
}

type LimitKey = keyof typeof MCP_GATEWAY_LIMIT_BOUNDS;
const LIMIT_FIELDS: Array<{ key: LimitKey; label: 'perServer' | 'total' | 'idle'; scale: number }> = [
  { key: 'maxPerServerSessions', label: 'perServer', scale: 1 },
  { key: 'maxProcesses', label: 'total', scale: 1 },
  // the idle time is entered in seconds, the hub stores milliseconds
  { key: 'idleMs', label: 'idle', scale: 1000 },
];

/** Change mcp-gateway-session-limits: an empty field is the agent default; lowering a limit keeps the running processes. */
function MachineGatewayLimits({ r, supported }: { r: RunnerView; supported: boolean }) {
  const tr = useT();
  const id = useId();
  const pushToast = useStore(s => s.pushToast);
  const [view, setView] = useState<McpGatewayLimitsView | null>(null);
  const [values, setValues] = useState<Record<LimitKey, string>>({ maxPerServerSessions: '', maxProcesses: '', idleMs: '' });
  const [errors, setErrors] = useState<Partial<Record<LimitKey, string>>>({});
  const [busy, setBusy] = useState(false);
  const [saveError, setSaveError] = useState<string | null>(null);
  const fill = (next: McpGatewayLimitsView) => {
    setView(next);
    const text = (key: LimitKey, scale: number) => (next.limits[key] === undefined ? '' : String(next.limits[key] / scale));
    setValues({ maxPerServerSessions: text('maxPerServerSessions', 1), maxProcesses: text('maxProcesses', 1), idleMs: text('idleMs', 1000) });
  };
  useEffect(() => {
    api
      .mcpGatewayLimits(r.id)
      .then(fill)
      .catch(() => setView(null));
  }, [r.id]);
  if (!view) return null;
  const disabled = !supported || busy;
  const save = async (e: { preventDefault(): void }) => {
    e.preventDefault();
    const body: McpGatewayLimitsUpdate = { maxPerServerSessions: null, maxProcesses: null, idleMs: null };
    const found: Partial<Record<LimitKey, string>> = {};
    for (const field of LIMIT_FIELDS) {
      const raw = values[field.key].trim();
      if (!raw) continue;
      const bounds = MCP_GATEWAY_LIMIT_BOUNDS[field.key];
      const value = Number(raw) * field.scale;
      if (!Number.isInteger(value) || value < bounds.min || value > bounds.max) {
        found[field.key] = tr('settings.machines.limits.invalid', { min: bounds.min / field.scale, max: bounds.max / field.scale });
        continue;
      }
      body[field.key] = value;
    }
    setErrors(found);
    if (Object.keys(found).length) return;
    setBusy(true);
    setSaveError(null);
    try {
      fill(await api.mcpSetGatewayLimits(r.id, body));
      pushToast({ title: tr('settings.machines.limits.saved'), text: r.name });
    } catch (e2) {
      setSaveError(e2 instanceof ApiError && e2.serverMessage ? e2.serverMessage : tr('settings.machines.saveFailed'));
    } finally {
      setBusy(false);
    }
  };
  return (
    <form className="mc-limits" data-testid="machine-gateway-limits" noValidate onSubmit={e => void save(e)}>
      <b>{tr('settings.machines.limits.title')}</b>
      {LIMIT_FIELDS.map(field => {
        const bounds = MCP_GATEWAY_LIMIT_BOUNDS[field.key];
        const fieldId = `${id}-${field.key}`;
        const error = errors[field.key];
        return (
          <div key={field.key} className="mc-limit">
            <label htmlFor={fieldId}>{tr(`settings.machines.limits.${field.label}`)}</label>
            <input
              id={fieldId}
              className="input"
              type="number"
              inputMode="numeric"
              min={bounds.min / field.scale}
              max={bounds.max / field.scale}
              placeholder={String(view.defaults[field.key] / field.scale)}
              value={values[field.key]}
              disabled={disabled}
              onChange={e => setValues({ ...values, [field.key]: e.target.value })}
              aria-invalid={!!error}
              aria-describedby={`${fieldId}-hint`}
            />
            <span className={error ? 'field-error' : 'hint'} id={`${fieldId}-hint`} role={error ? 'alert' : undefined}>
              {error ?? tr('settings.machines.limits.default', { value: view.defaults[field.key] / field.scale, min: bounds.min / field.scale, max: bounds.max / field.scale })}
            </span>
          </div>
        );
      })}
      <span className="hint">{supported ? tr('settings.machines.limits.hint') : tr('settings.machines.limits.needsUpdate')}</span>
      {saveError && (
        <span className="field-error" role="alert">
          {saveError}
        </span>
      )}
      <div>
        <button type="submit" className="btn" disabled={disabled} title={supported ? undefined : tr('settings.machines.limits.needsUpdate')}>
          {tr('settings.machines.limits.save')}
        </button>
      </div>
    </form>
  );
}

export function MachinesPage() {
  const tr = useT();
  const [load, setLoad] = useState<Load>({ kind: 'loading' });
  // live statuses (runner.status / runner.enroll) of the panel's machines win over the loaded list
  const liveRunners = useStore(s => s.runners);
  const modalOpen = useStore(s => s.modal?.type === 'enroll');
  const [mcpAgents, setMcpAgents] = useState<McpRegistryAgentStatus[]>([]);
  const fetchList = useCallback(() => {
    api
      .runners()
      .then(r => setLoad({ kind: 'ok', runners: r.runners.filter(x => x.kind === 'machine'), managed: r.runners.filter(isManaged), agentVersion: r.agentVersion }))
      .catch(() => setLoad({ kind: 'error' }));
    // the MCP block is secondary: a failed registry status leaves the cards without it, not the page in error
    api
      .mcpRegistryStatus()
      .then(status => setMcpAgents(status.agents ?? []))
      .catch(() => setMcpAgents([]));
  }, []);
  // on open, and when the enrollment window closes: a machine added or reconnected there shows up
  useEffect(() => {
    if (!modalOpen) fetchList();
  }, [modalOpen, fetchList]);

  const update = (r: RunnerView) => {
    if (load.kind !== 'ok') return;
    setLoad({ ...load, runners: load.runners.map(x => (x.id === r.id ? { ...x, ...r } : x)) });
    if (r.state !== 'pending') useStore.getState().upsertRunner(r);
  };

  const list =
    load.kind === 'ok'
      ? load.runners.map(r => {
          const l = liveRunners.find(x => x.id === r.id);
          return l && r.state !== 'disabled' ? { ...r, ...l } : r;
        })
      : [];
  const active = list.filter(r => r.state !== 'disabled');
  const off = list.filter(r => r.state === 'disabled');
  // compute-providers: the managed machines of the user, live by runner.status / managed.machine
  const managed = (load.kind === 'ok' ? load.managed : []).map(r => liveRunners.find(x => x.id === r.id) ?? r).filter(isManaged);
  const isAdmin = useStore(s => s.auth.kind === 'signed_in' && s.auth.me.user.role === 'admin');

  return (
    <section aria-labelledby="set-machines">
      <div className="set-head">
        <h2 id="set-machines">{tr('settings.machines.title')}</h2>
        <button type="button" className="btn primary" onClick={() => useStore.setState({ modal: { type: 'enroll' } })}>
          {tr('settings.machines.add')}
        </button>
      </div>
      <p className="hint">{tr('settings.machines.hint')}</p>
      {/* change client-versions D8: the agent build the hub hands out; none — no line */}
      {load.kind === 'ok' && load.agentVersion && (
        <p className="ver-line">
          {tr('settings.machines.latestAgent')} <b>{load.agentVersion}</b>
        </p>
      )}
      {load.kind === 'loading' && (
        <p className="hint" role="status">
          <span className="spinner" aria-hidden="true" /> {tr('settings.common.loading')}
        </p>
      )}
      {load.kind === 'error' && (
        <div className="err-box" role="alert">
          {tr('settings.machines.listError')}{' '}
          <button type="button" className="btn" onClick={fetchList}>
            {tr('settings.common.retry')}
          </button>
        </div>
      )}
      {managed.length > 0 && (
        <>
          {/* UI review 1: the hint of managed machines once on the page, not in every card */}
          <p className="hint mg-hint">
            {tr('managed.card.hint')} {tr('managed.card.hintBackground')}
          </p>
          <ul className="mcards mg-cards" aria-label={tr('managed.listLabel')}>
            {managed.map(r => (
              <ManagedCard key={r.id} r={r} />
            ))}
          </ul>
        </>
      )}
      {load.kind === 'ok' && !list.length && !managed.length && <p className="empty-note">{tr('settings.machines.empty')}</p>}
      {/* one list: a machine disabled here keeps its card (and the uninstall command) while it moves down */}
      {!!list.length && (
        <ul className="mcards">
          {[...active, ...off].flatMap((r, i) => [
            ...(i === active.length && off.length
              ? [
                  <li key="off-h" className="set-sub" role="presentation">
                    {tr('settings.machines.disabledHead')}
                  </li>,
                ]
              : []),
            <MachineCard
              key={r.id}
              r={r}
              agentVersion={load.kind === 'ok' ? load.agentVersion : null}
              mcp={mcpAgents.find(agent => agent.machineId === r.id)}
              onChange={update}
              onMcpImported={fetchList}
            />,
          ])}
        </ul>
      )}
      {isAdmin && <PoolsAdmin />}
    </section>
  );
}
