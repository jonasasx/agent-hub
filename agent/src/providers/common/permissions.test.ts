import { describe, expect, it } from 'vitest';
import { permissionModeSchema } from '@agent-hub/shared';
import { normalizePermissionMode } from './permissions.js';

describe('normalizePermissionMode', () => {
  it('keeps the four base modes', () => {
    for (const mode of ['default', 'acceptEdits', 'bypassPermissions', 'plan'] as const) expect(normalizePermissionMode(mode)).toBe(mode);
  });

  it('sends dontAsk and auto to default, the same for every provider', () => {
    expect(normalizePermissionMode('dontAsk')).toBe('default');
    expect(normalizePermissionMode('auto')).toBe('default');
  });

  it('answers with a base mode for every mode of the hub', () => {
    for (const mode of permissionModeSchema.options) expect(['default', 'acceptEdits', 'bypassPermissions', 'plan']).toContain(normalizePermissionMode(mode));
  });
});
