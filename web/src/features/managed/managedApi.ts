/**
 * The HTTP API of managed machines and git (change compute-providers, design D13). The bodies and answers are the types of
 * `shared/src/managed.ts` and `shared/src/git.ts`; errors are `ApiError` of the hub client (`machine_busy` carries `reasons`).
 */
import { ApiError, json, request } from '../../api/client';
import type {
  GitCredentialsResponse,
  GitHostPatch,
  GitHostRequest,
  GitHostsResponse,
  GitHostView,
  GitTokenRequest,
  HomeRepoRequest,
  HomeRepoView,
  ManagedPoolCheckRequest,
  ManagedPoolCheckResult,
  ManagedDeniedResponse,
  ManagedPoolMachinesResponse,
  ManagedPoolPatch,
  ManagedPoolRequest,
  ManagedPoolsResponse,
  ManagedPoolView,
  ManagedProvidersResponse,
  WakeReason,
} from '../../api/types';

const call = <T>(path: string, method = 'GET', body?: unknown): Promise<T> => request<T>(path, body === undefined ? { method } : json(method, body));

const enc = encodeURIComponent;

/** The text of the hub for an error, or the fallback. */
export function errorText(err: unknown, fallback: string): string {
  return err instanceof ApiError && err.serverMessage ? err.serverMessage : fallback;
}

/** The reasons of a 409 `machine_busy` (D13). */
export function busyReasons(err: unknown): WakeReason[] | null {
  if (!(err instanceof ApiError) || err.code !== 'machine_busy') return null;
  const list = err.body?.reasons;
  return Array.isArray(list) ? (list as WakeReason[]) : [];
}

export const managedApi = {
  providers: () => call<ManagedProvidersResponse>('/api/managed/providers'),
  pools: () => call<ManagedPoolsResponse>('/api/managed/pools'),
  createPool: (body: ManagedPoolRequest) => call<ManagedPoolView>('/api/managed/pools', 'POST', body),
  patchPool: (id: string, body: ManagedPoolPatch) => call<ManagedPoolView>(`/api/managed/pools/${enc(id)}`, 'PATCH', body),
  deletePool: (id: string) => call<void>(`/api/managed/pools/${enc(id)}`, 'DELETE'),
  checkPool: (body: ManagedPoolCheckRequest) => call<ManagedPoolCheckResult>('/api/managed/pools/check', 'POST', body),
  /** managed-open-access: the pools the user has no access to and the administrator explained to him; an older hub answers 404 (the caller reads it as none). */
  denied: () => call<ManagedDeniedResponse>('/api/managed/denied'),
  poolMachines: (id: string) => call<ManagedPoolMachinesResponse>(`/api/managed/pools/${enc(id)}/machines`),
  /** «Усыпить машину»: 202 `{ok}`; 409 `machine_busy {reasons}` unless `force`. */
  sleepMachine: (runnerId: string, force = false) => call<{ ok: boolean }>(`/api/managed/machines/${enc(runnerId)}/sleep`, 'POST', force ? { force: true } : {}),
  /** «Удалить машину и диск»: 409 `machine_busy {reasons}` while something keeps the machine awake, unless `force`. */
  deleteMachine: (runnerId: string, force = false) => call<void>(`/api/managed/machines/${enc(runnerId)}${force ? '?force=true' : ''}`, 'DELETE'),

  gitHosts: () => call<GitHostsResponse>('/api/git/hosts'),
  createGitHost: (body: GitHostRequest) => call<GitHostView>('/api/git/hosts', 'POST', body),
  patchGitHost: (id: string, body: GitHostPatch) => call<GitHostView>(`/api/git/hosts/${enc(id)}`, 'PATCH', body),
  deleteGitHost: (id: string) => call<void>(`/api/git/hosts/${enc(id)}`, 'DELETE'),
  gitCredentials: () => call<GitCredentialsResponse>('/api/git/credentials'),
  putGitToken: (hostId: string, body: GitTokenRequest) => call<void>(`/api/git/credentials/${enc(hostId)}`, 'PUT', body),
  deleteGitCredential: (hostId: string) => call<void>(`/api/git/credentials/${enc(hostId)}`, 'DELETE'),
  homeRepo: () => call<HomeRepoView>('/api/preferences/home-repo'),
  setHomeRepo: (body: HomeRepoRequest) => call<HomeRepoView>('/api/preferences/home-repo', 'PUT', body),
};

/** The address «Войти через GitLab» opens: the hub redirects to the authorization of the host (D8). */
export const gitOAuthStartUrl = (hostId: string): string => `/git/oauth/start?hostId=${enc(hostId)}`;
