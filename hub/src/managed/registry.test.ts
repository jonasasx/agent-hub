// compute-providers 3.1 (design D1): loading provider modules — a loaded module, a module that throws at import, another version of the contract, an
// incomplete provider, a repeated id. Requirement: Провайдеры управляемых машин и модули
import { fileURLToPath, pathToFileURL } from 'node:url';
import { describe, expect, it } from 'vitest';
import { ManagedProviderRegistry, moduleSpecifier } from './registry.js';
import { checkSettings, providerProblem, secretFields } from './provider.js';

const fixture = (name: string) => fileURLToPath(new URL(`./fixtures/${name}`, import.meta.url));

function logSink() {
  const lines: Array<{ level: string; obj: Record<string, unknown>; msg: string }> = [];
  const at = (level: string) => (obj: Record<string, unknown>, msg: string) => lines.push({ level, obj, msg });
  return { lines, log: { info: at('info'), warn: at('warn'), error: at('error') } as never };
}

describe('ManagedProviderRegistry', () => {
  it('loads a module of contract 1 and logs its providers', async () => {
    const { lines, log } = logSink();
    const reg = new ManagedProviderRegistry();
    await reg.load([fixture('provider-ok.mjs')], log);
    expect(reg.get('example')?.label).toBe('Example');
    expect(reg.views()).toEqual([{ id: 'example', label: 'Example', settingsSchema: expect.objectContaining({ type: 'object' }) }]);
    expect(lines).toEqual([{ level: 'info', obj: { module: fixture('provider-ok.mjs'), providers: ['example'] }, msg: 'managed provider module loaded' }]);
  });

  it('skips a module that throws at import, of another contract, with an incomplete provider or a repeated id; the others load', async () => {
    const { lines, log } = logSink();
    const reg = new ManagedProviderRegistry();
    const names = ['provider-throws.mjs', 'provider-contract2.mjs', 'provider-incomplete.mjs', 'provider-ok.mjs', 'provider-duplicate.mjs'].map(fixture);
    await reg.load(names, log);
    expect(reg.list().map(p => p.id)).toEqual(['example']);
    const errors = lines.filter(l => l.level === 'error');
    expect(errors.map(e => e.obj.module)).toEqual([names[0], names[1], names[2], names[4]]);
    expect(String(errors[0]!.obj.err)).toMatch(/boom at import/);
    expect(String(errors[1]!.obj.err)).toMatch(/contract 2/);
    expect(String(errors[2]!.obj.err)).toMatch(/no method destroy/);
    expect(String(errors[3]!.obj.err)).toMatch(/example is already taken/);
    expect(errors.every(e => e.msg === 'managed provider module failed to load')).toBe(true);
  });

  it('a missing module is an error in the log, not a crash', async () => {
    const { lines, log } = logSink();
    const reg = new ManagedProviderRegistry();
    await reg.load(['@agent-hub/no-such-provider-module'], log);
    expect(reg.list()).toEqual([]);
    expect(lines[0]?.level).toBe('error');
  });

  it('the built-in providers come first; a module cannot take their id', async () => {
    const { lines, log } = logSink();
    const mod = (await import(pathToFileURL(fixture('provider-ok.mjs')).href)) as { providers: object[] };
    const builtIn = { ...mod.providers[0] } as never;
    const reg = new ManagedProviderRegistry([builtIn]);
    await reg.load([fixture('provider-ok.mjs')], log);
    expect(reg.list()).toHaveLength(1);
    expect(lines[0]?.level).toBe('error');
  });

  it('paths are imported as file URLs, names as packages', () => {
    expect(moduleSpecifier('some-package')).toBe('some-package');
    expect(moduleSpecifier(fixture('provider-ok.mjs'))).toMatch(/^file:\/\//);
    expect(moduleSpecifier('./x.mjs')).toMatch(/^file:\/\//);
  });
});

describe('provider contract helpers', () => {
  const schema = {
    type: 'object' as const,
    properties: {
      endpoint: { type: 'string' as const, minLength: 3 },
      size: { type: 'integer' as const, minimum: 1, maximum: 8 },
      zone: { type: 'string' as const, enum: ['a', 'b'] },
      gpu: { type: 'boolean' as const },
      apiKey: { type: 'string' as const, 'x-secret': true },
    },
    required: ['endpoint', 'apiKey'],
  };

  it('checks the settings by the schema: types, bounds, enums, required fields', () => {
    expect(checkSettings(schema, { endpoint: 'https://x', size: '4', zone: 'a', gpu: false, apiKey: 'k' })).toEqual({ endpoint: 'https://x', size: 4, zone: 'a', gpu: false, apiKey: 'k' });
    expect(() => checkSettings(schema, { endpoint: 'https://x', other: 1, apiKey: 'k' })).toThrow(/unknown setting other/);
    expect(() => checkSettings(schema, { endpoint: 'https://x', size: 9, apiKey: 'k' })).toThrow(/at most 8/);
    expect(() => checkSettings(schema, { endpoint: 'https://x', size: 1.5, apiKey: 'k' })).toThrow(/integer/);
    expect(() => checkSettings(schema, { endpoint: 'https://x', zone: 'c', apiKey: 'k' })).toThrow(/one of a, b/);
    expect(() => checkSettings(schema, { endpoint: 'https://x', gpu: 'yes', apiKey: 'k' })).toThrow(/true or false/);
    expect(() => checkSettings(schema, { endpoint: 'ab', apiKey: 'k' })).toThrow(/too short/);
    expect(() => checkSettings(schema, { endpoint: 'https://x' })).toThrow(/apiKey is required/);
    // a stored secret counts as given when the form leaves it empty
    expect(checkSettings(schema, { endpoint: 'https://x', apiKey: '' }, { secretsKept: ['apiKey'] })).toEqual({ endpoint: 'https://x' });
  });

  it('names the secret fields and finds what a provider lacks', () => {
    expect(secretFields(schema)).toEqual(['apiKey']);
    expect(providerProblem(null)).toBe('not an object');
    expect(providerProblem({ id: 'Bad Id' })).toMatch(/id must be/);
    expect(providerProblem({ id: 'ok', label: 'Ok', settingsSchema: { type: 'object', properties: { a: { type: 'array' } } } })).toMatch(/unsupported type/);
  });
});
