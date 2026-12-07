import { defineConfig } from 'vitest/config'
import path from 'path'

// Run tests in UTC, like Vercel, so code that reads the server's local clock
// instead of Toronto time fails here rather than only in production (PRO-75).
process.env.TZ = 'UTC'

export default defineConfig({
  test: {
    environment: 'node',
    globals: true,
    coverage: {
      provider: 'v8',
      reporter: ['text', 'json', 'html'],
      include: ['src/lib/**/*.ts'],
      exclude: ['src/lib/**/*.test.ts'],
    },
  },
  resolve: {
    alias: {
      '@': path.resolve(__dirname, './src'),
    },
  },
})
