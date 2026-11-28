import { defineConfig } from 'vitest/config'

// These tests run a local chain through simulated days. A slow machine needs more than the default five seconds.
export default defineConfig({ test: { testTimeout: 120_000, hookTimeout: 120_000 } })
