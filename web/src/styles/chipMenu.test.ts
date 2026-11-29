// review F3 (L7): the look of a disabled option of the agent menu is for that option only; the other chip menus keep the common fading
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';

const css = readFileSync(join(__dirname, 'app.css'), 'utf8');

describe('chip menu rules', () => {
  it('«opacity: 1» of a disabled button and the wrapping apply to the provider option only', () => {
    const rules = css.split('\n').filter(l => /^\.chip-menu button[^{]*\{/.test(l));
    const unscoped = rules.filter(l => !l.includes('.opt-provider'));
    for (const l of unscoped) {
      expect(l).not.toMatch(/opacity:\s*1/);
      expect(l).not.toMatch(/flex-wrap/);
      expect(l).not.toMatch(/:disabled/);
    }
    expect(rules.some(l => /^\.chip-menu button\.opt-provider:disabled\s*\{[^}]*opacity:\s*1/.test(l))).toBe(true);
  });
});
