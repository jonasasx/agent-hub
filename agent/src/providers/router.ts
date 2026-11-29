// Routes the hub's commands to the provider of the session (change agent-providers, design D1). Every provider is routed the
// same way (provider-unification 5.4): by the provider the command names, by the session it runs, by the request it waits for;
// the commands of the machine go to the machine's handler.
import {
  MACHINE_LOGIN_PROVIDER,
  providerSchema,
  usesMachineLogin,
  type ClaudeStatus,
  type HubMessage,
  type LiveSessionState,
  type Provider,
  type ProviderRegistryEntry,
  type ProviderStatus,
} from '@agent-hub/shared';
import { CmdError } from './common/errors.js';
import {
  hasDeviceLogin,
  hasEffortControl,
  hasMcpPanel,
  hasSubscriptionHomes,
  hasUtilityTurn,
  isDeviceLoginCommand,
  isEffortCommand,
  isMcpPanelCommand,
  isSubscriptionHomesCommand,
  isUtilityCommand,
  type MachineHandler,
  type SessionProvider,
} from './types.js';

/** Commands that name their provider in the payload. */
const BY_PAYLOAD = new Set(['session.start', 'session.resume', 'session.fork', 'provider.login.start', 'provider.login.cancel', 'provider.logout', 'provider.credentials.sync', 'utility.generate']);
/** Commands of the machine, not of a provider. */
const MACHINE = new Set(['fs.stat', 'fs.list-dirs', 'attachments.fetch', 'handoff.generate', 'mcp.machine.probe']);

export class ProviderRouter {
  private readonly byId = new Map<Provider, SessionProvider>();

  constructor(
    providers: SessionProvider[],
    private readonly machine: MachineHandler,
  ) {
    for (const p of providers) this.byId.set(p.id, p);
  }

  get(id: Provider): SessionProvider | undefined {
    return this.byId.get(id);
  }

  handle(m: HubMessage): Promise<unknown> {
    // provider-parity R3: a machine without the provider has no homes of its subscriptions to remove
    if (isSubscriptionHomesCommand(m) && !this.byId.has(m.payload.provider)) return Promise.resolve({ removed: 0, deferred: 0 });
    try {
      return this.dispatch(m);
    } catch (err) {
      return Promise.reject(err);
    }
  }

  private dispatch(m: HubMessage): Promise<unknown> {
    if (MACHINE.has(m.type)) return this.machine.handle(m);
    const p = this.route(m);
    if (isEffortCommand(m)) return hasEffortControl(p) ? p.setEffort(m) : unsupported(p, m);
    if (isMcpPanelCommand(m)) return hasMcpPanel(p) ? p.mcpPanel(m) : unsupported(p, m);
    if (isDeviceLoginCommand(m)) return hasDeviceLogin(p) ? p.deviceLogin(m) : unsupported(p, m);
    if (isSubscriptionHomesCommand(m)) return hasSubscriptionHomes(p) ? p.syncCredentials(m) : unsupported(p, m);
    if (isUtilityCommand(m)) return hasUtilityTurn(p) ? p.utilityGenerate(m) : unsupported(p, m);
    // the limits of a subscription: only a provider that reports a way to read them (capability `limits`)
    if (m.type === 'limits.probe' && !p.capabilities().limits) return unsupported(p, m);
    return p.handle(m);
  }

  /** The provider of a hub command that is not the machine's. */
  private route(m: HubMessage): SessionProvider {
    const payload = m.payload as { provider?: unknown; sessionId?: unknown; requestId?: unknown };
    if (BY_PAYLOAD.has(m.type)) return this.named(payload.provider);
    if (m.type === 'limits.probe') return this.named(m.payload.subscription.provider);
    if (m.type === 'permission.response') {
      for (const p of this.byId.values()) if (p.ownsRequest?.(m.payload.requestId)) return p;
    } else if (typeof payload.sessionId === 'string') {
      for (const p of this.byId.values()) if (p.has(payload.sessionId)) return p;
    }
    // no provider runs the session or waits for the request: the answer (not_running, or nothing) comes from the same provider as before 1.10
    return this.named(undefined);
  }

  private named(provider: unknown): SessionProvider {
    // a hub before 1.10 names no provider in its commands (and before provider-parity none in a subscription): it meant the
    // provider of the machine's login
    const parsed = providerSchema.safeParse(provider ?? MACHINE_LOGIN_PROVIDER);
    const p = parsed.success ? this.byId.get(parsed.data) : undefined;
    if (!p) throw new CmdError('provider_unavailable', `provider ${String(provider ?? MACHINE_LOGIN_PROVIDER)} is not available on this machine`);
    return p;
  }

  liveSessions(): Array<{ sessionId: string; state: LiveSessionState }> {
    return [...this.byId.values()].flatMap(p => p.liveSessions());
  }

  async stopAll(graceMs?: number): Promise<void> {
    await Promise.all([...this.byId.values()].map(p => p.stopAll(graceMs)));
  }

  onWelcome(): void {
    for (const p of this.byId.values()) p.onWelcome?.();
  }

  /**
   * hello/agent.status `providerRegistry` (1.23): every provider of the machine, with what its adapter does now. A provider that
   * signs in with the machine's account comes from the machine login check (`hello.claude`); no entry while that is unknown. The
   * other providers — their status (null: not installed, no entry).
   */
  registry(machineLogin: ClaudeStatus | undefined): ProviderRegistryEntry[] {
    return [...this.byId.values()].flatMap(p => {
      const capabilities = p.capabilities();
      if (usesMachineLogin(p.id)) {
        const models = p.reportedModels?.();
        return machineLogin ? [{ id: p.id, version: machineLogin.version, login: machineLogin.login, ...(models?.length ? { models } : {}), capabilities }] : [];
      }
      const s = p.status?.();
      return s ? [{ ...s, id: p.id, capabilities }] : [];
    });
  }

  /** hello.providers: the other providers installed on the machine. */
  statuses(): ProviderStatus[] {
    return [...this.byId.values()].flatMap(p => {
      const s = p.status?.();
      return s ? [s] : [];
    });
  }
}

/** A guard only: the hub does not offer a command to a provider without the capability. The same code the adapters answered before. */
function unsupported(p: SessionProvider, m: HubMessage): Promise<never> {
  return Promise.reject(new CmdError('not_implemented', `${m.type} is not supported by ${p.id} sessions`));
}
