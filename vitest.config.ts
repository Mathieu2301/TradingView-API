import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    include: ['tests/**/*.test.ts'],
    exclude: process.env.TICKWIRE_LIVE ? [] : ['tests/live/**'],
    coverage: { include: ['src/**'] },
  },
});
