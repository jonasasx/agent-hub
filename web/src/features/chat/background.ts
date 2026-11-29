// Moving a running command to the background (change `background-foreground-command`, design D3, D6).
// Requirement: Доступность по провайдеру и версии агента; Элементы интерфейса.
import { createContext } from 'react';
import type { HubEvent, RunnerView, SessionView } from '../../api/types';
import { providerCan } from '../providers/providers';

/** Set by the feed of a session whose running commands can go to the background; null — the action is not offered here. */
export const BackgroundContext = createContext<{ sessionId: string } | null>(null);

/**
 * The action exists for a session that runs a turn and whose provider has the capability `backgroundCommand` on this machine
 * (the registry record of the agent, or its protocol version for an old one: `providerCan`). The same test the hub makes for
 * 409 not_supported.
 */
export function canMoveToBackground(s: Pick<SessionView, 'provider' | 'processAlive' | 'status'>, runner: RunnerView | undefined): boolean {
  if (!providerCan(runner, s.provider, 'backgroundCommand')) return false;
  return s.processAlive && (s.status === 'working' || s.status === 'permission');
}

/**
 * A command that holds the turn on the foreground: Bash/PowerShell without run_in_background. Subagents (Agent/Task) are
 * not offered: what Claude Code answers to moving one was not checked on a live session (review A5).
 */
export function isMovableCall(name: string, input: unknown): boolean {
  if (name !== 'Bash' && name !== 'PowerShell') return false;
  return !(input && typeof input === 'object' && (input as { run_in_background?: unknown }).run_in_background === true);
}

/**
 * The feed has a movable command without a result yet. The SDK answers `true` to «all» even when nothing is on the
 * foreground (live check, 2026-11-29), so «Всё в фон» is shown only when there is something to move (design D6).
 */
export function hasRunningMovableCall(events: HubEvent[]): boolean {
  const running = new Set<string>();
  for (const e of events) {
    if (e.kind !== 'line') continue;
    const content = (e.line as { message?: { content?: unknown } } | null)?.message?.content;
    if (!Array.isArray(content)) continue;
    for (const b of content as Array<{ type?: string; id?: string; name?: string; input?: unknown; tool_use_id?: string }>) {
      if (b?.type === 'tool_use' && b.id && isMovableCall(String(b.name), b.input)) running.add(b.id);
      else if (b?.type === 'tool_result' && b.tool_use_id) running.delete(b.tool_use_id);
    }
  }
  return running.size > 0;
}
