/**
 * The «MCP» page of «Настройки» (change mcp-ui-redesign, spec mcp-page; mockup `mockups/mcp/index.html`, variant 1):
 * the summary «Требует действия», search and filters, the table of servers with the state on every machine and the
 * details of the chosen server on the right (a screen of its own on the phone). The details are the existing server
 * card of the registry list — sign-in, machines, editor, project overrides — so nothing of it is written twice.
 */
import { useEffect, useMemo, useRef, useState, type RefObject } from 'react';
import type { MessageKey } from '@agent-hub/shared';
import type { McpRegistryDraftView, McpRegistryMachineOverrideRequest, McpRegistryResponse, McpRegistryServerUpdate, McpRegistryStatus } from '../../api/mcpRegistryTypes';
import type { UserProjectView } from '../../api/types';
import { api } from '../../api/client';
import { useStore } from '../../store';
import { t, useT } from '../../i18n';
import { usePhone } from '../toolwindows/usePhone';
import { openSettings } from '../settings/Settings';
import { McpWizard } from './McpWizard';
import { mcpGatewayMessage } from './mcpErrors';
import { DraftList, ImportSection, ServerRow } from './McpRegistryList';
import { MCP_MODE_LABELS, mcpStatusLabel } from './mcpLabels';
import {
  applyFilters,
  attentionLines,
  buildOverview,
  EMPTY_FILTERS,
  filtersActive,
  gatewayProblems,
  type GatewayProblem,
  type AttentionLine,
  type MachineRef,
  type MachineState,
  type OverviewFilters,
  type ServerOverview,
  type StateFilter,
} from './mcpOverview';

const emptyRegistry: McpRegistryResponse = { revision: 0, servers: [], drafts: [] };
const emptyStatus: McpRegistryStatus = { revision: 0, agents: [], gateways: [], oauth: [] };
const REFRESH_MS = 10_000;
const PENDING_REFRESH_MS = 2_000;

const ATTENTION_TEXT: Record<string, MessageKey> = {
  failed: 'mcp.page.attention.failed',
  'needs-secret': 'mcp.page.attention.needsSecret',
  'needs-login': 'mcp.page.attention.needsLogin',
  'refresh-error': 'mcp.page.attention.refreshError',
};

const STATE_FILTERS: { value: StateFilter; label: MessageKey }[] = [
  { value: 'all', label: 'mcp.page.filter.state.all' },
  { value: 'attention', label: 'mcp.page.filter.state.attention' },
  { value: 'working', label: 'mcp.page.filter.state.working' },
  { value: 'disabled', label: 'mcp.page.filter.state.disabled' },
];

/** The two columns need this much width of the page itself (the sidebars of the app take the rest of the window). */
const TWO_COLUMNS_MIN = 720;

/** The list and the details take turns when the page is too narrow for two columns, like on the phone. jsdom cannot measure, there the phone flag decides. */
function useNarrow(ref: RefObject<HTMLElement | null>): boolean {
  const phone = usePhone();
  const [width, setWidth] = useState<number | null>(null);
  useEffect(() => {
    const node = ref.current;
    if (!node || typeof ResizeObserver === 'undefined') return;
    const observer = new ResizeObserver(entries => setWidth(Math.round(entries[0]?.contentRect.width ?? 0)));
    observer.observe(node);
    return () => observer.disconnect();
  }, [ref]);
  return width === null ? phone : width < TWO_COLUMNS_MIN;
}

function errorText(cause: unknown): string {
  if (cause instanceof Error) return cause.message;
  return t('mcp.registry.requestFailed');
}

/** The tone of a machine state: the icon and the text carry it, the colour only repeats it. */
function stateTone(state: MachineState): 'ok' | 'warn' | 'bad' | 'neutral' {
  if (state === 'ready') return 'ok';
  if (state === 'failed' || state === 'refresh-error') return 'bad';
  if (state === 'needs-login' || state === 'needs-secret' || state === 'starting' || state === 'pending') return 'warn';
  return 'neutral';
}

const TONE_ICON = { ok: '✓', warn: '▲', bad: '✕', neutral: '○' } as const;

function stateLabel(state: MachineState, raw?: string): string {
  if (state === 'offline') return t('mcp.page.state.offline');
  if (state === 'unknown') return t('mcp.page.state.unknown', { raw: raw ?? '' });
  return mcpStatusLabel(state);
}

function StatePill({ state, raw }: { state: MachineState; raw?: string }) {
  const tone = stateTone(state);
  return (
    <span className={`pill mcp-status-pill ${tone}`}>
      <span aria-hidden="true">{TONE_ICON[tone]} </span>
      {stateLabel(state, raw)}
    </span>
  );
}

export function McpPage() {
  const t = useT();
  const pageRef = useRef<HTMLElement>(null);
  const phone = useNarrow(pageRef);
  const runners = useStore(state => state.runners);
  const selectedId = useStore(state => state.settingsMcpServer);
  const machines: MachineRef[] = useMemo(() => runners.map(runner => ({ id: runner.id, name: runner.name, online: runner.online })), [runners]);
  const [registry, setRegistry] = useState(emptyRegistry);
  const [status, setStatus] = useState(emptyStatus);
  const [projects, setProjects] = useState<UserProjectView[]>([]);
  const [loaded, setLoaded] = useState(false);
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');
  const [filters, setFilters] = useState<OverviewFilters>(EMPTY_FILTERS);
  const [wizardOpen, setWizardOpen] = useState(false);
  const [importOpen, setImportOpen] = useState(false);
  const [draft, setDraft] = useState<McpRegistryDraftView | null>(null);

  const reload = async () => {
    const [nextRegistry, nextStatus] = await Promise.all([api.mcpRegistry(), api.mcpRegistryStatus()]);
    setRegistry(nextRegistry);
    setStatus({ revision: nextStatus.revision ?? nextRegistry.revision, agents: nextStatus.agents ?? [], gateways: nextStatus.gateways ?? [], oauth: nextStatus.oauth ?? [] });
    setLoaded(true);
  };

  const refreshStatus = async () => {
    const next = await api.mcpRegistryStatus();
    setStatus(current => ({ ...current, ...next, oauth: next.oauth ?? [] }));
  };

  useEffect(() => {
    void reload().catch(cause => {
      setError(errorText(cause));
      setLoaded(true);
    });
    void api
      .catalogProjects()
      .then(setProjects)
      .catch(() => undefined);
  }, []);

  const signingIn = status.oauth.some(item => item.state === 'pending');
  useEffect(() => {
    const timer = window.setInterval(
      () => {
        if (document.visibilityState === 'hidden') return;
        void refreshStatus().catch(() => undefined);
      },
      signingIn ? PENDING_REFRESH_MS : REFRESH_MS,
    );
    return () => window.clearInterval(timer);
  }, [signingIn]);

  const overview = useMemo(() => buildOverview(registry.servers, machines, status), [registry.servers, machines, status]);
  const shown = useMemo(() => applyFilters(overview, filters), [overview, filters]);
  const attention = useMemo(() => attentionLines(overview), [overview]);
  const selected = overview.find(item => item.server.id === selectedId) ?? null;
  const showDetail = !!selected;
  const listHidden = phone && !!selected;

  const select = (serverId: string | null) => {
    const url = serverId ? `/settings/mcp?server=${encodeURIComponent(serverId)}` : '/settings/mcp';
    // entering the details of a narrow screen is a step the system «Back» undoes; moving between servers is not
    if (phone && serverId && !selectedId) history.pushState({ ahSettings: 'mcp' }, '', url);
    else history.replaceState({ ahSettings: 'mcp' }, '', url);
    useStore.setState({ settingsMcpServer: serverId });
  };

  const run = async <T,>(action: () => Promise<T>, reloadAfter = true): Promise<T> => {
    try {
      setError('');
      const result = await action();
      if (reloadAfter) await reload();
      return result;
    } catch (cause) {
      setError(errorText(cause));
      throw cause;
    }
  };
  const quiet = (action: () => Promise<unknown>) => void run(action).catch(() => undefined);
  const updateServer = (serverId: string, update: McpRegistryServerUpdate) => quiet(() => api.mcpRegistryPatchServer(serverId, update));
  const deleteServer = (serverId: string, revision: number) =>
    quiet(async () => {
      await api.mcpRegistryDelete(serverId, revision);
      if (selectedId === serverId) select(null);
    });
  const discardDraft = (next: McpRegistryDraftView) => quiet(() => api.mcpRegistryDiscardDraft(next.draftId));
  const machineOverride = (serverId: string, machineId: string, body: McpRegistryMachineOverrideRequest) => run(() => api.mcpRegistryMachineOverride(serverId, machineId, body)).then(() => undefined);

  const finishWizard = async (message?: string) => {
    setWizardOpen(false);
    setDraft(null);
    setError('');
    await reload().catch(cause => setError(errorText(cause)));
    if (message) setNotice(message);
  };

  const closeWizard = () => {
    if (!window.confirm(t('mcp.registry.confirmCloseWizard'))) return;
    setWizardOpen(false);
    setDraft(null);
  };

  const outdated = status.agents.filter(agent => agent.protocolVersion === '1.12');

  return (
    <section ref={pageRef} className="mcp-page" aria-labelledby="mcp-page-title">
      <header className="mcp-page-head">
        <div>
          <h2 id="mcp-page-title">{t('mcp.page.title')}</h2>
        </div>
        {!wizardOpen && registry.servers.length > 0 && !listHidden && (
          <div className="mcp-page-actions">
            <button type="button" className="btn" aria-expanded={importOpen} onClick={() => setImportOpen(open => !open)}>
              {t('mcp.page.import')}
            </button>
            <button
              type="button"
              className="btn primary"
              onClick={() => {
                setNotice('');
                setDraft(null);
                setWizardOpen(true);
              }}
            >
              {t('mcp.list.add')}
            </button>
          </div>
        )}
      </header>
      {error && (
        <p role="alert" className="mcp-note bad">
          {error}
        </p>
      )}
      {notice && (
        <p role="status" className="mcp-note info">
          {notice}
        </p>
      )}
      {outdated.map(agent => (
        <p role="note" className="mcp-note warn" key={agent.machineId}>
          {t('mcp.registry.agentOutdated', { name: agent.machineName || agent.machineId })}
        </p>
      ))}
      {wizardOpen ? (
        <div className="mcp-page-wizard">
          <button type="button" className="btn ghost mcp-page-back" onClick={closeWizard}>
            ← {t('mcp.page.detail.back')}
          </button>
          <McpWizard
            initialDraft={draft}
            machines={machines}
            onDraftChange={next => setRegistry(current => ({ ...current, drafts: [next, ...current.drafts.filter(item => item.draftId !== next.draftId)] }))}
            onDone={message => void finishWizard(message)}
            onClose={closeWizard}
          />
        </div>
      ) : !loaded ? (
        <p className="hint" role="status">
          {t('mcp.page.loading')}
        </p>
      ) : (
        <>
          {importOpen && (
            <div className="mcp-page-import">
              <ImportSection machines={machines} onImported={() => void reload().catch(cause => setError(errorText(cause)))} />
            </div>
          )}
          {registry.servers.length === 0 ? (
            <EmptyRegistry onAdd={() => setWizardOpen(true)} onImport={() => setImportOpen(true)} />
          ) : (
            <>
              {!listHidden && <Summary lines={attention} onOpen={select} />}
              <div className={`mcp-page-body${showDetail || !phone ? ' with-detail' : ''}`}>
                {!listHidden && (
                  <div className="mcp-page-list">
                    <Filters filters={filters} machines={machines} onChange={setFilters} />
                    <ServerTable items={shown} selectedId={selectedId} filtered={filtersActive(filters)} onSelect={select} onReset={() => setFilters(EMPTY_FILTERS)} />
                  </div>
                )}
                {showDetail && selected && (
                  <div className="mcp-page-detail" role="region" aria-label={selected.server.name}>
                    {phone && (
                      <button type="button" className="btn ghost mcp-page-back" onClick={() => select(null)}>
                        ← {t('mcp.page.detail.back')}
                      </button>
                    )}
                    <MachineStates item={selected} status={status} />
                    <ServerRow
                      server={selected.server}
                      status={status}
                      machines={machines}
                      projects={projects}
                      onToggle={updateServer}
                      onRename={updateServer}
                      onDelete={deleteServer}
                      onUpdate={updateServer}
                      onProjectOverrideChange={(serverId, projectId, enabled, revision) => run(() => api.mcpRegistryPutProjectOverride(serverId, projectId, { revision, enabled }), false)}
                      onProjectOverrideClear={(serverId, projectId, revision) => run(() => api.mcpRegistryDeleteProjectOverride(serverId, projectId, revision), false)}
                      onRefreshStatus={refreshStatus}
                      onMachineOverride={machineOverride}
                      gatewayRows={false}
                    />
                  </div>
                )}
                {!showDetail && !phone && (
                  <div className="mcp-page-detail">
                    <p className="hint mcp-page-pick">{t('mcp.page.detail.pick')}</p>
                  </div>
                )}
              </div>
            </>
          )}
          <DraftList
            drafts={registry.drafts}
            onDiscard={discardDraft}
            onContinue={next => {
              setNotice('');
              setDraft(next);
              setWizardOpen(true);
            }}
          />
        </>
      )}
    </section>
  );
}

function Summary({ lines, onOpen }: { lines: AttentionLine[]; onOpen: (serverId: string) => void }) {
  const t = useT();
  if (lines.length === 0) {
    return (
      <p className="mcp-summary ok" role="status">
        <span aria-hidden="true">✓ </span>
        {t('mcp.page.summary.ok')}
      </p>
    );
  }
  return (
    <section className="mcp-summary warn" aria-label={t('mcp.page.summary.attention', { count: lines.length })}>
      <h3>
        <span aria-hidden="true">▲ </span>
        {t('mcp.page.summary.attention', { count: lines.length })}
      </h3>
      <ul>
        {lines.map(line => (
          <li key={line.serverId}>
            <span>
              <b>{line.serverName}</b>: {t(ATTENTION_TEXT[line.state] ?? 'mcp.page.attention.failed')}
              {line.machineNames.length > 0 && <small> · {t('mcp.page.summary.on', { machines: line.machineNames.join(', ') })}</small>}
            </span>
            <button type="button" className="btn" aria-label={`${t('mcp.page.summary.open')}: ${line.serverName}`} onClick={() => onOpen(line.serverId)}>
              {t('mcp.page.summary.open')}
            </button>
          </li>
        ))}
      </ul>
    </section>
  );
}

function Filters({ filters, machines, onChange }: { filters: OverviewFilters; machines: MachineRef[]; onChange: (next: OverviewFilters) => void }) {
  const t = useT();
  const patch = (part: Partial<OverviewFilters>) => onChange({ ...filters, ...part });
  return (
    <div className="mcp-filters" role="search">
      <input className="input" type="search" value={filters.query} aria-label={t('mcp.page.search')} placeholder={t('mcp.page.search')} onChange={event => patch({ query: event.target.value })} />
      <select className="input" aria-label={t('mcp.page.filter.state')} value={filters.state} onChange={event => patch({ state: event.target.value as StateFilter })}>
        {STATE_FILTERS.map(option => (
          <option key={option.value} value={option.value}>
            {t(option.label)}
          </option>
        ))}
      </select>
      <select className="input" aria-label={t('mcp.page.filter.machine')} value={filters.machineId} onChange={event => patch({ machineId: event.target.value })}>
        <option value="">{t('mcp.page.filter.anyMachine')}</option>
        {machines.map(machine => (
          <option key={machine.id} value={machine.id}>
            {machine.name}
          </option>
        ))}
      </select>
      <select className="input" aria-label={t('mcp.page.filter.transport')} value={filters.transport} onChange={event => patch({ transport: event.target.value as OverviewFilters['transport'] })}>
        <option value="">{t('mcp.page.filter.anyTransport')}</option>
        <option value="stdio">{t('mcp.list.server.stdio')}</option>
        <option value="http">{t('mcp.list.server.http')}</option>
      </select>
    </div>
  );
}

function ServerTable({
  items,
  selectedId,
  filtered,
  onSelect,
  onReset,
}: {
  items: ServerOverview[];
  selectedId: string | null;
  filtered: boolean;
  onSelect: (id: string) => void;
  onReset: () => void;
}) {
  const t = useT();
  if (items.length === 0) {
    return (
      <div className="mcp-page-nothing" role="status">
        <b>{t('mcp.page.empty.filtered')}</b>
        <span>{t('mcp.page.empty.filteredHint')}</span>
        {filtered && (
          <button type="button" className="btn" onClick={onReset}>
            {t('mcp.page.filter.reset')}
          </button>
        )}
      </div>
    );
  }
  return (
    <ul className="mcp-table" aria-label={t('mcp.page.list.label')}>
      {items.map(item => (
        <li key={item.server.id}>
          <button
            type="button"
            className={`mcp-table-row${item.server.id === selectedId ? ' on' : ''}`}
            aria-current={item.server.id === selectedId ? 'true' : undefined}
            onClick={() => onSelect(item.server.id)}
          >
            <span className="mcp-table-main">
              <b>{item.server.name}</b>
              <small>{[item.server.transport === 'stdio' ? t('mcp.list.server.stdio') : t('mcp.list.server.http'), MCP_MODE_LABELS[item.server.mode]].join(' · ')}</small>
            </span>
            <StatePill state={item.state} raw={item.machines.find(machine => machine.state === item.state)?.raw} />
            <span className="mcp-table-machines">
              {item.machines.map(machine => (
                <span key={machine.machineId} className={`mcp-chip ${stateTone(machine.state)}`} title={stateLabel(machine.state, machine.raw)}>
                  <span aria-hidden="true">{TONE_ICON[stateTone(machine.state)]} </span>
                  {machine.machineName}
                  {machine.state === 'ready' ? <span className="sr-only">: {stateLabel(machine.state, machine.raw)}</span> : <span> · {stateLabel(machine.state, machine.raw)}</span>}
                </span>
              ))}
            </span>
          </button>
        </li>
      ))}
    </ul>
  );
}

/** The state on every machine of the scope and, for a failure, what happened and what to do — once per distinct failure. */
function MachineStates({ item, status }: { item: ServerOverview; status: McpRegistryStatus }) {
  const t = useT();
  if (item.machines.length === 0) return null;
  return (
    <section className="mcp-machine-states" aria-label={t('mcp.page.machines.label')}>
      <h4>{t('mcp.page.machines.label')}</h4>
      <ul>
        {item.machines.map(machine => (
          <li key={machine.machineId}>
            <div className="mcp-diag-head">
              <b>{machine.machineName}</b>
              <StatePill state={machine.state} raw={machine.raw} />
            </div>
            {(machine.state === 'failed' || machine.state === 'needs-secret') &&
              gatewayProblems(item.server.id, machine.machineId, status).map(problem => (
                <GatewayDiagnosis key={`${problem.status}|${problem.reason?.kind ?? ''}|${problem.error ?? ''}`} server={item.server} machineName={machine.machineName} problem={problem} />
              ))}
            {(machine.state === 'refresh-error' || machine.state === 'needs-login') && machine.error && <small className="mcp-err">{machine.error}</small>}
          </li>
        ))}
      </ul>
    </section>
  );
}

function GatewayDiagnosis({ server, machineName, problem }: { server: ServerOverview['server']; machineName: string; problem: GatewayProblem }) {
  const t = useT();
  const message = mcpGatewayMessage({ serverId: server.id, status: problem.status, error: problem.error, reason: problem.reason, observedAt: '' }, machineName, server.name);
  const limit = problem.reason?.kind === 'server-limit' || problem.reason?.kind === 'machine-limit';
  return (
    <div className="mcp-diag">
      <p>{message.message}</p>
      {problem.sessions > 1 && <small>{t('mcp.page.diag.sessions', { count: problem.sessions })}</small>}
      {message.hints.length > 0 && (
        <ul>
          {message.hints.map(hint => (
            <li key={hint}>{hint}</li>
          ))}
        </ul>
      )}
      {limit && (
        <button type="button" className="btn" onClick={() => openSettings('machines')}>
          {t('mcp.page.diag.limits')}
        </button>
      )}
      {message.details && (
        <details>
          <summary>{t('mcp.row.details')}</summary>
          <pre>{message.details}</pre>
        </details>
      )}
    </div>
  );
}

function EmptyRegistry({ onAdd, onImport }: { onAdd: () => void; onImport: () => void }) {
  const t = useT();
  return (
    <div className="mcp-page-empty">
      <h3>{t('mcp.page.empty.title')}</h3>
      <p>{t('mcp.page.empty.text')}</p>
      <div className="mcp-page-actions">
        <button type="button" className="btn" onClick={onImport}>
          {t('mcp.page.import')}
        </button>
        <button type="button" className="btn primary" onClick={onAdd}>
          {t('mcp.list.add')}
        </button>
      </div>
    </div>
  );
}
