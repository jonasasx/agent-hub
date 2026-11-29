import js from '@eslint/js';
import tseslint from 'typescript-eslint';
import reactHooks from 'eslint-plugin-react-hooks';
import globals from 'globals';

// provider-unification D11: hub, web and shared do not compare with or branch on the name of a provider; behaviour follows the capabilities
// in the provider registry. The names live in the registry (shared/src/providers.ts, added in stage 3) and in the agent adapters (agent/src/providers).
// Mode: error. Exceptions: the registry, the agent adapters (agent/ is outside the rule), tests, migrations, fixtures. A name that is not a session provider (an MCP import source, say) — `eslint-disable-next-line` with the reason.
export const PROVIDER_LITERAL_SELECTOR = 'Literal[value=/^(claude|codex|qwen)$/]';
export const PROVIDER_LITERAL_FILES = ['hub/src/**/*.{ts,tsx}', 'web/src/**/*.{ts,tsx}', 'shared/src/**/*.{ts,tsx}'];
export const PROVIDER_LITERAL_IGNORES = ['**/*.test.ts', '**/*.test.tsx', '**/*.int.test.ts', '**/test/**', '**/fixtures/**', '**/fixtures.ts', 'hub/migrations/**', 'shared/src/providers.ts'];

export default tseslint.config(
  { ignores: ['**/dist/**', '**/node_modules/**', '**/coverage/**', 'docs/**', 'e2e/playwright-report/**', 'desktop/release/**'] },
  js.configs.recommended,
  ...tseslint.configs.recommended,
  {
    files: ['**/*.{ts,tsx,js,mjs}'],
    languageOptions: { globals: { ...globals.node } },
    rules: {
      '@typescript-eslint/no-unused-vars': ['error', { argsIgnorePattern: '^_', varsIgnorePattern: '^_' }],
    },
  },
  {
    files: ['web/**/*.{ts,tsx}'],
    languageOptions: { globals: { ...globals.browser } },
    plugins: { 'react-hooks': reactHooks },
    rules: {
      'react-hooks/rules-of-hooks': 'error',
      'react-hooks/exhaustive-deps': 'warn',
    },
  },
  {
    files: PROVIDER_LITERAL_FILES,
    ignores: PROVIDER_LITERAL_IGNORES,
    rules: {
      'no-restricted-syntax': ['error', { selector: PROVIDER_LITERAL_SELECTOR, message: 'Do not name a provider here: use the provider registry and its capabilities (provider-unification D11).' }],
    },
  },
  {
    files: ['web/public/**/*.js'],
    languageOptions: { globals: { ...globals.serviceworker } },
  },
);
