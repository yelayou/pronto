/**
 * The rate limiter fails open when Upstash Redis is unreachable (PRO-105).
 *
 * The Upstash SDKs are mocked so every Redis call fails like a deleted
 * database does ("fetch failed"). The message must go through, with a warning.
 */

import { describe, it, expect, vi, beforeEach } from 'vitest'

const warn = vi.hoisted(() => {
  process.env.UPSTASH_REDIS_REST_URL = 'https://gone.upstash.io'
  process.env.UPSTASH_REDIS_REST_TOKEN = 'token'
  return vi.fn()
})

vi.mock('@upstash/redis', () => ({
  Redis: vi.fn(function () {
    return { set: vi.fn().mockRejectedValue(new TypeError('fetch failed')) }
  }),
}))

vi.mock('@upstash/ratelimit', () => {
  const Ratelimit = vi.fn(function () {
    return { limit: vi.fn().mockRejectedValue(new TypeError('fetch failed')) }
  })
  return { Ratelimit: Object.assign(Ratelimit, { slidingWindow: vi.fn() }) }
})

vi.mock('@/lib/logger', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/logger')>()
  return { ...actual, logger: { ...actual.logger, warn } }
})

import { checkRateLimit, _clearMemStoreForTesting } from '@/lib/ratelimit'

beforeEach(() => {
  warn.mockClear()
  _clearMemStoreForTesting()
})

describe('checkRateLimit — Redis unreachable', () => {
  it('lets the message through and logs a warning with the phone masked', async () => {
    const result = await checkRateLimit('whatsapp:+14165550100')

    expect(result).toEqual({ limited: false, shouldNotify: false })
    expect(warn).toHaveBeenCalledTimes(1)
    const [message, ctx, err] = warn.mock.calls[0]
    expect(message).toContain('Rate limit check failed')
    expect(JSON.stringify(ctx)).not.toContain('4165550100')
    expect((err as Error).message).toBe('fetch failed')
  })

  it('still throttles rapid-fire messages with the in-memory limiter', async () => {
    await checkRateLimit('whatsapp:+14165550101')
    const second = await checkRateLimit('whatsapp:+14165550101')

    expect(second.limited).toBe(true)
  })
})
