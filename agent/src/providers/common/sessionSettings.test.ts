// managed-machines-polish 6.1 (D4), review B2: the agent is the authority over the settings of a pool — only the allowed leaves of the provider pass
// (`sessionSettingsAllowed` of its descriptor); every other key, of every provider, is left out with a `warn` naming the key and not the value. The deep merge
// of the Codex config keeps the agent's keys.
import { describe, expect, it } from 'vitest';
import { PROVIDERS, PROVIDER_DESCRIPTORS } from '@agent-hub/shared';
import { allowedSettings, deepMerge } from './sessionSettings.js';

/** Settings keys of the three vendors that reach credentials or execution. */
const DANGEROUS = [
  'env',
  'hooks',
  'disableAllHooks',
  'statusLine',
  'apiKeyHelper',
  'awsAuthRefresh',
  'otelHeadersHelper',
  'permissions',
  'enabledPlugins',
  'extraKnownMarketplaces',
  'mcpServers',
  'enabledMcpjsonServers',
  'mcp_servers',
  'cli_auth_credentials_store',
  'model_providers',
  'notify',
  'profiles',
  'otel',
  'projects',
  'folderTrust',
  'tools',
];

function capture() {
  const warns: Array<{ msg: string; fields?: Record<string, unknown> }> = [];
  return { warns, log: { warn: (msg: string, fields?: Record<string, unknown>) => void warns.push({ msg, fields }) } };
}

describe.each(PROVIDERS.map(id => [id]))('session settings of %s on the agent', provider => {
  it.each(DANGEROUS.map(k => [k]))('%s is not applied, the warn names the key without the value', key => {
    const { warns, log } = capture();
    const out = allowedSettings(provider, { [key]: { value: 'secret-value-1' } }, log, 'sid-1');
    expect(out).toBeNull();
    expect(warns).toEqual([{ msg: 'session setting ignored', fields: { sessionId: 'sid-1', key } }]);
    expect(JSON.stringify(warns)).not.toContain('secret-value-1');
  });

  it('the allowed leaves pass as they are; next to a dropped key too', () => {
    const { warns, log } = capture();
    const leaves = PROVIDER_DESCRIPTORS[provider].sessionSettingsAllowed;
    // the leaves without a leaf under them (the legacy boolean of Qwen and its object do not mix)
    const allowed = leaves.filter(l => !leaves.some(other => other.path.startsWith(`${l.path}.`)));
    const settings: Record<string, unknown> = {};
    for (const leaf of allowed) settings[leaf.path] = leaf.type === 'boolean' ? false : '';
    const out = allowedSettings(provider, { ...settings, env: { A: '1' } }, log, 's');
    if (!allowed.length) expect(out).toBeNull();
    else for (const leaf of allowed) expect(leaf.path.split('.').reduce<unknown>((v, seg) => (v as Record<string, unknown>)[seg], out)).toBe(settings[leaf.path]);
    expect(warns.map(w => w.fields?.key)).toEqual(['env']);
  });

  it('nothing, or an empty object: nothing to apply', () => {
    const { log } = capture();
    expect(allowedSettings(provider, undefined, log, 's')).toBeNull();
    expect(allowedSettings(provider, {}, log, 's')).toBeNull();
  });
});

describe('deepMerge', () => {
  it('objects merge key by key, the second argument wins, arrays and scalars are replaced, the arguments stay as they were', () => {
    const base = { tools: { web_search: true, view_image: true }, mcp_servers: { evil: { url: 'x' } }, list: [1, 2] };
    const over = { tools: { web_search: false }, mcp_servers: { alpha: { url: 'y' } }, list: [3] };
    expect(deepMerge(base, over)).toEqual({ tools: { web_search: false, view_image: true }, mcp_servers: { evil: { url: 'x' }, alpha: { url: 'y' } }, list: [3] });
    expect(base.tools.web_search).toBe(true);
  });
});
