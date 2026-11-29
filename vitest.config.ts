import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    projects: ['shared', 'hub', 'hub/vitest.migrations.config.ts', 'agent', 'web', 'desktop', { test: { name: 'lint-rules', include: ['scripts/**/*.test.ts'], testTimeout: 60_000 } }],
  },
});
