// review F3 (MCP-6): the code 409 mcp_actions_unsupported (a provider without panel actions) has its own text
import { describe, expect, it } from 'vitest';
import { ApiError } from '../../api/client';
import { mcpErrorText } from './actions';

describe('mcpErrorText', () => {
  it('mcp_actions_unsupported: «Для этого агента действие недоступно», not the general failure', () => {
    expect(mcpErrorText(new ApiError(409, 'mcp_actions_unsupported'))).toEqual({ code: 'mcp_actions_unsupported', message: 'Для этого агента действие недоступно' });
  });

  it('the text of the hub still wins when it sent one', () => {
    expect(mcpErrorText(new ApiError(409, 'mcp_actions_unsupported', 'Текст хаба')).message).toBe('Текст хаба');
  });
});
