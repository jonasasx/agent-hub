import { describe, expect, it } from 'vitest';
import { ESLint } from 'eslint';

// provider-unification D11 / task 2.4: the rule against provider names in hub, web and shared.
const eslint = new ESLint({ cwd: process.cwd() });

async function violations(filePath: string, code: string): Promise<number> {
  const [result] = await eslint.lintText(code, { filePath });
  return result!.messages.filter(m => m.ruleId === 'no-restricted-syntax').length;
}

describe('provider name literals', () => {
  it('reports an error, not a warning', async () => {
    const [result] = await eslint.lintText(
      `export const f = (p: string) => p === 'claude';
`,
      { filePath: 'hub/src/sessions/example.ts' },
    );
    expect(result!.messages.map(m => m.severity)).toEqual([2]);
  });

  it.each(['claude', 'codex', 'qwen'])('flags %s in an expression', async name => {
    expect(await violations('hub/src/sessions/example.ts', `export const f = (p: string) => p === '${name}';\n`)).toBe(1);
  });

  it('flags a literal in a type position', async () => {
    expect(await violations('web/src/features/example.ts', `export type P = 'claude' | 'codex';\n`)).toBe(2);
  });

  it('flags a literal in a case clause and an object value in shared', async () => {
    expect(await violations('shared/src/example.ts', `export function f(p: string) { switch (p) { case 'qwen': return { v: 'codex' }; } }\n`)).toBe(2);
  });

  it('does not flag other strings', async () => {
    expect(await violations('hub/src/example.ts', `export const f = 'claude-opus' + 'codex.home';\n`)).toBe(0);
  });

  it.each([
    'hub/src/sessions/example.test.ts',
    'hub/src/sessions/example.int.test.ts',
    'web/src/features/example.test.tsx',
    'web/src/test/factories.ts',
    'hub/src/test/fixtures/example.ts',
    'web/src/features/limits/fixtures.ts',
    'shared/src/providers.ts',
  ])('does not flag %s', async file => {
    expect(await violations(file, `export const f = (p: string) => p === 'claude';\n`)).toBe(0);
  });

  it('does not apply to the agent adapters', async () => {
    expect(await violations('agent/src/providers/codex/example.ts', `export const f = (p: string) => p === 'codex';\n`)).toBe(0);
  });
});
