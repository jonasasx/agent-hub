// compute-providers 6.5 (D9): the tools home_repo_get and home_repo_set of the built-in agent-hub server — offered with a hub of 1.27+, the same
// definitions for the sessions of every provider (Claude wraps them into an SDK server, Codex and Qwen take the definitions), no confirmation.
import { describe, expect, it } from 'vitest';
import { PEERS_READ_TOOL_NAMES, PEERS_SERVER_NAME, peersRequestPayload } from '@agent-hub/shared';
import { peersToolDefs, peersTools, runPeerTool } from './tools.js';

const SID = '0b3c1b3e-6b0a-4a52-9a4e-1d0a8d6f2f11';

function client(answer: unknown = { remote: 'https://gitlab.example.com/alice/notes.git', folder: 'notes' }) {
  const requests: unknown[] = [];
  return { requests, client: { request: async (p: unknown) => (requests.push(p), answer) } };
}

describe('home_repo tools of the agent-hub server', () => {
  it('are offered only with the homeRepo option (a hub of 1.27+)', () => {
    const { client: c } = client();
    expect(peersToolDefs(SID, c as never, { projects: true }).map(d => d.name)).not.toContain('home_repo_get');
    const names = peersToolDefs(SID, c as never, { projects: true, homeRepo: true }).map(d => d.name);
    expect(names).toEqual(expect.arrayContaining(['home_repo_get', 'home_repo_set']));
  });

  it('home_repo_get is read-only and asked of nobody; home_repo_set changes the profile', () => {
    const { client: c } = client();
    const defs = Object.fromEntries(peersToolDefs(SID, c as never, { homeRepo: true }).map(d => [d.name, d]));
    expect(defs.home_repo_get!.readOnly).toBe(true);
    expect(defs.home_repo_set!.readOnly).toBe(false);
    expect(PEERS_READ_TOOL_NAMES).toContain(`mcp__${PEERS_SERVER_NAME}__home_repo_get`);
    expect(PEERS_READ_TOOL_NAMES).not.toContain(`mcp__${PEERS_SERVER_NAME}__home_repo_set`);
  });

  it('send the ops of the protocol with this session as the caller and return the answer of the hub', async () => {
    const { client: c, requests } = client();
    const defs = peersToolDefs(SID, c as never, { homeRepo: true });
    const got = await runPeerTool(defs, 'home_repo_get', {});
    expect(JSON.parse(got.content[0]!.text)).toEqual({ remote: 'https://gitlab.example.com/alice/notes.git', folder: 'notes' });
    await runPeerTool(defs, 'home_repo_set', { remote: 'git@gitlab.example.com:alice/notes.git', folder: 'notes' });
    await runPeerTool(defs, 'home_repo_set', { remote: null });
    expect(requests).toEqual([
      { op: 'home_repo_get', sessionId: SID },
      { op: 'home_repo_set', sessionId: SID, remote: 'git@gitlab.example.com:alice/notes.git', folder: 'notes' },
      { op: 'home_repo_set', sessionId: SID, remote: null },
    ]);
    for (const r of requests) expect(peersRequestPayload.safeParse(r).success).toBe(true);
  });

  it('a call without remote is an invalid call, not a removal', async () => {
    const { client: c, requests } = client();
    const r = await runPeerTool(peersToolDefs(SID, c as never, { homeRepo: true }), 'home_repo_set', {});
    expect(r.isError).toBe(true);
    expect(requests).toEqual([]);
  });

  it('the SDK server of Claude has the same tools', () => {
    const { client: c } = client();
    expect(peersTools(SID, c as never, { homeRepo: true }).map(t => t.name)).toEqual(peersToolDefs(SID, c as never, { homeRepo: true }).map(d => d.name));
  });
});
