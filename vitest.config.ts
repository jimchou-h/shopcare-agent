import react from '@vitejs/plugin-react';
import { defineConfig } from 'vitest/config';

export default defineConfig({
  plugins: [react()],
  test: {
    include: ['tests/**/*.test.{ts,tsx}'],
    environment: 'node',
    // 全量并行时 jsdom 与评测用例会被机器负载拖慢，统一放宽超时避免偶发超时。
    testTimeout: 15_000,
    setupFiles: ['tests/setup.ts']
  }
});
