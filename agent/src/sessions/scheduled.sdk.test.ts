// compute-providers 4.6 (D6) against the real Agent SDK 0.3.310 and the user's Claude login (model haiku): `/loop` leaves a session cron, the
// `Stop` hook carries it in `session_crons`, the agent sends it as `session.scheduled` in the shape of the protocol; removing the loop empties the
// list; the end of the process sends an empty list. Catches a CLI that drops `session_crons` or changes its fields.
// Slow and billed to the subscription, so opt-in: AGENT_HUB_REAL_SDK=1 npx vitest run --project agent agent/src/sessions/scheduled.sdk.test.ts
import { randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import { query } from '@anthropic-ai/claude-agent-sdk';
import { afterAll, describe, expect, it } from 'vitest';
import { sessionScheduledPayload, type HubMessage, type PayloadOf } from '@agent-hub/shared';
import { createLogger } from '../log.js';
import { TurnTracker } from '../turns.js';
import { encodeCwd } from '../transcripts/tailer.js';
import { SessionManager } from './manager.js';

const RUN = process.env.AGENT_HUB_REAL_SDK === '1';
const MODEL = process.env.AGENT_HUB_TEST_MODEL ?? 'haiku';

type Sent = { type: string; payload: Record<string, unknown> };
const cmd = <T extends HubMessage['type']>(type: T, payload: PayloadOf<HubMessage, T>): HubMessage => ({ v: 1, ts: Date.now(), id: randomUUID(), type, payload }) as HubMessage;

async function until<T>(read: () => T | undefined, what: string, context: () => string, ms = 180_000): Promise<T> {
  const end = Date.now() + ms;
  for (;;) {
    const v = read();
    if (v !== undefined) return v;
    if (Date.now() > end) throw new Error(`timed out waiting for ${what}; seen: ${context()}`);
    await new Promise(r => setTimeout(r, 200));
  }
}

describe.skipIf(!RUN)('scheduled work with the real SDK (/loop, session_crons)', () => {
  const cwd = mkdtempSync(join(tmpdir(), 'agenthub-loop-'));
  const sent: Sent[] = [];
  const turns = new TurnTracker();
  const lines: string[] = [];
  const mgr = new SessionManager({
    send: (type, payload) => {
      turns.observe(type, payload);
      sent.push({ type, payload: payload as Record<string, unknown> });
    },
    log: createLogger({ level: 'debug', write: l => void lines.push(l) }),
    queryFn: p => query(p),
    hubProtocol: () => '1.27',
    stopGraceMs: 10_000,
    // a plain process: no user MCP servers or hooks of the machine
    extraOptions: { settingSources: [], mcpServers: {}, strictMcpConfig: true },
  });
  const sessionId = randomUUID();
  afterAll(async () => {
    await mgr.stopAll(10_000);
    for (const p of [cwd, join(homedir(), '.claude', 'projects', encodeCwd(cwd))]) {
      try {
        rmSync(p, { recursive: true, force: true, maxRetries: 5, retryDelay: 500 });
      } catch {
        // left in the temporary directory
      }
    }
  });

  // what the test saw, for the message of a timeout
  const seen = () =>
    JSON.stringify(
      sent.filter(m => m.type !== 'session.partial').map(m => ({ type: m.type, items: m.payload.items, result: m.payload.resultText ?? m.payload.errorText, state: m.payload.state })),
    ).slice(-6000);
  const scheduled = () => sent.filter(m => m.type === 'session.scheduled' && m.payload.sessionId === sessionId);
  const results = () => sent.filter(m => m.type === 'session.result' && m.payload.sessionId === sessionId);

  it('a /loop is reported as one recurring cron item; removing it empties the list; the exit sends an empty list', { timeout: 600_000 }, async () => {
    await mgr.handle(
      cmd('session.start', {
        sessionId,
        cwd,
        permissionMode: 'bypassPermissions',
        model: MODEL,
        prompt: '/loop 30m say the word ping and nothing else',
        promptUuid: randomUUID(),
      }),
    );
    // the first Stop that reports the loop; the CLI may run the loop prompt once right away
    const first = await until(() => scheduled().find(m => (m.payload.items as unknown[]).length > 0), 'session.scheduled with the loop', seen);
    const parsed = sessionScheduledPayload.parse(first.payload);
    // the format of a live session_crons item goes into the report of the task
    console.log('session.scheduled from the real SDK:', JSON.stringify(parsed));
    expect(parsed.items).toHaveLength(1);
    const item = parsed.items[0]!;
    expect(item.recurring).toBe(true);
    expect(item.cron.trim().split(/\s+/)).toHaveLength(5);
    expect(item.prompt).toMatch(/ping/i);
    expect(item.id).not.toBe('');
    expect(turns.wakeReasons()).toContainEqual({ kind: 'scheduled', sessionId, detail: item.cron });

    const before = results().length;
    await mgr.handle(cmd('session.send', { sessionId, text: 'Cancel the loop you scheduled (delete its cron job) and reply with the word done.', promptUuid: randomUUID() }));
    await until(() => (results().length > before ? true : undefined), 'the turn that removes the loop', seen);
    const last = await until(
      () => {
        const l = scheduled().at(-1);
        return l && (l.payload.items as unknown[]).length === 0 ? l : undefined;
      },
      'an empty session.scheduled',
      seen,
    );
    expect(last.payload.items).toEqual([]);
    expect(turns.wakeReasons().filter(r => r.kind === 'scheduled')).toEqual([]);

    await mgr.handle(cmd('session.stop', { sessionId, reason: 'sleep' }));
    const exitAt = sent.findIndex(m => m.type === 'session.exited' && m.payload.sessionId === sessionId);
    expect(exitAt).toBeGreaterThanOrEqual(0);
    expect(sent.slice(exitAt).find(m => m.type === 'session.scheduled')?.payload.items).toEqual([]);
  });
});
