// The mirror transcript of a session whose vendor keeps no Claude Code transcript (change agent-providers, design D4;
// provider-unification 5.4: the common core): lines of the hub's canonical format (the .jsonl lines of Claude Code) in
// ~/.claude/projects/<mirror folder>/<sessionId>.jsonl. The replication, the store, the search, handoff and the web read it
// like any Claude transcript. The first line names the vendor's thread.
import { createHash, randomUUID } from 'node:crypto';
import { appendFile, mkdir, readFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import type { Provider } from '@agent-hub/shared';

/** Where a provider's mirror lives and how it signs its lines (change qwen-provider, design D3: one writer for every provider). */
export interface MirrorKind {
  /** The project folder of the mirrors under ~/.claude/projects: `claude --resume` of a project never lists them. */
  dir: string;
  entrypoint: string;
  provider: Provider;
  label: string;
}

export function mirrorPath(projectsDir: string, sessionId: string, dir: string): string {
  return join(projectsDir, dir, `${sessionId}.jsonl`);
}

/** The transcript of a subagent (its thread), where Claude Code keeps a subagent's: <session>/subagents/agent-<id>.jsonl. */
export function subagentMirrorPath(projectsDir: string, sessionId: string, agentId: string, dir: string): string {
  return join(projectsDir, dir, sessionId, 'subagents', `agent-${agentId}.jsonl`);
}

/** A stable UUID of a line: the same item written again gives the same uuid (design D4). */
export function stableUuid(...parts: string[]): string {
  const h = createHash('sha256').update(parts.join('\u0000')).digest('hex');
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-4${h.slice(13, 16)}-${((parseInt(h[16]!, 16) & 0x3) | 0x8).toString(16)}${h.slice(17, 20)}-${h.slice(20, 32)}`;
}

export interface MirrorHeader {
  threadId: string;
  cwd: string;
}

/** The vendor's thread of a mirror (its first line); null when there is no mirror or no header. */
export async function readHeader(projectsDir: string, sessionId: string, dir: string): Promise<MirrorHeader | null> {
  let text: string;
  try {
    text = await readFile(mirrorPath(projectsDir, sessionId, dir), 'utf8');
  } catch {
    return null;
  }
  for (const line of text.split('\n')) {
    if (!line.trim()) continue;
    try {
      const o = JSON.parse(line) as { type?: string; subtype?: string; threadId?: string; cwd?: string };
      if (o.type === 'system' && o.subtype === 'agent_provider' && typeof o.threadId === 'string') return { threadId: o.threadId, cwd: o.cwd ?? '' };
    } catch {
      // a broken line: keep looking
    }
  }
  return null;
}

/** All lines of a mirror (fork copies them). */
export async function readLines(projectsDir: string, sessionId: string, dir: string): Promise<Array<Record<string, unknown>>> {
  const text = await readFile(mirrorPath(projectsDir, sessionId, dir), 'utf8');
  return text
    .split('\n')
    .filter(l => l.trim())
    .flatMap(l => {
      try {
        return [JSON.parse(l) as Record<string, unknown>];
      } catch {
        return [];
      }
    });
}

type Block = Record<string, unknown>;

/** Writes the mirror of one session; lines are appended in order (one write at a time). */
export class MirrorWriter {
  private parent: string | null = null;
  private chain: Promise<void> = Promise.resolve();
  readonly path: string;

  constructor(
    private readonly kind: MirrorKind,
    projectsDir: string,
    readonly sessionId: string,
    private cwd: string,
    private readonly now: () => number = Date.now,
    /** A failed write (disk full, folder removed): logged by the provider; the next lines are still tried. */
    private readonly onError: (err: Error) => void = () => undefined,
    /** A subagent's transcript: the lines are a sidechain of this agent (the subagent's thread). */
    private readonly agentId: string | null = null,
  ) {
    this.path = agentId ? subagentMirrorPath(projectsDir, sessionId, agentId, kind.dir) : mirrorPath(projectsDir, sessionId, kind.dir);
    this.dir = dirname(this.path);
  }

  private readonly dir: string;

  /** Continues an existing mirror: the next line links to its last uuid. */
  async open(): Promise<void> {
    try {
      const text = await readFile(this.path, 'utf8');
      const last = text.trimEnd().split('\n').pop();
      if (last) this.parent = (JSON.parse(last) as { uuid?: string }).uuid ?? null;
    } catch {
      this.parent = null;
    }
  }

  /** Waits for every queued line. */
  flush(): Promise<void> {
    return this.chain;
  }

  protected base(uuid: string): Record<string, unknown> {
    return {
      parentUuid: this.parent,
      isSidechain: this.agentId !== null,
      ...(this.agentId ? { agentId: this.agentId } : {}),
      userType: 'external',
      entrypoint: this.kind.entrypoint,
      cwd: this.cwd,
      sessionId: this.sessionId,
      uuid,
      timestamp: new Date(this.now()).toISOString(),
    };
  }

  protected write(line: Record<string, unknown>): void {
    this.parent = line.uuid as string;
    const text = JSON.stringify(line) + '\n';
    this.chain = this.chain
      .then(async () => {
        await mkdir(this.dir, { recursive: true });
        await appendFile(this.path, text, 'utf8');
      })
      .catch((err: unknown) => this.onError(err instanceof Error ? err : new Error(String(err))));
  }

  header(threadId: string, model: string | null): void {
    this.write({
      ...this.base(randomUUID()),
      type: 'system',
      subtype: 'agent_provider',
      provider: this.kind.provider,
      threadId,
      model,
      content: `${this.kind.label} · thread ${threadId}`,
      level: 'info',
      isMeta: true,
    });
  }

  user(text: string, uuid: string, images: Array<{ mime: string; data: Buffer }> = [], origin: 'human' | 'peer' = 'human'): void {
    const content = images.length
      ? [...images.map(i => ({ type: 'image', source: { type: 'base64', media_type: i.mime, data: i.data.toString('base64') } })), ...(text.trim() ? [{ type: 'text', text }] : [])]
      : text;
    this.write({ ...this.base(uuid), type: 'user', message: { role: 'user', content }, promptSource: 'sdk', turnOrigin: origin === 'human' ? 'human' : 'sdk' });
  }

  assistant(itemId: string, blocks: Block[], model: string | null): void {
    this.write({
      ...this.base(stableUuid(this.sessionId, itemId, 'assistant')),
      type: 'assistant',
      message: { id: itemId, type: 'message', role: 'assistant', model: model ?? this.kind.provider, content: blocks, stop_reason: null, usage: null },
    });
  }

  toolUse(itemId: string, name: string, input: Record<string, unknown>, model: string | null): void {
    this.assistant(itemId, [{ type: 'tool_use', id: itemId, name, input }], model);
  }

  toolResult(itemId: string, text: string, isError: boolean, toolUseResult?: Record<string, unknown>): void {
    this.write({
      ...this.base(stableUuid(this.sessionId, itemId, 'result')),
      type: 'user',
      message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: itemId, content: text, ...(isError ? { is_error: true } : {}) }] },
      ...(toolUseResult ? { toolUseResult } : {}),
    });
  }

  system(subtype: string, text: string, key?: string): void {
    this.write({ ...this.base(key ? stableUuid(this.sessionId, key, subtype) : randomUUID()), type: 'system', subtype, content: text, level: subtype === 'api_error' ? 'error' : 'info' });
  }

  /** A fork (design D11): the lines of the source with this session, new uuids and the new thread. */
  copyFrom(lines: Array<Record<string, unknown>>, threadId: string, headerExtra: Record<string, unknown> = {}): void {
    for (const l of lines) {
      const uuid = randomUUID();
      const copy: Record<string, unknown> = { ...l, sessionId: this.sessionId, uuid, parentUuid: this.parent };
      if (l.type === 'system' && l.subtype === 'agent_provider') {
        copy.threadId = threadId;
        copy.content = `${this.kind.label} · thread ${threadId}`;
        Object.assign(copy, headerExtra);
      }
      this.write(copy);
    }
  }

  setCwd(cwd: string): void {
    this.cwd = cwd;
  }
}
