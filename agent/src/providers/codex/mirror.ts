// The mirror transcript of a Codex session (change agent-providers, design D4): lines of the hub's canonical format (the
// .jsonl lines of Claude Code) in ~/.claude/projects/agent-hub-codex/<sessionId>.jsonl. The replication, the store,
// the search, handoff and the web read it like any Claude transcript. The first line names the Codex thread.
import { MirrorWriter, stableUuid, type MirrorKind } from '../common/mirror.js';

/** The project folder of the mirrors under ~/.claude/projects: `claude --resume` of a project never lists them. */
export const CODEX_MIRROR_DIR = 'agent-hub-codex';
export const CODEX_ENTRYPOINT = 'agent-hub-codex';

export const CODEX_MIRROR: MirrorKind = { dir: CODEX_MIRROR_DIR, entrypoint: CODEX_ENTRYPOINT, provider: 'codex', label: 'Codex' };

/** A Codex item as the app-server reports it (ThreadItem; only the fields the mirror reads). */
export interface CodexItem {
  type: string;
  id: string;
  [k: string]: unknown;
}

/** Text of an MCP result (content blocks of type text; others named). */
function mcpResultText(result: unknown, error: unknown): { text: string; isError: boolean } {
  if (error && typeof error === 'object' && typeof (error as { message?: unknown }).message === 'string') return { text: (error as { message: string }).message, isError: true };
  const content = (result as { content?: unknown[] } | null)?.content;
  if (!Array.isArray(content)) return { text: result === null || result === undefined ? '' : JSON.stringify(result), isError: false };
  const parts = content.map(c => {
    const b = c as { type?: string; text?: string };
    return b.type === 'text' && typeof b.text === 'string' ? b.text : `[${b.type ?? 'content'}]`;
  });
  return { text: parts.join('\n'), isError: false };
}

function kindOf(kind: unknown): string {
  const t = (kind as { type?: string } | null)?.type;
  return t === 'add' || t === 'delete' || t === 'update' ? t : 'update';
}

/**
 * Codex reports a command as the whole shell invocation (`"C:\WINDOWS\...\powershell.exe" -Command "<script>"`, also
 * `bash -lc '<script>'`, `cmd /c <script>`). Only the script is the command to a reader: the shell wrapper repeats on
 * every call. A string that is not such a wrapper (or whose quoting cannot be read) is returned as it is.
 */
export function unwrapShell(command: string): string {
  const c = command.trim();
  const body = (rest: string): string | null => {
    const r = rest.trim();
    if (r.length >= 2 && (r[0] === '"' || r[0] === "'") && r.endsWith(r[0]!)) {
      const inner = r.slice(1, -1);
      return r[0] === '"' ? inner.replace(/\\"/g, '"') : inner.replace(/'\\''/g, "'");
    }
    return r.includes('"') || r.includes("'") ? null : r;
  };
  const ps = /^(?:"[^"]*[\\/](?:powershell|pwsh)(?:\.exe)?"|(?:[^\s"]*[\\/])?(?:powershell|pwsh)(?:\.exe)?)\s+(?:-(?!command\b)\w+(?:\s+\w+)?\s+)*-Command\s+([\s\S]+)$/i.exec(c);
  const sh = /^"?(?:[^"\s]*[\\/])?(?:bash|sh|zsh)(?:\.exe)?"?\s+-l?c\s+([\s\S]+)$/i.exec(c);
  const cmd = /^"?(?:[^"\s]*[\\/])?cmd(?:\.exe)?"?\s+\/[cC]\s+([\s\S]+)$/i.exec(c);
  const m = ps ?? sh ?? cmd;
  return (m && body(m[1]!)) || command;
}

/** Names of the collab tools of Codex as the model calls them. */
const COLLAB_TOOLS: Record<string, string> = {
  spawnAgent: 'spawn_agent',
  sendInput: 'send_input',
  resumeAgent: 'resume_agent',
  wait: 'wait_agent',
  closeAgent: 'close_agent',
  sendMessage: 'send_message',
  followupTask: 'followup_task',
  interruptAgent: 'interrupt_agent',
  listAgents: 'list_agents',
};

/** The tool call of an item: name, input and its result. null — the item is not a tool call. */
export function toolOf(item: CodexItem): { name: string; input: Record<string, unknown>; result: string; isError: boolean } | null {
  switch (item.type) {
    case 'commandExecution': {
      const out = typeof item.aggregatedOutput === 'string' ? item.aggregatedOutput : '';
      const code = typeof item.exitCode === 'number' ? item.exitCode : null;
      const status = String(item.status ?? '');
      const tail = code !== null && code !== 0 ? `\n[exit code ${code}]` : status === 'declined' ? '[declined]' : '';
      return {
        name: 'Bash',
        input: { command: unwrapShell(String(item.command ?? '')), cwd: String(item.cwd ?? '') },
        result: (out + tail).trim(),
        isError: (code !== null && code !== 0) || status === 'failed' || status === 'declined',
      };
    }
    case 'fileChange': {
      const changes = Array.isArray(item.changes) ? (item.changes as Array<{ path?: unknown; kind?: unknown; diff?: unknown }>) : [];
      const status = String(item.status ?? '');
      return {
        name: 'ApplyPatch',
        input: { changes: changes.map(c => ({ path: String(c.path ?? ''), kind: kindOf(c.kind), diff: String(c.diff ?? '') })) },
        result: status === 'completed' ? `Files changed: ${changes.length}` : status === 'declined' ? 'Change declined' : `Change not applied (${status || 'unknown'})`,
        isError: status !== 'completed',
      };
    }
    case 'mcpToolCall': {
      const r = mcpResultText(item.result, item.error);
      return { name: `mcp__${String(item.server)}__${String(item.tool)}`, input: (item.arguments ?? {}) as Record<string, unknown>, result: r.text, isError: r.isError || item.status === 'failed' };
    }
    case 'dynamicToolCall': {
      const items = Array.isArray(item.contentItems) ? (item.contentItems as Array<{ type?: string; text?: string }>) : [];
      const ns = typeof item.namespace === 'string' && item.namespace ? item.namespace : 'agent-hub';
      return {
        name: `mcp__${ns}__${String(item.tool)}`,
        input: (item.arguments ?? {}) as Record<string, unknown>,
        result: items.map(c => (c.type === 'inputText' ? (c.text ?? '') : `[${c.type}]`)).join('\n'),
        isError: item.success === false,
      };
    }
    case 'webSearch': {
      const q = typeof item.query === 'string' ? item.query : JSON.stringify((item as { action?: unknown }).action ?? '');
      return { name: 'WebSearch', input: { query: q }, result: 'Search done', isError: false };
    }
    case 'imageView':
      return { name: 'Read', input: { file_path: String(item.path ?? '') }, result: String(item.path ?? ''), isError: false };
    case 'collabAgentToolCall': {
      // wait/list/close of Codex subagents: a call in the feed; their start and end come with subAgentActivity
      const targets = Array.isArray(item.receiverThreadIds) ? (item.receiverThreadIds as unknown[]).map(String) : [];
      const states = Object.entries((item.agentsStates ?? {}) as Record<string, { status?: unknown; message?: unknown } | undefined>);
      const status = String(item.status ?? '');
      const lines = states.map(([id, s]) => `${id}: ${String(s?.status ?? '')}${typeof s?.message === 'string' && s.message ? ` — ${s.message}` : ''}`);
      return {
        name: COLLAB_TOOLS[String(item.tool)] ?? String(item.tool),
        input: { ...(targets.length ? { targets } : {}), ...(typeof item.prompt === 'string' && item.prompt ? { prompt: item.prompt } : {}) },
        result: lines.length ? lines.join('\n') : status,
        isError: status === 'failed',
      };
    }
    default:
      return null;
  }
}

/** One line of the plan (turn/plan/updated): Codex statuses → TodoWrite statuses. */
export function todosOf(plan: Array<{ step?: unknown; status?: unknown }>): Array<{ content: string; status: string; activeForm: string }> {
  return plan.map(p => {
    const s = String(p.status ?? 'pending');
    const status = s === 'completed' ? 'completed' : s === 'inProgress' || s === 'in_progress' ? 'in_progress' : 'pending';
    return { content: String(p.step ?? ''), status, activeForm: String(p.step ?? '') };
  });
}

/** The Codex mirror: the common writer plus the translation of Codex items. */
export class CodexMirrorWriter extends MirrorWriter {
  constructor(projectsDir: string, sessionId: string, cwd: string, now?: () => number, onError?: (err: Error) => void, agentId: string | null = null) {
    super(CODEX_MIRROR, projectsDir, sessionId, cwd, now, onError, agentId);
  }

  /**
   * A Codex subagent (subAgentActivity): the lines Claude Code writes for a background Agent, so the hub's registry of
   * subagents reads it as one — `started` is the call with «async_launched» (agent = the subagent's thread),
   * `interacted` resumes it (`resumedAgentId`), `completed`/`interrupted` is its <task-notification>.
   */
  private subAgent(item: CodexItem, model: string | null): void {
    const threadId = String(item.agentThreadId ?? '');
    const path = String(item.agentPath ?? '');
    const name = path.split('/').filter(Boolean).pop() ?? threadId;
    if (item.kind === 'started') {
      this.toolUse(item.id, 'Agent', { description: name, name, subagent_type: 'codex', run_in_background: true }, model);
      const resolvedModel = typeof item.model === 'string' && item.model ? item.model : null;
      this.toolResult(item.id, `Async agent launched: ${path}`, false, { isAsync: true, status: 'async_launched', agentId: threadId, description: name, resolvedModel });
      return;
    }
    if (item.kind === 'interacted') {
      this.toolUse(item.id, 'SendMessage', { to: name }, model);
      this.toolResult(item.id, `Message sent to ${path}`, false, { resumedAgentId: threadId });
      return;
    }
    const status = item.kind === 'completed' ? 'completed' : 'killed';
    const summary = item.kind === 'completed' ? `Agent "${name}" completed` : `Agent "${name}" was interrupted`;
    this.write({
      ...this.base(stableUuid(this.sessionId, item.id, 'notification')),
      type: 'user',
      message: { role: 'user', content: `<task-notification>\n<task-id>${threadId}</task-id>\n<status>${status}</status>\n<summary>${summary}</summary>\n</task-notification>` },
    });
  }

  /** A completed Codex item → its lines. Returns false for an item that is not written (user messages, deltas). */
  item(item: CodexItem, model: string | null): boolean {
    if (item.type === 'agentMessage') {
      const text = typeof item.text === 'string' ? item.text : '';
      if (!text.trim()) return false;
      this.assistant(item.id, [{ type: 'text', text }], model);
      return true;
    }
    if (item.type === 'reasoning') {
      const summary = Array.isArray(item.summary) ? (item.summary as string[]).join('\n\n') : '';
      const content = Array.isArray(item.content) ? (item.content as string[]).join('\n\n') : '';
      const thinking = summary || content;
      if (!thinking.trim()) return false;
      this.assistant(item.id, [{ type: 'thinking', thinking, signature: '' }], model);
      return true;
    }
    if (item.type === 'userMessage' || item.type === 'hookPrompt') return false;
    if (item.type === 'subAgentActivity' && ['started', 'interacted', 'completed', 'interrupted'].includes(String(item.kind))) {
      this.subAgent(item, model);
      return true;
    }
    const tool = toolOf(item);
    if (tool) {
      this.toolUse(item.id, tool.name, tool.input, model);
      this.toolResult(item.id, tool.result, tool.isError);
      return true;
    }
    if (item.type === 'contextCompaction') {
      this.system('compact_boundary', 'Context compacted', item.id);
      return true;
    }
    this.system('codex_item', `Codex: ${item.type}`, item.id);
    return true;
  }

  plan(turnId: string, version: number, plan: Array<{ step?: unknown; status?: unknown }>, model: string | null): void {
    const id = `plan-${turnId}-${version}`;
    this.toolUse(id, 'TodoWrite', { todos: todosOf(plan) }, model);
    this.toolResult(id, 'Plan updated', false);
  }
}
