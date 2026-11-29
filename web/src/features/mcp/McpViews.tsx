/**
 * MCP in the UI (change mcp-management, design M10, task 5.4).
 * Requirements: Статус MCP сессии; Отметка проблем MCP; Переподключение MCP-сервера; Включение и выключение
 * MCP-сервера; Вход в удалённый MCP с любого устройства; Защита потока входа MCP; MCP спящей сессии; Совместимость
 * управления MCP с агентом.
 * - McpButton: «MCP» with the number of servers in `failed`/`needs-auth` in the chat head (compact in the phone's info
 *   line, only with problems); opens the panel.
 * - McpPanel: a popover under the head's «MCP» button on the desktop (UI review M1), a sheet from the bottom on the
 *   phone (like «Субагенты»).
 * - McpAuthBlock: the link «Открыть страницу входа» (an <a target=_blank>, not window.open after a WS event — the phone's
 *   popup blocker); for `redirect: 'localhost'` numbered steps with the paste field and «Вставить» (UI review H1); the
 *   time left.
 * - McpTreeMark: the mark in a tree row; McpMenuItem: «MCP-серверы…» in the «⋯» menu.
 * - mcp-auth-controls A6: «Войти заново» and «Выйти» (ghost, after «Выключить») of an OAuth server, «Войти» of a server
 *   failed with an auth error; McpLogoutConfirm — the confirmation of «Выйти» under the row (focus on «Отмена», Esc).
 */
import { useEffect, useId, useRef, useState, type CSSProperties, type FormEvent, type ReactNode, type RefObject } from 'react';
import { createPortal } from 'react-dom';
import { type McpAuthFlowView, type McpServerView, type McpSessionView, type SessionView } from '../../api/types';
import { useStore } from '../../store';
import { hubText, t, useT } from '../../i18n';
import { clockLabel, runnerIndex } from '../sessions/status';
import { useDialog, useNow } from '../ui/a11y';
import { anchorBelow, shownRect, useScrimAnchor } from '../ui/anchor';
import { openSettings } from '../settings/Settings';
import { requestMcpRestart } from '../chat/restart';
import { closeMcpPanel, loadMcp, logoutServer, mcpAction, openMcpPanel, refreshMcp, startMcpAuth, submitMcpCallback } from './actions';
import { mcpGatewayMessage } from './mcpErrors';
import { SessionLink } from '../chat/Markdown';
import {
  MCP_STATUS_LABEL,
  MCP_STATUS_TONE,
  agentMcpVerdict,
  authKey,
  disabledCaption,
  flowLeft,
  infoLine,
  kindLine,
  markCount,
  pasteProblem,
  pendingText,
  problemTone,
  problemsFirst,
  reasonText,
  resigninHint,
  rowActions,
  rowLayout,
  type RowButton,
  shownStatus,
  sleepingNote,
  snapshotLine,
} from './mcpModel';

/** The width of `.sub-list.mcp-panel` in app.css, for keeping the popover in the window. */
const PANEL_W = 420;

const PLUG = (
  <svg className="mcp-ico" width="14" height="14" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" aria-hidden="true">
    <path d="M6 2v3M10 2v3M4 5h8v2.5a4 4 0 0 1-8 0V5ZM8 11.5V14" />
  </svg>
);

/**
 * The view of the session, fetched once it is on screen. Only a hub of this change sends `SessionView.mcpProblems`
 * (0 by default): without the field there is no MCP API to ask.
 */
function useMcpView(s: SessionView): McpSessionView | null | undefined {
  const view = useStore(st => st.mcp[s.id]);
  const supported = s.mcpProblems !== undefined;
  useEffect(() => {
    if (supported) void loadMcp(s.id);
  }, [s.id, supported]);
  return supported ? view : (view ?? null);
}

/** «MCP» / «MCP 2» in the head; `compact` — the phone's info line, shown only when something needs attention. */
export function McpButton({ s, compact }: { s: SessionView; compact?: boolean }) {
  const t = useT();
  const view = useMcpView(s);
  const open = useStore(st => st.mcpPanel === s.id);
  const count = markCount(view, s.mcpProblems);
  const tone = problemTone(view, count);
  if (view === null) return null;
  if (view === undefined && !count) return null;
  if (compact && !count) return null;
  const label = count ? t('mcp.panel.buttonProblems', { count }) : t('mcp.panel.buttonServers');
  return (
    <button
      type="button"
      className={`btn mcp-btn${compact ? ' compact' : ''}${tone ? ` ${tone}` : ''}`}
      aria-haspopup="dialog"
      aria-expanded={open}
      aria-label={label}
      title={count ? t('mcp.panel.buttonOpenTitle', { label }) : t('mcp.panel.buttonTitle')}
      onClick={() => (open ? closeMcpPanel() : openMcpPanel(s.id))}
    >
      {compact && PLUG}
      MCP
      {count > 0 && <span className="mcp-count">{count}</span>}
    </button>
  );
}

/** «MCP-серверы…» in the «⋯» menu (the phone, narrow panes). */
export function McpMenuItem({ s, onPick }: { s: SessionView; onPick: () => void }) {
  const t = useT();
  const view = useMcpView(s);
  if (view === null) return null;
  const count = markCount(view, s.mcpProblems);
  return (
    <button
      type="button"
      role="menuitem"
      className="btn menu-mcp"
      onClick={() => {
        onPick();
        openMcpPanel(s.id);
      }}
    >
      {PLUG} {t('mcp.panel.menuItem')}
      {count > 0 ? t('mcp.panel.menuProblems', { count }) : ''}
    </button>
  );
}

/** The mark of MCP problems in a tree row. */
export function McpTreeMark({ s }: { s: SessionView }) {
  const t = useT();
  const view = useStore(st => st.mcp[s.id]);
  const count = markCount(view, s.mcpProblems);
  const tone = problemTone(view, count);
  if (!count || !tone) return null;
  return (
    <span className={`mcp-mark ${tone}`} role="img" aria-label={t('mcp.panel.markLabel', { count })} title={t('mcp.panel.markLabel', { count })}>
      {PLUG}
      {count > 1 ? count : null}
    </span>
  );
}

/** The panel of the session `s`, when it is the open one. */
export function McpPanelHost({ s }: { s: SessionView }) {
  const open = useStore(st => st.mcpPanel === s.id);
  // QA fix 3: a mark inside the session's pane, so the desktop popover hangs under this pane's button, not another's
  const mark = useRef<HTMLSpanElement>(null);
  return open ? (
    <>
      <span ref={mark} hidden />
      <McpPanel s={s} onClose={closeMcpPanel} paneMark={mark} />
    </>
  ) : null;
}

export function McpPanel({ s, onClose, paneMark }: { s: SessionView; onClose: () => void; paneMark?: RefObject<HTMLElement | null> }) {
  const t = useT();
  const view = useStore(st => st.mcp[s.id]);
  const phone = useStore(st => st.device === 'phone');
  const runner = useStore(st => runnerIndex(st.runners)[s.runnerId]);
  const machine = runner?.name ?? s.runnerId;
  const ref = useRef<HTMLDivElement>(null);
  const closeRef = useRef<HTMLButtonElement>(null);
  const titleId = useId();
  const [err, setErr] = useState<string | null>(null);
  const [refreshing, setRefreshing] = useState(false);
  // mcp-ui-redesign: the registry is the page «MCP» of «Настройки»; the panel closes and the page opens on the server
  const openRegistry = (serverId?: string) => {
    onClose();
    openSettings('mcp', { server: serverId });
  };
  const anchor = useScrimAnchor(!phone, () => mcpPlace(paneMark, PANEL_W));
  useDialog(ref, onClose);
  useNow(60_000);
  useEffect(() => {
    void loadMcp(s.id);
    closeRef.current?.focus({ preventScroll: true });
  }, [s.id]);
  useEffect(() => {
    if (view === null) onClose(); // the hub has no MCP API for this session: nothing to show
  }, [view, onClose]);
  const refresh = async () => {
    setErr(null);
    setRefreshing(true);
    const r = await refreshMcp(s.id);
    setRefreshing(false);
    if (!r.ok && r.message) setErr(r.message);
  };
  const outdated = view?.reason === 'agent_outdated';
  const reason = view && !outdated ? reasonText(view) : null;
  const verdict = outdated ? agentMcpVerdict(runner, true) : null;
  const sleeping = view ? sleepingNote(view) : null;
  // UI review M7: a sleeping session has nothing to refresh — no button at all
  const canRefresh = !!view && view.live && !outdated && view.reason !== 'not_hub_managed';
  return createPortal(
    <>
      <div className={`scrim${phone ? ' sheet-scrim' : ' sub-scrim'}`} style={anchor} onMouseDown={e => e.target === e.currentTarget && onClose()}>
        <div className={`sub-list mcp-panel${phone ? ' sheet' : ''}`} role="dialog" aria-modal="true" aria-labelledby={titleId} ref={ref}>
          <div className="sub-head mcp-head">
            <div className="mcp-head-t">
              <h2 id={titleId}>{t('mcp.panel.title')}</h2>
              {view && <span className="mcp-when">{snapshotLine(view, iso => clockLabel(iso))}</span>}
            </div>
            {canRefresh && (
              <button type="button" className="btn ghost mcp-refresh" disabled={refreshing || view.waking} title={t('mcp.panel.refreshTitle')} onClick={() => void refresh()}>
                {refreshing ? t('mcp.panel.refreshing') : t('mcp.panel.refresh')}
              </button>
            )}
            <button type="button" className="btn ghost" onClick={() => openRegistry()}>
              {t('mcp.page.allServers')}
            </button>
            <button type="button" className="icon-btn" aria-label={t('mcp.panel.close')} ref={closeRef} onClick={onClose}>
              ×
            </button>
          </div>
          {view === undefined && (
            <div className="sk-rows" role="status" aria-label={t('mcp.panel.loading')}>
              {[78, 62, 86].map(w => (
                <span key={w} className="skeleton" style={{ width: `${w}%` }} />
              ))}
            </div>
          )}
          {view && view.waking && (
            <p className="mcp-note info" role="status">
              <span className="spinner" aria-hidden="true" /> {t('mcp.panel.waking')}
            </p>
          )}
          {sleeping && (
            <p className="mcp-note info" role="note">
              {sleeping}
            </p>
          )}
          {verdict && (
            /* UI review H3: the machine and the versions in the banner itself; «Машины» is a secondary link */
            <div className="mcp-note warn" role="note">
              <b>{t('mcp.text.agentOutdated')}</b>
              <span>{verdict.line}</span>
              <span className="mcp-note-sub">{verdict.next}</span>
              <button
                type="button"
                className="btn ghost mcp-note-link"
                onClick={() => {
                  onClose();
                  openSettings('machines');
                }}
              >
                {t('mcp.panel.openMachines')}
              </button>
            </div>
          )}
          {reason && (
            <div className="mcp-note" role="note">
              <span>{reason}</span>
            </div>
          )}
          {err && (
            <p className="mcp-note bad" role="alert">
              {err}
            </p>
          )}
          {view?.actionMode === 'restart' && view.available && (
            <p className="mcp-note info" role="note">
              {t('mcp.restart.hint')}
            </p>
          )}
          {view && (
            <ul className="mcp-rows" aria-label={t('mcp.panel.serversLabel')}>
              {problemsFirst(view.servers).map(srv => (
                <McpServerRow key={srv.name} s={s} view={view} srv={srv} machine={machine} phone={phone} onConfigure={openRegistry} />
              ))}
              {!view.servers.length && view.observedAt && <li className="mcp-empty">{t('mcp.panel.noServers')}</li>}
            </ul>
          )}
        </div>
      </div>
    </>,
    document.body,
  );
}

/**
 * UI review M1: the desktop popover hangs under the head's «MCP» button (its right edge under the button's right edge),
 * not in the window's corner; the phone's sheet is not anchored. QA fix 3: the button is looked up in the session's own
 * pane (several panes on a desktop): its «MCP», else its «⋯» (opened from the menu), else the pane's top right corner.
 * The registry opened from the panel takes the same place (pane-anchored-popovers), `width` keeps it in the window.
 */
function mcpPlace(paneMark: RefObject<HTMLElement | null> | undefined, width: number): CSSProperties | undefined {
  const pane = paneMark?.current?.closest<HTMLElement>('section') ?? null;
  const scope: ParentNode = pane ?? document;
  const r = shownRect(scope, '.mcp-btn') ?? shownRect(scope, '.ctl-more > .icon-btn');
  if (r) return anchorBelow(r, width);
  const p = pane?.getBoundingClientRect();
  if (!p || !p.width) return undefined;
  return { paddingTop: Math.round(p.top + 48), paddingRight: Math.max(12, Math.round(window.innerWidth - p.right + 8)) };
}

function McpServerRow({
  s,
  view,
  srv,
  machine,
  phone,
  onConfigure,
}: {
  s: SessionView;
  view: McpSessionView;
  srv: McpServerView;
  machine: string;
  phone: boolean;
  onConfigure: (serverId: string) => void;
}) {
  const t = useT();
  const authError = useStore(st => st.mcpAuthErrors[authKey(s.id, srv.name)]);
  const [err, setErr] = useState<string | null>(null);
  const [wide, setWide] = useState(false);
  const [confirming, setConfirming] = useState(false);
  const status = shownStatus(srv);
  const tone = MCP_STATUS_TONE[status];
  const flow = view.authFlows.find(f => f.server === srv.name);
  const acts = rowActions(srv, view, !!flow);
  const layout = rowLayout(srv, acts);
  const label = (b: RowButton): string =>
    b === 'signin'
      ? flow
        ? t('mcp.row.signinAgain')
        : t('mcp.row.signin')
      : b === 'resignin'
        ? t('mcp.row.signinAgain')
        : b === 'reconnect'
          ? t('mcp.row.reconnect')
          : b === 'logout'
            ? t('mcp.row.logout')
            : acts.toggle === 'enable'
              ? t('mcp.row.enable')
              : t('mcp.row.disable');
  const classOf = (b: RowButton): string => (b === 'signin' ? (flow ? 'btn' : 'btn primary') : b === 'reconnect' && !acts.quiet && !layout.menu.length ? 'btn' : 'btn ghost');
  const pending = pendingText(srv);
  const info = infoLine(srv);
  const kind = kindLine(srv);
  const act = async (fn: () => Promise<{ ok: boolean; message?: string }>) => {
    setErr(null);
    const r = await fn();
    if (!r.ok && r.message) setErr(r.message);
  };
  const run = (b: RowButton) => {
    if (b === 'logout') return setConfirming(true);
    if (b === 'signin' || b === 'resignin') return void act(() => startMcpAuth(s.id, srv.name));
    const action = b === 'reconnect' ? 'reconnect' : acts.toggle;
    // provider-unification 7.3: the provider cannot do it in a running process, the hub restarts the session: asked first
    if (view.actionMode === 'restart') return requestMcpRestart(s, srv.name, action);
    void act(() => mcpAction(s.id, srv.name, action));
  };
  const restartTitle = view.actionMode === 'restart' ? t('mcp.row.restartTitle') : undefined;
  // UI review H2: while an action is on the way the previous error is history, not an alarm
  const lastError = !err && srv.lastError ? hubText(srv.lastError, srv.lastErrorI18n) : null;
  // Причина ошибки сервера реестра в панели сессии: the gateway's reason leads, Claude Code's text goes to «Подробности»
  const gateway = srv.gateway ? mcpGatewayMessage(srv.gateway, machine, srv.name) : null;
  const details = gateway ? [gateway.details, srv.error, lastError].filter(Boolean).join('\n') : '';
  return (
    <li className={`mcp-row ${tone}`} aria-label={`${srv.name}: ${MCP_STATUS_LABEL[status]}`}>
      <div className="mcp-r-top">
        <span className={`mcp-dot ${tone}`} aria-hidden="true" />
        <span className="mcp-name">{srv.name}</span>
        <span className={`mcp-st ${tone}`}>{MCP_STATUS_LABEL[status]}</span>
      </div>
      {kind && <div className="mcp-meta">{kind}</div>}
      {srv.target && (
        /* UI review L6: a long command opens in full on a tap (the full text is in the title for the pointer) */
        <div className={`mcp-target mono${wide ? ' wide' : ''}`} title={srv.target} onClick={() => setWide(!wide)}>
          {srv.target}
        </div>
      )}
      {info && <div className="mcp-meta">{info}</div>}
      {srv.status === 'disabled' && <div className="mcp-meta">{disabledCaption(srv, view.projectRoot, machine)}</div>}
      {gateway ? (
        <>
          <div className="mcp-err">{gateway.message}</div>
          {gateway.hints.length > 0 && (
            <ul className="mcp-hints">
              {gateway.hints.map(hint => (
                <li key={hint}>{hint}</li>
              ))}
            </ul>
          )}
          {/* mcp-gateway-session-limits: the sessions that hold the server's processes on this machine */}
          {srv.gateway?.busySessionIds && srv.gateway.busySessionIds.length > 0 && (
            <div className="mcp-meta mcp-busy">
              {t('mcp.gateway.busy')}{' '}
              {srv.gateway.busySessionIds.map((id, i) => (
                <span key={id}>
                  {i > 0 && ', '}
                  <SessionLink id={id}>{t('mcp.list.processSession', { id: id.slice(0, 8) })}</SessionLink>
                </span>
              ))}
            </div>
          )}
          {details && (
            <details className="mcp-details">
              <summary>{t('mcp.row.details')}</summary>
              <pre>{details}</pre>
            </details>
          )}
        </>
      ) : (
        srv.status === 'failed' && srv.error && <div className="mcp-err">{srv.error}</div>
      )}
      {pending && (
        <div className="mcp-pending" role="status">
          <span className="spinner" aria-hidden="true" /> {pending}
        </div>
      )}
      {err && (
        <div className="mcp-err" role="alert">
          {err}
        </div>
      )}
      {lastError &&
        !gateway &&
        (srv.pendingAction ? (
          <div className="mcp-meta mcp-past">{t('mcp.row.pastError', { error: lastError })}</div>
        ) : (
          <div className="mcp-err" role="alert">
            {lastError}
          </div>
        ))}
      {flow && <McpAuthBlock sessionId={s.id} server={srv.name} flow={flow} phone={phone} hint={resigninHint(srv)} />}
      {!flow && authError && (
        <div className="mcp-err" role="alert">
          {authError}
        </div>
      )}
      {srv.gateway && (!view.available || srv.pendingAction === 'logout') && (
        <div className="mcp-actions">
          <ConfigureButton serverId={srv.gateway.serverId} onConfigure={onConfigure} />
        </div>
      )}
      {view.available && srv.pendingAction !== 'logout' && (
        <div className="mcp-actions">
          {srv.gateway && <ConfigureButton serverId={srv.gateway.serverId} onConfigure={onConfigure} />}
          {layout.visible.map(b => (
            <button key={b} type="button" className={classOf(b)} disabled={acts.locked} title={b === 'reconnect' || b === 'toggle' ? restartTitle : undefined} onClick={() => run(b)}>
              {label(b)}
            </button>
          ))}
          {layout.menu.length > 0 && <McpRowMenu name={srv.name} disabled={acts.locked} items={layout.menu.map(b => ({ key: b, label: label(b), danger: b === 'logout', onPick: () => run(b) }))} />}
        </div>
      )}
      {confirming && acts.logout && (
        <McpLogoutConfirm
          server={srv.name}
          machine={machine}
          onCancel={() => setConfirming(false)}
          onConfirm={() => {
            setConfirming(false);
            void act(() => logoutServer(s.id, srv.name));
          }}
        />
      )}
    </li>
  );
}

function ConfigureButton({ serverId, onConfigure }: { serverId: string; onConfigure: (serverId: string) => void }) {
  const t = useT();
  return (
    <button type="button" className="btn" onClick={() => onConfigure(serverId)}>
      {t('mcp.row.configure')}
    </button>
  );
}

/**
 * UI review H1 (mcp-auth-controls): the «⋯» menu of a row — «Выключить», «Выйти» (and for an auth error
 * «Переподключить»). Esc, a click outside and the focus leaving it close it without closing the panel; ↑/↓, Home/End
 * move between the items; after an item the focus is back on «⋯»; it opens upwards near the list's end.
 */
export function McpRowMenu({ name, disabled, items }: { name: string; disabled: boolean; items: Array<{ key: string; label: string; danger?: boolean; onPick: () => void }> }) {
  const t = useT();
  const [open, setOpen] = useState(false);
  const [up, setUp] = useState(false);
  const box = useRef<HTMLSpanElement>(null);
  const btn = useRef<HTMLButtonElement>(null);
  useEffect(() => {
    if (!open) return;
    const away = (e: MouseEvent) => {
      if (!box.current?.contains(e.target as Node)) setOpen(false);
    };
    document.addEventListener('mousedown', away);
    box.current?.querySelector<HTMLButtonElement>('[role="menuitem"]')?.focus({ preventScroll: true });
    return () => document.removeEventListener('mousedown', away);
  }, [open]);
  const toggle = () => {
    if (!open) {
      const r = btn.current?.getBoundingClientRect();
      const list = btn.current?.closest('.mcp-rows')?.getBoundingClientRect();
      setUp(!!r && !!list && r.bottom + 44 * items.length + 16 > list.bottom);
    }
    setOpen(!open);
  };
  return (
    <span
      className="mcp-more"
      ref={box}
      data-own-escape={open ? '' : undefined}
      onBlur={e => {
        if (open && !box.current?.contains(e.relatedTarget as Node | null)) setOpen(false);
      }}
      onKeyDown={e => {
        if (!open) return;
        if (e.key === 'Escape') {
          e.preventDefault();
          e.stopPropagation();
          setOpen(false);
          btn.current?.focus();
          return;
        }
        const list = Array.from(box.current?.querySelectorAll<HTMLButtonElement>('[role="menuitem"]') ?? []);
        if (!list.length || !['ArrowDown', 'ArrowUp', 'Home', 'End'].includes(e.key)) return;
        e.preventDefault();
        const at = list.indexOf(document.activeElement as HTMLButtonElement);
        const next = e.key === 'Home' ? 0 : e.key === 'End' ? list.length - 1 : e.key === 'ArrowDown' ? (at + 1) % list.length : (at - 1 + list.length) % list.length;
        list[next]!.focus();
      }}
    >
      <button type="button" ref={btn} className="btn ghost mcp-more-btn" aria-label={t('mcp.row.actionsOf', { name })} aria-haspopup="menu" aria-expanded={open} disabled={disabled} onClick={toggle}>
        ⋯
      </button>
      {open && (
        <div className={`menu mcp-menu${up ? ' up' : ''}`} role="menu" aria-label={t('mcp.row.actionsOf', { name })}>
          {items.map(it => (
            <button
              key={it.key}
              type="button"
              role="menuitem"
              className={it.danger ? 'danger' : undefined}
              onClick={() => {
                setOpen(false);
                btn.current?.focus();
                it.onPick();
              }}
            >
              {it.label}
            </button>
          ))}
        </div>
      )}
    </span>
  );
}

/**
 * mcp-auth-controls A6, UI review H2: the confirmation of «Выйти» under the row — the spec text with the machine, a
 * filled danger «Выйти и отозвать токен» and «Отмена»; the focus starts on «Отмена», Esc cancels (not the panel).
 */
function confirmBody(server: string, machine: string): ReactNode {
  // the word «all» is bold: the dictionary text is cut at a marker that stands in its place
  const [before, after] = t('mcp.logout.confirm', { server, machine, all: '\u0000' }).split('\u0000');
  return (
    <>
      {before}
      <b>{t('mcp.logout.all')}</b>
      {after}
    </>
  );
}

export function McpLogoutConfirm({ server, machine, onConfirm, onCancel }: { server: string; machine: string; onConfirm: () => void; onCancel: () => void }) {
  const t = useT();
  const cancel = useRef<HTMLButtonElement>(null);
  const id = useId();
  useEffect(() => {
    cancel.current?.focus({ preventScroll: true });
  }, []);
  return (
    <div
      className="mcp-confirm"
      role="alertdialog"
      aria-labelledby={id}
      data-own-escape=""
      onKeyDown={e => {
        if (e.key !== 'Escape') return;
        e.preventDefault();
        e.stopPropagation();
        onCancel();
      }}
    >
      <p id={id}>{confirmBody(server, machine)}</p>
      <div className="mcp-confirm-actions">
        <button type="button" className="btn danger-fill" onClick={onConfirm}>
          {t('mcp.logout.confirmButton')}
        </button>
        <button type="button" className="btn" ref={cancel} onClick={onCancel}>
          {t('mcp.logout.cancel')}
        </button>
      </div>
    </div>
  );
}

/**
 * The sign-in attempt being waited for (UI review H1, M4): the link to the provider; for `localhost` three numbered
 * steps — open and sign in, copy the address of the error page, paste it here («Вставить» reads the clipboard and sends
 * a valid address at once). After the link is used «Готово» becomes the main button; an accepted address hides the form.
 */
export function McpAuthBlock({ sessionId, server, flow, phone = false, hint = null }: { sessionId: string; server: string; flow: McpAuthFlowView; phone?: boolean; hint?: string | null }) {
  const t = useT();
  const now = useNow(1000);
  const flowError = useStore(st => st.mcpAuthErrors[authKey(sessionId, server)]);
  const id = useId();
  const field = useRef<HTMLInputElement>(null);
  const [text, setText] = useState('');
  const [err, setErr] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [opened, setOpened] = useState(false);
  const [accepted, setAccepted] = useState(false);
  const left = flowLeft(flow, now);
  const shown = err ?? flowError ?? null;
  useEffect(() => {
    if (flowError) setAccepted(false); // the hub refused the pasted address over WS: the form again
  }, [flowError]);
  const send = async (value: string) => {
    const p = pasteProblem(value);
    if (p) return setErr(p);
    setErr(null);
    setBusy(true);
    const r = await submitMcpCallback(sessionId, server, value);
    setBusy(false);
    if (!r.ok && r.message) setErr(r.message);
    else if (r.ok) {
      setText('');
      setAccepted(true);
    }
  };
  const submit = (e: FormEvent) => {
    e.preventDefault();
    void send(text);
  };
  const paste = async () => {
    // no access to the clipboard (a refused permission, an older browser) reads as an empty text
    const clip = await Promise.resolve(navigator.clipboard?.readText?.())
      .then(clipText => clipText ?? '')
      .catch(() => '');
    if (!clip.trim()) return field.current?.focus(); // no access to the clipboard: the user pastes by hand
    setText(clip);
    const p = pasteProblem(clip);
    if (p) {
      setErr(p);
      field.current?.focus();
    } else void send(clip);
  };
  if (!left)
    return (
      <div className="mcp-auth" role="status">
        {t('mcp.authBlock.expired')}
      </div>
    );
  const link = (
    <a className={`btn${opened ? '' : ' primary'} mcp-auth-link`} href={flow.authUrl} target="_blank" rel="noopener" onClick={() => setOpened(true)}>
      {t('mcp.authBlock.open')}
    </a>
  );
  const reset = hint && (
    <p className="mcp-auth-hint mcp-auth-reset" role="note">
      {hint}
    </p>
  );
  if (flow.redirect === 'hub')
    return (
      <div className="mcp-auth">
        {reset}
        {link}
        <span className="mcp-auth-left">{t('mcp.authBlock.linkLeft', { left })}</span>
        <p className="mcp-auth-hint">{t('mcp.authBlock.afterHub')}</p>
        {shown && (
          <p className="mcp-err" role="alert">
            {shown}
          </p>
        )}
      </div>
    );
  if (accepted && !shown)
    return (
      <div className="mcp-auth">
        <p className="mcp-auth-ok" role="status">
          <span className="spinner" aria-hidden="true" /> {t('mcp.authBlock.accepted')}
        </p>
      </div>
    );
  return (
    <div className="mcp-auth">
      {reset}
      <ol className="mcp-steps">
        <li>
          <span>{t('mcp.authBlock.step1')}</span>
          {link}
          <span className="mcp-auth-left">{t('mcp.authBlock.linkLeft', { left })}</span>
        </li>
        <li>
          <span>
            {t('mcp.authBlock.step2')}
            <span className="mono">http://localhost:{flow.callbackPort ?? '…'}/callback?…</span>
          </span>
          {phone && <span className="mcp-auth-hint">{t('mcp.authBlock.phoneHint')}</span>}
        </li>
        <li>
          <form className="mcp-paste" onSubmit={submit}>
            <label htmlFor={id}>{t('mcp.authBlock.pasteHere')}</label>
            <div className="mcp-paste-row">
              <input
                id={id}
                ref={field}
                className="input mono"
                value={text}
                placeholder={`http://localhost:${flow.callbackPort ?? ''}/callback?code=…`}
                autoComplete="off"
                spellCheck={false}
                inputMode="url"
                aria-label={t('mcp.authBlock.addressLabel')}
                aria-invalid={!!shown}
                aria-describedby={shown ? `${id}-err` : undefined}
                onChange={e => setText(e.target.value)}
              />
              <button type="button" className="btn" disabled={busy} onClick={() => void paste()}>
                {t('mcp.authBlock.paste')}
              </button>
            </div>
            {shown && (
              <p className="mcp-err" id={`${id}-err`} role="alert">
                {shown}
              </p>
            )}
            <button type="submit" className={`btn${opened ? ' primary' : ''} mcp-paste-done`} disabled={busy}>
              {busy ? t('mcp.authBlock.checking') : t('mcp.authBlock.done')}
            </button>
          </form>
        </li>
      </ol>
    </div>
  );
}
