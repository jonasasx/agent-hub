// The status of the Qwen endpoint (change qwen-provider, design D2): there is no sign-in, «ok» means that
// GET <base>/models answers 200 to the key of agent.env. The models come from the same answer. The key stays in this
// process and in the environment of the CLI; it is never part of a status, a log line or a message to the hub.
import type { ProviderLogin, ProviderStatus } from '@agent-hub/shared';
import type { QwenConfig } from '../../config.js';
import type { Logger } from '../../log.js';
import { CmdError } from '../common/errors.js';

/** The answer of /models is reused for this long; a failed turn or a refresh with `force` skips it. */
export const STATUS_TTL_MS = 30_000;
const REQUEST_TIMEOUT_MS = 5_000;
const MODELS_MAX = 50;
/** provider-unification L2: the largest body of an answer of the endpoint the agent reads (a model list; the answer of a utility turn). */
export const MODELS_BODY_MAX_BYTES = 256 * 1024;
export const CHAT_BODY_MAX_BYTES = 1024 * 1024;
const ERROR_BODY_MAX_BYTES = 16 * 1024;
/** utility.generate: the hub waits 120 s. */
export const UTILITY_MAX_MS = 115_000;

export interface QwenModel {
  value: string;
  displayName: string;
}

export interface QwenServiceDeps {
  config: QwenConfig;
  log: Logger;
  /** Version of the SDK package (null when it is not installed: the status stays «unknown»). */
  version: string | null;
  /** false — the package is missing; the endpoint is not asked. */
  sdkAvailable?: boolean;
  onStatus: (s: ProviderStatus) => void;
  /** Tests: a fake fetch. */
  fetch?: typeof fetch;
  now?: () => number;
}

/** A text without the value of the key (errors of the SDK and of the server can repeat it). */
export function redactKey(text: string, key: string): string {
  return key ? text.split(key).join('•••') : text;
}

/** The body of an answer as text, at most `max` bytes; null when it is longer (the rest is never read) or cannot be read. */
async function readText(res: Response, max: number): Promise<string | null> {
  const declared = Number(res.headers.get('content-length'));
  if (Number.isFinite(declared) && declared > max) {
    await res.body?.cancel().catch(() => undefined);
    return null;
  }
  if (!res.body) return null;
  const reader = res.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.byteLength;
      if (total > max) {
        await reader.cancel().catch(() => undefined);
        return null;
      }
      chunks.push(value);
    }
  } catch {
    return null;
  }
  return Buffer.concat(chunks).toString('utf8');
}

const parseJson = (text: string | null): unknown => {
  if (text === null) return null;
  try {
    return JSON.parse(text);
  } catch {
    return null;
  }
};

export class QwenService {
  status: ProviderStatus;
  private models: QwenModel[] = [];
  private checkedAt = 0;
  private inflight: Promise<ProviderStatus> | null = null;

  constructor(private readonly d: QwenServiceDeps) {
    this.status = { id: 'qwen', version: d.version, login: 'unknown' };
  }

  private clock(): number {
    return this.d.now?.() ?? Date.now();
  }

  private modelsUrl(): string {
    return `${this.d.config.baseUrl}/models`;
  }

  /** GET /models → the status; cached for STATUS_TTL_MS, concurrent calls share one request. */
  refresh(force = false): Promise<ProviderStatus> {
    if (!force && this.checkedAt && this.clock() - this.checkedAt < STATUS_TTL_MS) return Promise.resolve(this.status);
    if (!this.inflight) {
      this.inflight = this.check().finally(() => {
        this.inflight = null;
      });
    }
    return this.inflight;
  }

  private async check(): Promise<ProviderStatus> {
    let login: ProviderLogin = 'unknown';
    let models: QwenModel[] = [];
    if (this.d.sdkAvailable === false) {
      this.d.log.warn('qwen is configured but @qwen-code/sdk is not installed next to the agent');
    } else {
      try {
        const res = await (this.d.fetch ?? fetch)(this.modelsUrl(), {
          headers: { Authorization: `Bearer ${this.d.config.apiKey}`, Accept: 'application/json' },
          // an answer that sends the key (the Authorization header) on to another address is an error, not a hop
          redirect: 'error',
          signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
        });
        if (res.status === 200) {
          login = 'ok';
          models = this.parseModels(parseJson(await readText(res, MODELS_BODY_MAX_BYTES)));
        } else if (res.status === 401 || res.status === 403) {
          login = 'rejected';
        } else {
          this.d.log.warn('qwen endpoint answered with an unexpected status', { status: res.status });
        }
      } catch (err) {
        this.d.log.warn('qwen endpoint is not reachable', { error: redactKey(err instanceof Error ? err.message : String(err), this.d.config.apiKey) });
      }
    }
    this.checkedAt = this.clock();
    this.models = models;
    const next: ProviderStatus = { id: 'qwen', version: this.d.version, login, ...(models.length ? { models } : {}) };
    const changed = JSON.stringify(next) !== JSON.stringify(this.status);
    this.status = next;
    if (changed) this.d.onStatus(next);
    return next;
  }

  /** data[].id of the OpenAI model list; QWEN_MODEL (when the server has it) goes first. */
  private parseModels(body: unknown): QwenModel[] {
    const data = (body as { data?: unknown } | null)?.data;
    const ids = Array.isArray(data) ? data.flatMap(m => (typeof (m as { id?: unknown })?.id === 'string' && (m as { id: string }).id ? [(m as { id: string }).id] : [])) : [];
    const unique = [...new Set(ids)];
    const preferred = this.d.config.model;
    if (preferred && unique.includes(preferred)) unique.sort((a, b) => Number(b === preferred) - Number(a === preferred));
    return unique.slice(0, MODELS_MAX).map(id => ({ value: id, displayName: id }));
  }

  /** The models of the last status (what session.start answers with). */
  listModels(): QwenModel[] {
    return this.models;
  }

  /**
   * provider-unification D4: one turn of the endpoint's model — POST <base>/chat/completions with the key of agent.env, the text as the
   * only user message, no tools, no stream. Nothing of a session exists for it. The key never leaves in an error or a log line.
   */
  async chat(model: string, prompt: string, timeoutMs = UTILITY_MAX_MS): Promise<string> {
    const key = this.d.config.apiKey;
    let res: Response;
    try {
      res = await (this.d.fetch ?? fetch)(`${this.d.config.baseUrl}/chat/completions`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${key}`, 'Content-Type': 'application/json', Accept: 'application/json' },
        body: JSON.stringify({ model, messages: [{ role: 'user', content: prompt }], stream: false }),
        redirect: 'error',
        signal: AbortSignal.timeout(timeoutMs),
      });
    } catch (err) {
      if (err instanceof Error && (err.name === 'TimeoutError' || err.name === 'AbortError')) throw new CmdError('timeout', 'utility.generate took too long');
      throw new CmdError('generation_failed', redactKey(err instanceof Error ? err.message : String(err), key).slice(0, 500));
    }
    if (!res.ok) {
      const body = redactKey((await readText(res, ERROR_BODY_MAX_BYTES)) ?? '', key)
        .replace(/\s+/g, ' ')
        .trim()
        .slice(0, 300);
      const message = `the endpoint answered HTTP ${res.status}${body ? `: ${body}` : ''}`;
      if (res.status === 401 || res.status === 403) {
        this.markRejected();
        throw new CmdError('generation_failed', message, { kind: 'auth_rejected', message });
      }
      throw new CmdError('generation_failed', message, { kind: 'account_unavailable', message });
    }
    const text = await readText(res, CHAT_BODY_MAX_BYTES);
    if (text === null) throw new CmdError('generation_failed', 'the answer of the endpoint is too large or could not be read');
    const body = parseJson(text) as { choices?: Array<{ message?: { content?: unknown } }> } | null;
    const content = body?.choices?.[0]?.message?.content;
    if (typeof content !== 'string' || !content.trim()) throw new CmdError('generation_failed', 'the model returned no text');
    return content;
  }

  /** After a turn failed with 401/403 the key is not valid any more. */
  markRejected(): void {
    if (this.status.login === 'rejected') return;
    this.status = { id: 'qwen', version: this.d.version, login: 'rejected' };
    this.models = [];
    this.d.onStatus(this.status);
  }
}
