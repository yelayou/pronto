/**
 * QStash retries for customer messages (PRO-82).
 *
 * Our own modules are mocked (the customer handler, the dedup table, the
 * WhatsApp sender, rate limiting); no Supabase or Twilio SDK is touched.
 * The dedup mock keeps claims in memory, so a retried delivery behaves the
 * way it would against the real processed_messages table.
 */

import { describe, it, expect, vi, beforeEach } from 'vitest'

const claims = vi.hoisted(() => new Set<string>())
const deduplicateMessage = vi.hoisted(() => vi.fn())
const releaseMessage = vi.hoisted(() => vi.fn())
const handleCustomerMessage = vi.hoisted(() => vi.fn())
const sendWhatsApp = vi.hoisted(() => vi.fn())
const checkRateLimit = vi.hoisted(() => vi.fn())
const verifyQStashSignature = vi.hoisted(() => vi.fn())

vi.mock('@/lib/supabase/idempotency', () => ({ deduplicateMessage, releaseMessage }))
vi.mock('@/lib/customer/handler', () => ({ handleCustomerMessage }))
const handleDispatcherMessage = vi.hoisted(() => vi.fn())
vi.mock('@/lib/dispatcher/handler', () => ({ handleDispatcherMessage }))
vi.mock('@/lib/twilio/client', () => ({ sendWhatsApp }))
vi.mock('@/lib/ratelimit', () => ({ checkRateLimit }))
vi.mock('@/lib/supabase/client', () => ({ supabase: {} }))
vi.mock('@/lib/qstash/client', () => ({ verifyQStashSignature, QSTASH_RETRIES: 3 }))

import { processWebhookPayload, type DeliveryAttempt } from '@/lib/webhook/processor'
import { RetryableFailure, CommittedWriteError } from '@/lib/webhook/failures'
import { InvalidTransitionError } from '@/lib/customer/stateMachine'
import { POST as worker } from '@/app/api/worker/route'

const FROM = 'whatsapp:+14165550100'
const SID = 'SM0123456789abcdef0123456789abcd'
const PAYLOAD = { From: FROM, To: 'whatsapp:+14165550000', Body: 'ride from Union to Pearson', MessageSid: SID, AccountSid: 'AC0123' }
const OUTAGE = "We're experiencing a brief outage — please try again in a few minutes 🙏"

const FIRST: DeliveryAttempt = { retried: 0, final: false }
const RETRY: DeliveryAttempt = { retried: 1, final: false }
const LAST: DeliveryAttempt = { retried: 3, final: true }

const outage = () => new TypeError('fetch failed')

beforeEach(() => {
  vi.clearAllMocks()
  claims.clear()
  process.env.DISPATCHER_PHONE = '+14165559999'
  // Same contract as the real table: the first claim wins, later ones are duplicates.
  deduplicateMessage.mockImplementation(async (sid: string) => {
    if (claims.has(sid)) return true
    claims.add(sid)
    return false
  })
  releaseMessage.mockImplementation(async (sid: string) => {
    claims.delete(sid)
  })
  checkRateLimit.mockResolvedValue({ limited: false, shouldNotify: false })
  sendWhatsApp.mockResolvedValue(undefined)
  verifyQStashSignature.mockResolvedValue(true)
})

describe('processWebhookPayload — retries', () => {
  it('first attempt fails for a temporary reason, the retry succeeds: one reply, processed once', async () => {
    handleCustomerMessage.mockRejectedValueOnce(outage()).mockResolvedValueOnce('Which terminal at Pearson?')

    await expect(processWebhookPayload(PAYLOAD, FIRST)).rejects.toBeInstanceOf(RetryableFailure)
    expect(sendWhatsApp).not.toHaveBeenCalled() // no outage message while a retry is coming

    await processWebhookPayload(PAYLOAD, RETRY)
    expect(sendWhatsApp).toHaveBeenCalledTimes(1)
    expect(sendWhatsApp).toHaveBeenCalledWith(FROM, 'Which terminal at Pearson?')

    // A late duplicate delivery after success is still dropped.
    await processWebhookPayload(PAYLOAD, { retried: 2, final: false })
    expect(handleCustomerMessage).toHaveBeenCalledTimes(2)
    expect(sendWhatsApp).toHaveBeenCalledTimes(1)
  })

  it('a retry is not rate-limited again (it was counted on its first delivery)', async () => {
    handleCustomerMessage.mockResolvedValue('ok')
    checkRateLimit.mockResolvedValue({ limited: true, shouldNotify: true })

    await processWebhookPayload(PAYLOAD, RETRY)

    expect(checkRateLimit).not.toHaveBeenCalled()
    expect(sendWhatsApp).toHaveBeenCalledWith(FROM, 'ok')
  })

  it('on the last attempt a temporary failure sends the outage message and keeps the claim', async () => {
    handleCustomerMessage.mockRejectedValue(outage())

    await expect(processWebhookPayload(PAYLOAD, LAST)).rejects.toBeInstanceOf(TypeError)

    expect(sendWhatsApp).toHaveBeenCalledWith(FROM, OUTAGE)
    expect(releaseMessage).not.toHaveBeenCalled()
  })

  it('inline processing (no attempt given) is a single, final attempt', async () => {
    handleCustomerMessage.mockRejectedValue(outage())

    await expect(processWebhookPayload(PAYLOAD)).rejects.toBeInstanceOf(TypeError)

    expect(sendWhatsApp).toHaveBeenCalledWith(FROM, OUTAGE)
  })

  it('a permanent failure is not retried', async () => {
    handleCustomerMessage.mockRejectedValue(new InvalidTransitionError('awaiting_pax', 'idle'))

    await expect(processWebhookPayload(PAYLOAD, FIRST)).rejects.toBeInstanceOf(InvalidTransitionError)

    expect(sendWhatsApp).toHaveBeenCalledWith(FROM, OUTAGE)
    expect(releaseMessage).not.toHaveBeenCalled()
  })

  it('a failure after the booking was created is not retried, even if temporary', async () => {
    handleCustomerMessage.mockRejectedValue(new CommittedWriteError('Booking #4 created', outage()))

    await expect(processWebhookPayload(PAYLOAD, FIRST)).rejects.toBeInstanceOf(CommittedWriteError)

    expect(releaseMessage).not.toHaveBeenCalled()
    expect(sendWhatsApp).toHaveBeenCalledWith(FROM, OUTAGE)
  })

  it('if the claim cannot be released, the failure is handled now (a retry would be dropped)', async () => {
    handleCustomerMessage.mockRejectedValue(outage())
    releaseMessage.mockRejectedValue(new Error('db down'))

    await expect(processWebhookPayload(PAYLOAD, FIRST)).rejects.toBeInstanceOf(TypeError)

    expect(sendWhatsApp).toHaveBeenCalledWith(FROM, OUTAGE)
  })

  it('a failed reply send is not retried: the conversation was already saved', async () => {
    handleCustomerMessage.mockResolvedValue('Which terminal at Pearson?')
    sendWhatsApp.mockRejectedValue(Object.assign(new Error('Twilio down'), { status: 503 }))

    const err = await processWebhookPayload(PAYLOAD, FIRST).catch((e: unknown) => e)

    expect(err).not.toBeInstanceOf(RetryableFailure)
    expect(releaseMessage).not.toHaveBeenCalled()
  })
})

describe('POST /api/worker — tells QStash whether to retry', () => {
  function delivery(retried?: number) {
    const headers = new Headers({ 'upstash-signature': 'sig' })
    if (retried !== undefined) headers.set('upstash-retried', String(retried))
    return new Request('https://pronto.example.com/api/worker', {
      method: 'POST',
      headers,
      body: JSON.stringify(PAYLOAD),
    })
  }

  it('returns 503 on a retryable failure, so QStash delivers it again', async () => {
    handleCustomerMessage.mockRejectedValue(outage())

    const res = await worker(delivery(0) as never)

    expect(res.status).toBe(503)
  })

  it('treats Upstash-Retried = QSTASH_RETRIES as the last attempt: 200 and the outage message', async () => {
    handleCustomerMessage.mockRejectedValue(outage())

    const res = await worker(delivery(3) as never)

    expect(res.status).toBe(200)
    expect(sendWhatsApp).toHaveBeenCalledWith(FROM, OUTAGE)
  })

  it('returns 200 for a permanent failure', async () => {
    handleCustomerMessage.mockRejectedValue(new Error('bug'))

    const res = await worker(delivery(0) as never)

    expect(res.status).toBe(200)
  })

  it('returns 200 when processing succeeds', async () => {
    handleCustomerMessage.mockResolvedValue('Hi!')

    const res = await worker(delivery() as never)

    expect(res.status).toBe(200)
    expect(sendWhatsApp).toHaveBeenCalledWith(FROM, 'Hi!')
  })
})

// ─── Dispatcher location pins (PRO-108) ──────────────────────────────────────

describe('dispatcher messages', () => {
  const DISPATCHER = { ...PAYLOAD, From: 'whatsapp:+14165559999' }

  it('passes a location pin to the dispatcher handler', async () => {
    handleDispatcherMessage.mockResolvedValue('📍 Location updated.')
    await processWebhookPayload({ ...DISPATCHER, Body: '', Latitude: '43.6532', Longitude: '-79.3832' })
    expect(handleDispatcherMessage).toHaveBeenCalledWith('', { lat: 43.6532, lng: -79.3832 })
    expect(handleCustomerMessage).not.toHaveBeenCalled()
  })

  it('passes no location for a text command', async () => {
    handleDispatcherMessage.mockResolvedValue('ok')
    await processWebhookPayload({ ...DISPATCHER, Body: 'On duty' })
    expect(handleDispatcherMessage).toHaveBeenCalledWith('On duty', undefined)
  })
})
