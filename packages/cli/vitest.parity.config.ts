import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    include: ['src/plugin-resolution.parity.test.ts'],
    ...(process.env['AIPM_PARITY_SAME_REVISION'] === '1'
      ? { testNamePattern: /^compares bare names and explicit paths on the same revision$/ }
      : {}),
    testTimeout: 30_000,
  },
});
