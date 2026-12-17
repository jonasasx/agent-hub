// The scheduled work of a Claude Code session (change compute-providers, design D6): the `Stop` hook of the Agent SDK carries `session_crons`
// (CronCreate, ScheduleWakeup, /loop) at the end of every turn; the agent sends the whole list to the hub as `session.scheduled`. A list that
// is not empty keeps the session — and a managed machine — awake. The hub gets an empty list when the process ends.
// Requirement (background-tasks): Запланированная работа держит сессию бодрой
import type { HookCallback, HookCallbackMatcher, Options } from '@anthropic-ai/claude-agent-sdk';
import { SCHEDULED_ITEMS_MAX, scheduledItemSchema, type ScheduledItem } from '@agent-hub/shared';

/** The first characters of the prompt of an item the hub keeps. */
export const SCHEDULED_PROMPT_MAX = 200;

/** `session_crons` of the SDK (`SessionCronSummary`: id, schedule, recurring, prompt) as the items of the protocol; a malformed entry is dropped. */
export function scheduledItems(crons: unknown): ScheduledItem[] {
  if (!Array.isArray(crons)) return [];
  const items: ScheduledItem[] = [];
  for (const raw of crons) {
    const c = (raw ?? {}) as { id?: unknown; schedule?: unknown; recurring?: unknown; prompt?: unknown };
    const parsed = scheduledItemSchema.safeParse({
      id: typeof c.id === 'string' ? c.id.slice(0, 200) : c.id,
      cron: typeof c.schedule === 'string' ? c.schedule.slice(0, 200) : c.schedule,
      recurring: c.recurring === true,
      prompt: typeof c.prompt === 'string' ? c.prompt.slice(0, SCHEDULED_PROMPT_MAX) : '',
    });
    if (parsed.success) items.push(parsed.data);
    if (items.length >= SCHEDULED_ITEMS_MAX) break;
  }
  return items;
}

/** The hook that reads `session_crons` of every `Stop` of the process; it never changes what the CLI does (an empty output). */
export function scheduledStopHook(onItems: (items: ScheduledItem[]) => void): HookCallbackMatcher {
  const hook: HookCallback = async input => {
    if (input.hook_event_name === 'Stop') onItems(scheduledItems((input as { session_crons?: unknown }).session_crons));
    return {};
  };
  return { hooks: [hook] };
}

/** The hooks of the options with ours added to `Stop`: the hooks of the caller (tests) stay. */
export function withScheduledHook(hooks: Options['hooks'] | undefined, matcher: HookCallbackMatcher): NonNullable<Options['hooks']> {
  return { ...(hooks ?? {}), Stop: [...(hooks?.Stop ?? []), matcher] };
}
