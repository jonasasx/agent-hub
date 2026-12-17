/**
 * A machine chip of the «Машины» window and its menu (docs/prototypes/tool-windows.html: .mch, machMenu): the name, the
 * dot of the state and a short note; a click opens the menu with the machine's actions. An offline machine keeps the
 * entries that need it dimmed (aria-disabled), the other ones work.
 */
import { useState } from 'react';
import type { RunnerView } from '../../api/types';
import type { MessageKey } from '@agent-hub/shared';
import { t, useT } from '../../i18n';
import { openDraft, openTerminalTab } from '../workspace/actions';
import { menuIcon, type MachineMenuIcon } from '../toolwindows/icons';
import { menuKeys, usePopupMenu } from '../toolwindows/useFlipMenu';
import { openToolWindow } from '../toolwindows/open';
import { openFilesForMachine } from '../files/open';
import { openMachineSettings } from './actions';
import { useMachineFilter } from './machineFilter';
import { DefaultDirPicker } from './DefaultDir';
import { agentMark, markText, runnerStatusText, runnerTooltip } from './runnerInfo';
import { canWake, isManaged, launchBlockedText, machineUp, phaseDot, phaseShort, phaseText, terminalOffered, type PhaseDot } from '../managed/model';
import { requestMachineSleep } from '../managed/sleep';
import { WakeReasons } from '../managed/WakeReasons';

export const dotOf = (r: RunnerView): PhaseDot => (isManaged(r) ? phaseDot(r) : r.online ? 'ok' : r.incompatible ? 'warn' : 'bad');

/** What the chip says after the name: «не в сети», «агент устарел», «обновляется», the state of a managed machine; empty — nothing. */
export function chipNote(r: RunnerView): { text: string; upd: boolean } | null {
  if (isManaged(r)) return { text: phaseShort(r), upd: false };
  if (!r.online) return { text: runnerStatusText(r), upd: false };
  const mark = agentMark(r);
  return mark ? { text: markText(mark), upd: mark === 'updating' } : null;
}

function info(r: RunnerView): string {
  if (isManaged(r)) return [phaseText(r), r.agentVersion ? t('machines.tip.agent', { version: r.agentVersion }) : null].filter(Boolean).join(' · ');
  const tip = runnerTooltip(r);
  const mark = agentMark(r);
  return r.online ? `${t('machines.status.online')} · ${tip}${mark ? ` · ${markText(mark)}` : ''}` : tip;
}

interface Item {
  icon: MachineMenuIcon;
  text: MessageKey;
  needsOnline: boolean;
  run: (r: RunnerView) => void;
}

const ITEMS: Item[] = [
  { icon: 'new', text: 'machines.menu.new', needsOnline: true, run: r => openDraft(r.id) },
  { icon: 'files', text: 'machines.menu.files', needsOnline: true, run: r => openFilesForMachine(r.id) },
  { icon: 'mcp', text: 'machines.menu.mcp', needsOnline: true, run: r => openMachineSettings(r.id) },
  {
    icon: 'sess',
    text: 'machines.menu.sessions',
    needsOnline: false,
    run: r => {
      useMachineFilter.getState().set(r.id);
      openToolWindow('sessions');
    },
  },
];

export function MachineChip({ r }: { r: RunnerView }) {
  const t = useT();
  const [open, setOpen] = useState(false);
  const [picking, setPicking] = useState(false);
  const { box, trigger, menu } = usePopupMenu(open, () => setOpen(false));
  const note = chipNote(r);
  const dot = dotOf(r);
  const managed = isManaged(r);
  // a managed machine is woken by a new session (compute-providers D4): «Новая сессия» works while it sleeps
  const usable = (item: Pick<Item, 'needsOnline' | 'icon'>) => !item.needsOnline || r.online || (item.icon === 'new' && canWake(r));
  const act = (item: Pick<Item, 'needsOnline' | 'run' | 'icon'>) => {
    if (!usable(item)) return;
    setOpen(false);
    // the focus goes back to the chip before the action (the item is gone; the opened tab may take the focus after)
    trigger.current?.focus({ preventScroll: true });
    item.run(r);
  };
  // re-review N11: a disabled item of a managed machine says why in its tooltip
  const reason = isManaged(r) ? launchBlockedText(r.managed) : null;
  const blocked = isManaged(r) ? (reason ?? phaseText(r)) : undefined;
  const entry = (item: Item) => {
    const dis = !usable(item);
    return (
      <button key={item.icon} type="button" role="menuitem" className={dis ? 'dis' : undefined} aria-disabled={dis || undefined} title={dis ? blocked : undefined} onClick={() => act(item)}>
        <span className="tw-mi">{menuIcon(item.icon)}</span>
        {t(item.text)}
      </button>
    );
  };
  return (
    <span ref={box} className="tw-pop">
      <button
        ref={trigger}
        type="button"
        className={`tw-mch${open ? ' on' : ''}${managed ? ' mg' : r.online || dot === 'warn' ? '' : ' off'}`}
        title={managed ? `${r.name} · ${info(r)}` : runnerTooltip(r)}
        aria-haspopup="menu"
        aria-expanded={open}
        aria-label={`${r.name}${note ? `: ${note.text}` : ''}`}
        onClick={() => setOpen(!open)}
      >
        <span className={`tw-st ${dot}`} aria-hidden="true" />
        {/* UI review 1, M5: a managed machine — the name cut with an ellipsis, the state on a second line */}
        {managed ? (
          <span className="mg-chip">
            <span className="mg-chip-name">{r.name}</span>
            {note && <span className="mg-chip-state">{note.text}</span>}
          </span>
        ) : (
          <>
            {r.name}
            {note && <span className={`tw-nt${note.upd ? ' upd' : ''}`}> · {note.text}</span>}
          </>
        )}
      </button>
      {open && (
        <div ref={menu} className="tw-menu" role="menu" aria-label={t('machines.menu.label', { name: r.name })} onKeyDown={menuKeys}>
          <div className="tw-mh">
            <b>{r.name}</b>
            {info(r)}
            {reason && <span className="mg-blocked">{reason}</span>}
            {isManaged(r) && <WakeReasons m={r.managed} onOpen={() => setOpen(false)} />}
          </div>
          {ITEMS.map(entry)}
          {/* spec machine-terminal and «Ручное усыпление машины»: a managed machine has the terminal and «Усыпить машину», not the folder picker */}
          {managed && terminalOffered(r) && (
            <button type="button" role="menuitem" onClick={() => act({ needsOnline: false, icon: 'term', run: x => openTerminalTab(x.id) })}>
              <span className="tw-mi">{menuIcon('term')}</span>
              {t('managed.menu.terminal')}
            </button>
          )}
          {isManaged(r) && machineUp(r) && (
            <button type="button" role="menuitem" onClick={() => act({ needsOnline: true, icon: 'sleep', run: x => void requestMachineSleep(x.id, x.name) })}>
              <span className="tw-mi">{menuIcon('sleep')}</span>
              {t('managed.menu.sleep')}
            </button>
          )}
          {!managed && (
            <button
              type="button"
              role="menuitem"
              className={r.online ? undefined : 'dis'}
              aria-disabled={!r.online || undefined}
              onClick={() => act({ needsOnline: true, icon: 'files', run: () => setPicking(true) })}
            >
              <span className="tw-mi">{menuIcon('files')}</span>
              {t('machines.menu.defaultDir')}
            </button>
          )}
          <hr />
          <button
            type="button"
            role="menuitem"
            onClick={() =>
              act({
                needsOnline: false,
                icon: 'cfg',
                run: x => openMachineSettings(x.id),
              })
            }
          >
            <span className="tw-mi">{menuIcon('cfg')}</span>
            {t('machines.menu.settings')}
          </button>
        </div>
      )}
      {picking && <DefaultDirPicker runner={r} onClose={() => setPicking(false)} />}
    </span>
  );
}
