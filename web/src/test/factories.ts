// Test data builders for component tests.
import { vi } from 'vitest';
import type { McpImportPreviewResponse } from '../api/mcpRegistryTypes';
import { MACHINE_LOGIN_PROVIDER, legacyCapabilities, type Provider, type ProviderCapabilities, type RunnerProviderView, type RunnerView, type SessionView } from '../api/types';
import { useStore } from '../store';
import { resetWindowMirror } from '../features/workspace/windowState';
import { resetAttachments } from '../features/images/attachments';
import { cancelSidebarRefresh } from '../features/workspace/actions';
import { useLightbox } from '../features/images/ImagePreview';

/** A record of a provider in `RunnerView.providerRegistry`: signed in, no models, the capabilities given (none by default). */
export const providerRecord = (id: Provider, over: Partial<RunnerProviderView> = {}): RunnerProviderView => ({ id, version: '1.0.0', login: 'ok', capabilities: {}, ...over });

/**
 * The registry the hub builds for a runner of the legacy fields (`runnerProviders`, hub/src/runners/providerRegistry.ts): the
 * machine-login provider from `claudeLogin`, the others from `providers`, capabilities by the agent's protocol version.
 */
function registryOf(r: RunnerView): RunnerProviderView[] {
  const out: RunnerProviderView[] = [];
  if (r.claudeLogin) out.push({ id: MACHINE_LOGIN_PROVIDER, version: r.claudeVersion, login: r.claudeLogin, capabilities: legacyCapabilities(MACHINE_LOGIN_PROVIDER, r.protocolVersion) });
  for (const p of r.providers ?? [])
    out.push({
      id: p.id,
      version: p.version,
      login: p.login,
      ...(p.account ? { account: p.account } : {}),
      ...(p.models ? { models: p.models } : {}),
      capabilities: legacyCapabilities(p.id, r.protocolVersion),
    });
  return out;
}

/** A runner whose registry carries explicit records (and the given capabilities per record). */
export const withRegistry = (r: RunnerView, records: Array<RunnerProviderView | [Provider, ProviderCapabilities, Partial<RunnerProviderView>?]>): RunnerView => ({
  ...r,
  providerRegistry: records.map(x => (Array.isArray(x) ? providerRecord(x[0], { capabilities: x[1], ...(x[2] ?? {}) }) : x)),
});

export const runner = (over: Partial<RunnerView> = {}): RunnerView => {
  const r = runnerBase(over);
  return over.providerRegistry ? r : { ...r, providerRegistry: registryOf(r) };
};

const runnerBase = (over: Partial<RunnerView> = {}): RunnerView => ({
  id: 'x1',
  name: 'X1',
  kind: 'machine',
  os: 'Windows 11 Pro',
  online: true,
  lastSeenAt: new Date().toISOString(),
  agentVersion: '0.2.0',
  claudeVersion: '2.1.296',
  protocolVersion: '1.0',
  incompatible: false,
  defaultDir: 'C:\\Users\\alice\\vault',
  homeDir: 'C:\\Users\\alice',
  ...over,
});

export const RUNNERS = [
  runner(),
  runner({ id: 'hp', name: 'HP', online: false, lastSeenAt: '2026-10-25T06:41:00Z' }),
  runner({ id: 'vm', name: 'ВМ .3', os: 'Ubuntu 24.04', defaultDir: '/home/ubuntu/vault', homeDir: '/home/ubuntu' }),
];

let n = 0;
export const session = (over: Partial<SessionView> = {}): SessionView => {
  n += 1;
  return {
    id: `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`,
    title: `Сессия ${n}`,
    provider: 'claude',
    runnerId: 'x1',
    cwd: 'C:\\Users\\alice\\vault',
    status: 'waiting',
    unread: false,
    processAlive: true,
    source: 'hub',
    isHubManaged: true,
    isCron: false,
    remoteControl: false,
    originSource: over.source ?? 'hub',
    readOnlyReason: null,
    project: { id: null, title: 'Без проекта', colorKey: 'none', path: '' },
    projectSource: 'none',
    projectEvidence: null,
    forkOf: null,
    permissionMode: 'bypassPermissions',
    model: 'opus',
    idleTimeoutMin: null,
    effectiveIdleTimeoutMin: 30,
    sleepsAt: null,
    lastInputAt: null,
    lastTurnEndAt: null,
    sleptAt: null,
    lastEventAt: new Date(Date.now() - n * 60_000).toISOString(),
    lastExternalWriteAt: null,
    createdAt: new Date(Date.now() - n * 60_000 - 1000).toISOString(),
    ...over,
  };
};

export type Route = (init?: RequestInit, url?: string) => { status: number; body?: unknown };

/** Import preview of a machine's MCP configs (change `mcp-hub-only`); empty by default — nothing found on the machine. */
export const mcpImportPreview = (over: Partial<McpImportPreviewResponse> = {}): McpImportPreviewResponse => ({
  importId: 'c8d7b95d-6fd7-44be-9d44-4bcf4f0c89ad',
  machineId: 'r-abc',
  revision: 1,
  servers: [],
  secretsCaptured: 0,
  warnings: [],
  notices: [],
  ...over,
});

/** Stubs fetch with routes matched by `METHOD path-prefix` or `path-prefix`; returns the recorded calls. */
export function mockFetch(routes: Record<string, Route>) {
  const calls: Array<{ url: string; method: string; body: unknown }> = [];
  vi.stubGlobal(
    'fetch',
    vi.fn(async (url: string, init?: RequestInit) => {
      const method = init?.method ?? 'GET';
      calls.push({ url, method, body: init?.body ? JSON.parse(String(init.body)) : undefined });
      const key = Object.keys(routes)
        .filter(k => {
          const [m, p] = k.includes(' ') ? k.split(' ') : [null, k];
          return (!m || m === method) && url.startsWith(p!);
        })
        .sort((a, b) => b.length - a.length)[0];
      const r = key ? routes[key]!(init, url) : { status: 404, body: { error: 'not_found' } };
      return new Response(r.status === 204 ? null : JSON.stringify(r.body ?? {}), { status: r.status, headers: { 'content-type': 'application/json' } });
    }),
  );
  return calls;
}

/** A signed-in user of the given id (what the per-user browser storage keys on). */
export function signInAs(id: string) {
  useStore.setState({
    auth: {
      kind: 'signed_in',
      me: {
        user: { id, email: `${id}@example.com`, role: 'user', name: null, provider: 'google' },
        vapidPublicKey: null,
        voiceInput: false,
        voiceTalk: false,
        locale: null,
        accountUrl: null,
        singleProvider: null,
      },
    },
  });
}

export function resetStore() {
  useStore.setState(useStore.getInitialState(), true);
  resetWindowMirror();
  sessionStorage.removeItem('agenthub.tabkinds.v1');
  resetAttachments();
  cancelSidebarRefresh();
  useLightbox.setState({ pics: [], index: 0, open: false });
}
