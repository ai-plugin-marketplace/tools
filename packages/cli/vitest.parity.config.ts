import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    include: ['src/plugin-resolution.parity.test.ts'],
    testTimeout: 30_000,
  },
});
