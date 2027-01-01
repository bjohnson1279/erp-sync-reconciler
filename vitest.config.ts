import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    environment: 'node',
    include: ['tests/**/*.test.ts'],
    clearMocks: true,
    coverage: {
      provider: 'v8',
      include: ['src/**/*.ts'],
      reporter: ['text'],
      // Just below current coverage. Raise these as tests are added.
      thresholds: { statements: 83, branches: 71, functions: 90, lines: 83 },
    },
  },
});
