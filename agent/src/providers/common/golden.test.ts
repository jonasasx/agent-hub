// provider-unification 5.1/5.3: the composition of the system text and the mode mappings give byte for byte what they gave
// before they moved to providers/common. The fixtures in ./golden were written by the code of 5ad96e70, not by the current code.
// One change is deliberate (5.4, the product owner's decision): `qwen|dontAsk` and `qwen|auto` were "auto-edit" and are now
// "default", as Codex has always had them — every provider takes these two modes as `default`, the mode with the fewest rights.
// The interface offers neither mode (UI_PERMISSION_MODES has four), so users see no change.
import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { permissionModeSchema } from '@agent-hub/shared';
import { systemPromptAppend } from '../../sessions/manager.js';
import { CodexProvider, policyOf } from '../codex/provider.js';
import { QwenProvider, qwenModeOf } from '../qwen/provider.js';

const fixture = (name: string): Record<string, unknown> => JSON.parse(readFileSync(new URL(`./golden/${name}`, import.meta.url), 'utf8')) as Record<string, unknown>;
const golden = fixture('system-append.json') as Record<string, string>;
const bools = [false, true];

function combinations(): Array<{ key: string; peers: boolean; spawn: boolean; projects: boolean; catalog: string; machine: string }> {
  const out = [];
  for (const peers of bools)
    for (const spawn of bools)
      for (const projects of bools)
        for (const catalog of ['', 'CATALOG TEXT'])
          for (const machine of ['', 'MACHINE LINE']) {
            out.push({ key: `peers=${peers};spawn=${spawn};projects=${projects};catalog=${catalog ? 1 : 0};machine=${machine ? 1 : 0}`, peers, spawn, projects, catalog, machine });
          }
  return out;
}

describe('system text: the same bytes as before the move to common', () => {
  const codex = Object.create(CodexProvider.prototype) as { developerInstructions(...a: unknown[]): string };
  const qwen = Object.create(QwenProvider.prototype) as { systemAppend(...a: unknown[]): string };

  it('has 32 combinations for Claude and 64 for each of Codex and Qwen', () => {
    expect(Object.keys(golden).filter(k => k.startsWith('claude|'))).toHaveLength(32);
    expect(Object.keys(golden).filter(k => k.startsWith('codex|'))).toHaveLength(64);
    expect(Object.keys(golden).filter(k => k.startsWith('qwen|'))).toHaveLength(64);
  });

  it.each(combinations())('Claude: $key', c => {
    expect(systemPromptAppend(c.peers, c.spawn, c.catalog, c.projects, c.machine)).toBe(golden[`claude|${c.key}`]);
  });

  it.each(combinations())('Codex: $key', c => {
    for (const mode of ['default', 'plan']) expect(codex.developerInstructions(c.peers, mode, c.spawn, c.catalog, c.projects, c.machine)).toBe(golden[`codex|${mode}|${c.key}`]);
  });

  it.each(combinations())('Qwen: $key', c => {
    for (const mode of ['default', 'plan']) expect(qwen.systemAppend(c.peers, mode, c.spawn, c.catalog, c.projects, c.machine)).toBe(golden[`qwen|${mode}|${c.key}`]);
  });
});

describe('permission modes: the same outputs as before the common normalisation', () => {
  const policy = fixture('policy.json');

  it('covers the six modes of the hub', () => {
    expect(permissionModeSchema.options).toHaveLength(6);
  });

  it.each(permissionModeSchema.options)('%s', mode => {
    expect(qwenModeOf(mode)).toBe(policy[`qwen|${mode}`]);
    for (const platform of ['linux', 'win32'] as const) expect(policyOf(mode, '/w', platform)).toEqual(policy[`codex|${mode}|${platform}`]);
  });
});
