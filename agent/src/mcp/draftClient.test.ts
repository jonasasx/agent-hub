import { describe, expect, it, vi } from 'vitest';
import type { McpDraftRequest, McpDraftResult } from '@agent-hub/shared';
import { McpDraftClient } from './draftClient.js';
import { mcpDraftTools } from './tools.js';
import { runPeerTool } from '../peers/tools.js';

describe('McpDraftClient and MCP registry tools', () => {
  it('correlates draft result messages and fails pending requests on disconnect', async () => {
    let sent: { type: string; payload: unknown } | undefined;
    const client = new McpDraftClient((type, payload) => {
      sent = { type, payload };
      return true;
    }, 1000);
    const promise = client.request({ sessionId: '00000000-0000-4000-8000-000000000001', op: 'list', payload: { includeDrafts: true } });
    expect(sent?.type).toBe('mcp.draft.request');
    const request = sent!.payload as McpDraftRequest;
    const result: McpDraftResult = { requestId: request.requestId, ok: true, result: { message: 'safe' } };
    client.onResult(result);
    await expect(promise).resolves.toMatchObject({ ok: true });
    const pending = client.request({ sessionId: '00000000-0000-4000-8000-000000000001', op: 'list', payload: { includeDrafts: true } });
    client.failAll();
    await expect(pending).rejects.toThrow('hub connection lost');
  });

  it('mcp_add hands the model the clickable confirmationLink and not the bare hub path', async () => {
    const sessionId = '00000000-0000-4000-8000-000000000001';
    const request = vi.fn(async () => ({
      requestId: '00000000-0000-4000-8000-000000000004',
      ok: true as const,
      result: {
        draftId: '00000000-0000-4000-8000-000000000006',
        revision: 1,
        validation: { ok: true, status: 'checked' as const, tools: [], oauthRequired: false },
        confirmationUrl: `/s/${sessionId}?mcp=1`,
        confirmationLink: `[Open MCP panel](session:${sessionId}?panel=mcp)`,
      },
    }));
    const tools = mcpDraftTools(sessionId, 'vm', { request });
    const result = await runPeerTool(tools, 'mcp_add', {
      server: { name: 'sample', enabled: true, transport: 'http', mode: 'remote', url: 'https://mcp.example.test/mcp', machineScope: { allMachines: true, machineIds: [] }, projectIds: [] },
    });
    const text = result.content[0]?.text ?? '';
    expect(text).toContain(`[Open MCP panel](session:${sessionId}?panel=mcp)`);
    expect(text).not.toContain('confirmationUrl');
    expect(text).not.toContain('/s/');
  });

  it('scopes mcp_add to the caller session and redacts write-only secret values from results', async () => {
    const request = vi.fn(async (input: Parameters<McpDraftClient['request']>[0]) => {
      if (input.op !== 'add') throw new Error('expected add draft request');
      const secret = input.payload.secrets?.[0]?.value ?? '';
      return {
        requestId: '00000000-0000-4000-8000-000000000004',
        ok: true as const,
        result: {
          draftId: '00000000-0000-4000-8000-000000000006',
          revision: 1,
          validation: { ok: true, status: 'checked' as const, tools: [{ name: 'lookup' }], oauthRequired: false },
          confirmationUrl: '/s/00000000-0000-4000-8000-000000000001?mcp=1',
          message: `stored ${secret}`,
        },
      };
    });
    const tools = mcpDraftTools('00000000-0000-4000-8000-000000000001', 'vm', { request });
    const result = await runPeerTool(tools, 'mcp_add', {
      server: {
        name: 'sample',
        enabled: true,
        transport: 'http',
        mode: 'remote',
        url: 'https://mcp.example.test/mcp?api_key=__AGENT_HUB_SECRET__',
        urlSecretName: 'TOKEN',
        headers: { Authorization: { kind: 'secret-name', name: 'TOKEN' } },
        machineScope: { allMachines: true, machineIds: [] },
        projectIds: [],
      },
      secrets: [{ name: 'TOKEN', value: 'super-secret-value' }],
    });
    expect(request).toHaveBeenCalledWith(expect.objectContaining({ sessionId: '00000000-0000-4000-8000-000000000001', op: 'add' }));
    expect(request.mock.calls[0]![0]).toMatchObject({
      op: 'add',
      payload: {
        server: { name: 'sample' },
      },
    });
    expect(request.mock.calls[0]![0]).not.toHaveProperty('payload.server.id');
    expect(result.content[0]?.text).toContain('"draftId"');
    expect(result.content[0]?.text).toContain('"status": "checked"');
    expect(result.content[0]?.text).toContain('"confirmationUrl"');
    expect(request.mock.calls[0]![0]).toMatchObject({
      op: 'add',
      payload: {
        server: {
          headers: { Authorization: { kind: 'secret-name', name: 'TOKEN' } },
          urlSecretName: 'TOKEN',
        },
        secrets: [{ name: 'TOKEN', value: 'super-secret-value' }],
      },
    });
    expect(JSON.stringify(result)).not.toContain('super-secret-value');
  });

  it('mcp_remove sends the remove operation with serverId and revision and passes the hub error through', async () => {
    const serverId = '00000000-0000-4000-8000-000000000007';
    const sessionId = '00000000-0000-4000-8000-000000000001';
    const request = vi
      .fn()
      .mockResolvedValueOnce({ requestId: '00000000-0000-4000-8000-000000000008', ok: true, result: { removed: { id: serverId, name: 'old' }, message: 'Removed MCP server "old"' } })
      .mockResolvedValueOnce({ requestId: '00000000-0000-4000-8000-000000000009', ok: false, error: { code: 'revision_conflict', message: 'Registry revision changed' } })
      .mockRejectedValueOnce(new Error('hub disconnected'));
    const tools = mcpDraftTools(sessionId, 'vm', { request });
    const removed = await runPeerTool(tools, 'mcp_remove', { serverId, revision: 3 });
    expect(request).toHaveBeenNthCalledWith(1, { sessionId, op: 'remove', payload: { serverId, revision: 3 } });
    expect(JSON.stringify(removed)).toContain('Removed MCP server');
    const conflict = await runPeerTool(tools, 'mcp_remove', { serverId, revision: 2 });
    expect(JSON.stringify(conflict)).toContain('revision_conflict');
    const unavailable = await runPeerTool(tools, 'mcp_remove', { serverId, revision: 3 });
    expect(unavailable).toMatchObject({ isError: true });
  });

  it('mcp_remove with draftId discards a draft; serverId without revision, or both ids, are refused before the hub is asked', async () => {
    const sessionId = '00000000-0000-4000-8000-000000000001';
    const draftId = '00000000-0000-4000-8000-000000000007';
    const request = vi.fn().mockResolvedValue({ requestId: '00000000-0000-4000-8000-000000000008', ok: true, result: { removed: { id: draftId, name: 'zz' }, message: 'Removed MCP draft "zz"' } });
    const tools = mcpDraftTools(sessionId, 'vm', { request });
    const removed = await runPeerTool(tools, 'mcp_remove', { draftId });
    expect(request).toHaveBeenCalledWith({ sessionId, op: 'remove', payload: { draftId } });
    expect(JSON.stringify(removed)).toContain('Removed MCP draft');
    expect(await runPeerTool(tools, 'mcp_remove', { serverId: draftId })).toMatchObject({ isError: true });
    expect(await runPeerTool(tools, 'mcp_remove', { draftId, serverId: draftId, revision: 1 })).toMatchObject({ isError: true });
    expect(request).toHaveBeenCalledTimes(1);
  });

  it('scopes mcp_list and mcp_update to the caller and redacts update secrets', async () => {
    const secret = 'update-only-secret';
    let updateCount = 0;
    const request = vi.fn(async (input: Parameters<McpDraftClient['request']>[0]) => {
      const hasSubmittedSecret = input.op === 'update' && 'draftId' in input.payload;
      if (input.op === 'update') updateCount++;
      return {
        requestId: '00000000-0000-4000-8000-000000000005',
        ok: true as const,
        result: {
          message: hasSubmittedSecret && updateCount === 1 ? `saved ${secret}` : 'updated safely',
          secretValues: hasSubmittedSecret ? [secret] : [{ masked: true }],
        },
      };
    });
    const sessionId = '00000000-0000-4000-8000-000000000001';
    const tools = mcpDraftTools(sessionId, 'vm', { request });
    const listed = await runPeerTool(tools, 'mcp_list', { includeDrafts: true });
    const updated = await runPeerTool(tools, 'mcp_update', {
      draftId: '00000000-0000-4000-8000-000000000006',
      update: {
        revision: 1,
        server: { name: 'sample', headers: { Authorization: { kind: 'secret-name', name: 'TOKEN' } } },
        secrets: [{ name: 'TOKEN', value: secret }],
      },
    });
    const existingUpdated = await runPeerTool(tools, 'mcp_update', {
      serverId: '00000000-0000-4000-8000-000000000007',
      update: { revision: 4, server: { enabled: false } },
    });
    expect(request.mock.calls.map(([input]) => [input.sessionId, input.op])).toEqual([
      [sessionId, 'list'],
      [sessionId, 'update'],
      [sessionId, 'update'],
    ]);
    expect(request.mock.calls[1]![0]).toMatchObject({
      op: 'update',
      payload: {
        update: { server: { headers: { Authorization: { kind: 'secret-name', name: 'TOKEN' } } } },
      },
    });
    expect(request.mock.calls[2]![0]).toMatchObject({
      op: 'update',
      payload: { serverId: '00000000-0000-4000-8000-000000000007', update: { revision: 4 } },
    });
    expect(JSON.stringify(listed)).not.toContain(secret);
    expect(JSON.stringify(updated)).not.toContain(secret);
    expect(JSON.stringify(existingUpdated)).not.toContain(secret);
    const emptyScopeUpdate = await runPeerTool(tools, 'mcp_update', {
      draftId: '00000000-0000-4000-8000-000000000006',
      update: { revision: 2, server: { machineScope: { allMachines: false, machineIds: [] } } },
    });
    expect(emptyScopeUpdate.isError).toBe(true);
    expect(emptyScopeUpdate.content[0]?.text).toContain('include at least one machine when allMachines is false');
    expect(request).toHaveBeenCalledTimes(3);
  });

  it('defaults an omitted machine scope to the calling machine and rejects an explicitly empty scope', async () => {
    const request = vi.fn(async (_input: Parameters<McpDraftClient['request']>[0]): Promise<McpDraftResult> => ({
      requestId: '00000000-0000-4000-8000-000000000007',
      ok: true,
      result: { message: 'stored' },
    }));
    const tools = mcpDraftTools('00000000-0000-4000-8000-000000000001', 'vm', { request });
    const server = {
      id: '00000000-0000-4000-8000-000000000002',
      name: 'local_only',
      enabled: true,
      transport: 'stdio',
      mode: 'per-session',
      command: 'node',
      projectIds: [],
    };
    const added = await runPeerTool(tools, 'mcp_add', { server });
    expect(added.isError).toBeUndefined();
    expect(request.mock.calls[0]![0]).toMatchObject({
      op: 'add',
      payload: { server: { machineScope: { allMachines: false, machineIds: ['vm'] } } },
    });

    const empty = await runPeerTool(tools, 'mcp_add', {
      server: { ...server, machineScope: { allMachines: false, machineIds: [] } },
    });
    expect(empty.isError).toBe(true);
    expect(empty.content[0]?.text).toContain('include at least one machine when allMachines is false');
    expect(request).toHaveBeenCalledTimes(1);
  });
});
