// compute-providers, A4 of the review: session_spawn on a managed machine is answered by the hub before the agent stops waiting for the answer — else
// the tool call ends with a timeout while the child is still made, and a retry of the model makes a second one.
import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { MANAGED_SPAWN_WAIT_MS } from '../sessions/service.js';

describe('the wait of session_spawn for a managed machine', () => {
  it('is shorter than the wait of the agent for the answer of the hub, with a margin for the launch after it', () => {
    const src = readFileSync(new URL('../../../agent/src/peers/client.ts', import.meta.url), 'utf8');
    const m = /PEERS_REQUEST_TIMEOUT_MS = ([\d_]+)/.exec(src);
    expect(m).not.toBeNull();
    const agentWaitMs = Number(m![1]!.replace(/_/g, ''));
    expect(MANAGED_SPAWN_WAIT_MS).toBeLessThanOrEqual(agentWaitMs - 15_000);
  });
});
