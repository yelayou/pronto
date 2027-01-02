/**
 * INTENT_MODEL is checked when intent.ts loads at runtime, but not during
 * `next build` (PRO-104). The staging build runs after `vercel pull`, which
 * only sees the placeholder "[SENSITIVE]" for Sensitive variables.
 */

import { describe, it, expect, vi, afterEach } from 'vitest'

const ENV = { ...process.env }

afterEach(() => {
  process.env = { ...ENV }
  vi.resetModules()
})

describe('intent.ts model check', () => {
  it('fails on load at runtime when INTENT_MODEL is malformed', async () => {
    process.env.INTENT_MODEL = '[SENSITIVE]'
    delete process.env.NEXT_PHASE

    await expect(import('@/lib/customer/intent')).rejects.toThrow('INTENT_MODEL must be')
  })

  it('loads during next build even with the Sensitive placeholder', async () => {
    process.env.INTENT_MODEL = '[SENSITIVE]'
    process.env.NEXT_PHASE = 'phase-production-build'

    await expect(import('@/lib/customer/intent')).resolves.toHaveProperty('extractIntent')
  })

  it('loads at runtime with a valid INTENT_MODEL and its key', async () => {
    process.env.INTENT_MODEL = 'google:gemini-3.5-flash-lite'
    process.env.GOOGLE_GENERATIVE_AI_API_KEY = 'test-key'
    delete process.env.NEXT_PHASE

    await expect(import('@/lib/customer/intent')).resolves.toHaveProperty('extractIntent')
  })
})
