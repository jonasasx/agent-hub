// provider-unification 5.5: the models of Claude without a session. A service process of Claude with no turn — the CLI starts
// and answers `initialize` (its response lists the models), no model call, so no tokens and no quota are spent; nothing is written
// to ~/.claude/projects (persistSession: false) and the run is not in `claude --resume`. Built like mcpProbe.ts: the user
// configuration only, a timeout, close() in finally. The list is cached; a failure leaves the last list and never stops the agent.
import { homedir } from 'node:os';
import type { Options, Query, SDKUserMessage } from '@anthropic-ai/claude-agent-sdk';
import type { ModelOption } from '@agent-hub/shared';
import type { Logger } from '../log.js';
import { AsyncQueue } from './asyncQueue.js';
import { modelOption, type QueryFn } from './manager.js';
import { redactText } from './mcpRedact.js';

/** A list that was read is current for this long (a new Claude account or a new CLI release is picked up by a login or a restart). */
export const CLAUDE_MODELS_TTL_MS = 30 * 60_000;
/** After a failure the next attempt waits this long, so a machine without a working CLI does not start one on every status. */
export const CLAUDE_MODELS_RETRY_MS = 5 * 60_000;
/** The service process answers `initialize` in ≈2 s. */
export const CLAUDE_MODELS_INIT_MS = 15_000;

export interface ClaudeModelsDeps {
  queryFn: QueryFn;
  log: Logger;
  /** Tests: pathToClaudeCodeExecutable, env. */
  extraOptions?: Partial<Options> | undefined;
  /** Working directory (default the home directory: only the user configuration applies). */
  cwd?: string;
  initTimeoutMs?: number;
  ttlMs?: number;
  retryMs?: number;
  now?: () => number;
  /** The list changed (read for the first time, or differs from the last one): the agent tells the hub. */
  onChange?: () => void;
}

export class ClaudeModels {
  private list: ModelOption[] | undefined;
  private nextAt = 0;
  private inflight: Promise<void> | null = null;

  constructor(private readonly deps: ClaudeModelsDeps) {}

  /** The last list that was read; undefined until one was. */
  models(): ModelOption[] | undefined {
    return this.list;
  }

  /**
   * Reads the list unless one was read within the TTL (or a failed attempt within the retry delay); `force` — after a change of
   * the Claude login. Calls made meanwhile share one process. Never rejects.
   */
  refresh(force = false): Promise<void> {
    if (this.inflight) return this.inflight;
    if (!force && (this.deps.now ?? Date.now)() < this.nextAt) return Promise.resolve();
    this.inflight = this.read().finally(() => {
      this.inflight = null;
    });
    return this.inflight;
  }

  private async read(): Promise<void> {
    const now = this.deps.now ?? Date.now;
    const abort = new AbortController();
    // streaming input without messages: the CLI starts and waits — no turn, no model call
    const input = new AsyncQueue<SDKUserMessage>();
    let q: Query | undefined;
    let timer: NodeJS.Timeout | undefined;
    try {
      q = this.deps.queryFn({
        prompt: input,
        options: {
          ...this.deps.extraOptions,
          cwd: this.deps.cwd ?? homedir(),
          // the user's settings carry the sign-in; nothing else of the user's environment is started for a list of models:
          // no MCP servers (`~/.claude.json`, plugins), no hooks (the flag layer outranks the user's hooks)
          settingSources: ['user'],
          mcpServers: {},
          strictMcpConfig: true,
          settings: { disableAllHooks: true },
          persistSession: false,
          permissionMode: 'default',
          abortController: abort,
        },
      });
      const query = q;
      // messages are drained so the process is never held up by an unread stream
      void (async () => {
        try {
          for await (const m of query) void m;
        } catch {
          // closed or aborted
        }
      })();
      const timeout = new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error('the service process did not answer initialize in time')), this.deps.initTimeoutMs ?? CLAUDE_MODELS_INIT_MS);
        timer.unref?.();
      });
      const init = await Promise.race([query.initializationResult(), timeout]);
      // Claude says which levels a model has: a model without any is `efforts: []`, so the hub does not take it for «not known»
      const next = (init.models ?? []).map(m => {
        const o = modelOption(m);
        return { ...o, efforts: o.efforts ?? [] };
      });
      const changed = JSON.stringify(next) !== JSON.stringify(this.list);
      this.list = next;
      this.nextAt = now() + (this.deps.ttlMs ?? CLAUDE_MODELS_TTL_MS);
      if (changed) this.deps.onChange?.();
    } catch (err) {
      this.nextAt = now() + (this.deps.retryMs ?? CLAUDE_MODELS_RETRY_MS);
      // the CLI's text may carry a URL or a header: redacted before the log
      this.deps.log.warn('claude models not read', { error: redactText(err instanceof Error ? err.message : String(err), 300) });
    } finally {
      clearTimeout(timer);
      input.close();
      abort.abort();
      try {
        q?.close();
      } catch {
        // already closed
      }
    }
  }
}
