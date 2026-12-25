import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    testTimeout: 60000,
    hookTimeout: 60000,
    exclude: ['node_modules/**', 'dist/**', '.git/**', '我的花田.local/**', 'MaaPetit/**'],
  },
});
