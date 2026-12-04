import { defineConfig } from 'vitest/config';

export default defineConfig({
  // pnpm's peer graph can expose another Vitest instance through hoisted dependencies.
  // Test declarations must use the same collector as the worker.
  resolve: { dedupe: ['vitest'] },
  test: {
    globals: true,
    environment: 'node',
  },
});
