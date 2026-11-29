// The permission modes of the hub, reduced to the four a vendor maps (change provider-unification, D2).
import type { PermissionMode } from '@agent-hub/shared';

export type BaseMode = 'default' | 'acceptEdits' | 'bypassPermissions' | 'plan';

/**
 * `dontAsk` and `auto` come only from an old transcript or a native Claude Code mode (the interface offers neither); every
 * provider takes them as `default`, the nearest mode with the fewest rights (provider-unification 5.4).
 */
export function normalizePermissionMode(mode: PermissionMode): BaseMode {
  return mode === 'dontAsk' || mode === 'auto' ? 'default' : mode;
}
