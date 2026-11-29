// provider-unification 7.3: the registry servers of a session without those switched off for it (`mcpDisabled`).
import { describe, expect, it } from 'vitest';
import { sessionRegistryServers, type SessionServersInput } from './mcpServers.js';

const MACHINE = '00000000-0000-4000-8000-0000000000a1';
const SESSION = '00000000-0000-4000-8000-0000000000c1';
const id = (n: number) => `00000000-0000-4000-8000-0000000001${String(n).padStart(2, '0')}`;
const server = (n: number, name: string) => ({
  id: id(n),
  name,
  enabled: true,
  transport: 'http',
  mode: 'remote',
  url: `https://mcp${n}.example.test/mcp`,
  machineScope: { allMachines: true, machineIds: [] },
  projectIds: [],
  revision: 1,
  secrets: [],
});
const input = (disabled?: string[]): SessionServersInput => ({
  registry: { protocol: '1.13', revision: 1, generatedAt: 1, registryEnabled: true, servers: [server(1, 'alpha'), server(2, 'beta'), server(3, 'gamma')] } as never,
  hubProtocol: '1.21',
  gateway: { url: 'http://127.0.0.1:4321/mcp', authorize: (serverId, sessionId) => `tok-${serverId.slice(-3)}-${sessionId.slice(-3)}` },
  machineId: MACHINE,
  projectId: undefined,
  sessionId: SESSION,
  ...(disabled ? { disabled } : {}),
});
const names = (i: SessionServersInput) => sessionRegistryServers(i).servers.map(s => s.name);

describe('sessionRegistryServers: servers switched off for the session', () => {
  it('an empty set gives the same list as no set', () => {
    expect(sessionRegistryServers(input([]))).toEqual(sessionRegistryServers(input()));
    expect(names(input())).toEqual(['alpha', 'beta', 'gamma']);
  });

  it('leaves out the servers named, keeps the order of the rest, ignores a name the registry does not have', () => {
    expect(names(input(['beta', 'no-such-server']))).toEqual(['alpha', 'gamma']);
    expect(names(input(['alpha', 'beta', 'gamma']))).toEqual([]);
    expect(sessionRegistryServers(input(['alpha'])).registryMode).toBe(true);
  });

  it('the built-in agent-hub is not a registry server: naming it changes nothing', () => {
    expect(names(input(['agent-hub']))).toEqual(['alpha', 'beta', 'gamma']);
  });

  // provider-unification L6: the built-in server of the same name shadows a registry one in every vendor's configuration
  it('a registry server named agent-hub is left out and gets no bearer', () => {
    const issued: string[] = [];
    const i = input();
    (i.registry as unknown as { servers: unknown[] }).servers.push(server(4, 'agent-hub'));
    i.gateway = {
      url: 'http://127.0.0.1:4321/mcp',
      authorize: (serverId: string) => {
        issued.push(serverId);
        return 'tok';
      },
    };
    expect(names(i)).toEqual(['alpha', 'beta', 'gamma']);
    expect(issued).toEqual([id(1), id(2), id(3)]);
  });
});
