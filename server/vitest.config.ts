import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    include: ['src/**/*.test.ts'],
    // Integration tests wait for protocol messages with their own, shorter
    // timeouts, which report what was received; the test timeout must not
    // cut them off first.
    testTimeout: 30_000,
    hookTimeout: 30_000,
  },
});
