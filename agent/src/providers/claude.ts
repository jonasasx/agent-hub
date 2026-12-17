// Claude Code as a provider (change agent-providers, design D1): the existing SessionManager behind the interface,
// its behaviour unchanged.
import type { HubMessage, ReportedCapabilities } from '@agent-hub/shared';
import type { ClaudeModels } from '../sessions/claudeModels.js';
import type { SessionManager } from '../sessions/manager.js';
import type { EffortCommand, EffortControl, McpPanel, McpPanelCommand, SessionProvider, UtilityCommand, UtilityTurn } from './types.js';

export class ClaudeProvider implements SessionProvider, EffortControl, McpPanel, UtilityTurn {
  readonly id = 'claude' as const;

  constructor(
    readonly manager: SessionManager,
    private readonly claudeModels?: ClaudeModels,
  ) {}

  handle(m: HubMessage): Promise<unknown> {
    return this.manager.handle(m);
  }

  setEffort(m: EffortCommand): Promise<unknown> {
    return this.manager.handle(m);
  }

  mcpPanel(m: McpPanelCommand): Promise<unknown> {
    return this.manager.handle(m);
  }

  utilityGenerate(m: UtilityCommand): Promise<{ text: string }> {
    return this.manager.utilityGenerate(m.payload);
  }

  has(sessionId: string): boolean {
    return this.manager.has(sessionId);
  }

  ownsRequest(requestId: string): boolean {
    return this.manager.ownsRequest(requestId);
  }

  liveSessions() {
    return this.manager.liveSessions();
  }

  stopAll(graceMs?: number): Promise<void> {
    return this.manager.stopAll(graceMs);
  }

  capabilities(): ReportedCapabilities {
    return {
      effort: true,
      contextUsage: 'breakdown',
      contextCompact: true,
      mcpRegistry: true,
      mcpActions: 'live',
      utilityTurn: true,
      limits: 'probe-turn',
      subscriptions: true,
      backgroundCommand: true,
      // compute-providers D6: the Stop hook carries session_crons, sent to hubs of 1.27+ as session.scheduled
      scheduledWork: true,
      // managed-machines-polish D4: providerSettings → Options.settings
      sessionSettings: true,
    };
  }

  /** provider-unification 5.5: the models and their effort levels, read without a session (ClaudeModels); none until they were read. */
  reportedModels(): ReturnType<NonNullable<SessionProvider['reportedModels']>> {
    return this.claudeModels?.models();
  }

  /** After a change of the Claude login (agent.status) the list is read again, at once. */
  refreshModels(force = false): Promise<void> {
    return this.claudeModels?.refresh(force) ?? Promise.resolve();
  }

  onWelcome(): void {
    this.manager.resyncMcp();
  }
}
