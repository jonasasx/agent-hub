// utility.generate of Qwen (provider-unification D4, 6.3): a request of the agent to the endpoint, no SDK and no CLI. What the request is,
// how the endpoint's refusals are classified, that the key never reaches an error. The behaviour common to all providers is in
// ../provider.contract.test.ts (against the mock OpenAI server).
import { describe, expect, it } from 'vitest';
import { createLogger } from '../../log.js';
import { QwenProvider } from './provider.js';
import { CHAT_BODY_MAX_BYTES, MODELS_BODY_MAX_BYTES, QwenService } from './service.js';

const KEY = 'sk-secret-0123456789';
const BASE = 'http://endpoint.test/v1';

interface Call {
  url: string;
  init: RequestInit;
}

function setup(answer: (call: Call) => Response | Promise<Response>) {
  const calls: Call[] = [];
  const statuses: unknown[] = [];
  const fakeFetch = (async (url: string, init: RequestInit) => {
    const call = { url, init };
    calls.push(call);
    return answer(call);
  }) as unknown as typeof fetch;
  const config = { baseUrl: BASE, apiKey: KEY, model: null };
  const log = createLogger({ level: 'error', write: () => undefined });
  const service = new QwenService({ config, log, version: '0.1.34', onStatus: s => statuses.push(s), fetch: fakeFetch });
  const provider = new QwenProvider({ config, service, send: () => true, log, projectsDir: '', agentVersion: '0.9.9', images: async () => [] });
  const run = (prompt = 'the request') => provider.utilityGenerate({ v: 1, ts: 0, type: 'utility.generate', id: 'x', payload: { provider: 'qwen', model: 'qwen-test', prompt } } as never);
  return { calls, statuses, service, provider, run };
}

const json = (status: number, body: unknown) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });

describe('Qwen utility.generate', () => {
  it('POSTs the prompt as the only user message to <base>/chat/completions with the key: no tools, no stream; the answer is the first choice', async () => {
    const t = setup(() => json(200, { choices: [{ message: { role: 'assistant', content: 'the answer' } }] }));
    expect(await t.run('the request')).toEqual({ text: 'the answer' });
    expect(t.calls).toHaveLength(1);
    const { url, init } = t.calls[0]!;
    expect(url).toBe(`${BASE}/chat/completions`);
    expect(init.method).toBe('POST');
    expect((init.headers as Record<string, string>).Authorization).toBe(`Bearer ${KEY}`);
    expect(JSON.parse(String(init.body))).toEqual({ model: 'qwen-test', messages: [{ role: 'user', content: 'the request' }], stream: false });
  });

  it('401 and 403: a refused key, the key is not in the error; the status of the provider becomes rejected', async () => {
    for (const status of [401, 403]) {
      // endpoints sometimes repeat the key they refused
      const t = setup(() => json(status, { error: { message: `Incorrect API key provided: ${KEY}` } }));
      const err = (await t.run().catch((e: unknown) => e)) as Error & { code: string; failure: { kind: string; message: string } };
      expect(err.code).toBe('generation_failed');
      expect(err.failure.kind).toBe('auth_rejected');
      expect(err.message).not.toContain(KEY);
      expect(err.failure.message).not.toContain(KEY);
      expect(JSON.stringify(err.failure)).not.toContain(KEY);
      expect(t.service.status.login).toBe('rejected');
    }
  });

  it('another HTTP error: account_unavailable with the text of the endpoint, without the key', async () => {
    const t = setup(() => new Response(`overloaded ${KEY}`, { status: 503 }));
    const err = (await t.run().catch((e: unknown) => e)) as Error & { code: string; failure: { kind: string } };
    expect(err).toMatchObject({ code: 'generation_failed', failure: { kind: 'account_unavailable' } });
    expect(err.message).toContain('HTTP 503');
    expect(err.message).not.toContain(KEY);
  });

  it('a network error is a plain failure without the key; a slow endpoint is a timeout', async () => {
    const down = setup(() => Promise.reject(new Error(`connect ECONNREFUSED while sending Bearer ${KEY}`)));
    const err = (await down.run().catch((e: unknown) => e)) as Error & { code: string; failure?: unknown };
    expect(err).toMatchObject({ code: 'generation_failed' });
    expect(err.failure).toBeUndefined();
    expect(err.message).not.toContain(KEY);
    const slow = setup(
      ({ init }) =>
        new Promise((_, reject) => {
          init.signal?.addEventListener('abort', () => reject(init.signal!.reason));
        }),
    );
    await expect(slow.service.chat('qwen-test', 'p', 30)).rejects.toMatchObject({ code: 'timeout' });
  });

  it('an answer without text is a failure', async () => {
    for (const body of [{ choices: [] }, { choices: [{ message: { content: '  ' } }] }, { choices: [{ message: { content: null, tool_calls: [{}] } }] }]) {
      await expect(setup(() => json(200, body)).run()).rejects.toMatchObject({ code: 'generation_failed' });
    }
  });

  it('reports the capability', () => {
    expect(QwenProvider.prototype.capabilities.call({ d: {} } as unknown as QwenProvider)).toMatchObject({ utilityTurn: true });
  });

  // provider-unification L2
  it('does not follow redirects (the key would go to the other address) and reads a bounded answer', async () => {
    const t = setup(() => json(200, { choices: [{ message: { content: 'ok' } }], data: [{ id: 'm' }] }));
    await t.run();
    await t.service.refresh(true);
    expect(t.calls.map(c => c.init.redirect)).toEqual(['error', 'error']);
  });

  it('an answer bigger than the limit is refused whether or not the endpoint declares its size', async () => {
    const huge = 'x'.repeat(CHAT_BODY_MAX_BYTES + 10);
    const streamed = setup(() => new Response(`{"choices":[{"message":{"content":"${huge}"}}]}`, { status: 200 }));
    await expect(streamed.run()).rejects.toMatchObject({ code: 'generation_failed', message: expect.stringContaining('too large') });
    const declared = setup(() => new Response('{}', { status: 200, headers: { 'content-length': String(CHAT_BODY_MAX_BYTES + 1) } }));
    await expect(declared.run()).rejects.toMatchObject({ code: 'generation_failed', message: expect.stringContaining('too large') });
    // just under the limit still works
    const fits = setup(() => new Response(`{"choices":[{"message":{"content":"${'y'.repeat(CHAT_BODY_MAX_BYTES - 100)}"}}]}`, { status: 200 }));
    expect((await fits.run()).text).toHaveLength(CHAT_BODY_MAX_BYTES - 100);
  });

  it('a model list over its limit gives no models (the endpoint still answers 200: the key is fine)', async () => {
    const big = JSON.stringify({ data: Array.from({ length: 20_000 }, (_, i) => ({ id: `model-${i}-${'z'.repeat(20)}` })) });
    expect(big.length).toBeGreaterThan(MODELS_BODY_MAX_BYTES);
    const t = setup(() => new Response(big, { status: 200 }));
    const status = await t.service.refresh(true);
    expect(status.login).toBe('ok');
    expect(status.models).toBeUndefined();
  });

  it('a key echoed in an unbounded error body is cut and redacted', async () => {
    const t = setup(() => new Response(`Incorrect API key provided: ${KEY} ${'q'.repeat(5 * 1024 * 1024)}`, { status: 401 }));
    const err = (await t.run().catch((e: unknown) => e)) as Error;
    expect(err.message).not.toContain(KEY);
    expect(err.message.length).toBeLessThan(500);
  });
});
