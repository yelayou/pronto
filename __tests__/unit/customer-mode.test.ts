/**
 * Customer mode on the duty phone (PRO-114).
 *
 * Our own modules are mocked (both handlers, the dedup table, the WhatsApp
 * sender, rate limiting); no Supabase or Twilio SDK is touched.
 */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'

const handleCustomerMessage = vi.hoisted(() => vi.fn())
const handleDispatcherMessage = vi.hoisted(() => vi.fn())
const sendWhatsApp = vi.hoisted(() => vi.fn())
const checkRateLimit = vi.hoisted(() => vi.fn())
const deduplicateMessage = vi.hoisted(() => vi.fn())

vi.mock('@/lib/customer/handler', () => ({ handleCustomerMessage }))
vi.mock('@/lib/dispatcher/handler', () => ({ handleDispatcherMessage }))
vi.mock('@/lib/twilio/client', () => ({ sendWhatsApp }))
vi.mock('@/lib/ratelimit', () => ({ checkRateLimit }))
vi.mock('@/lib/supabase/idempotency', () => ({ deduplicateMessage, releaseMessage: vi.fn() }))
vi.mock('@/lib/supabase/client', () => ({ supabase: {} }))

import { processWebhookPayload } from '@/lib/webhook/processor'
import { customerModeEnabled, customerModeMessage, TWILIO_SANDBOX_NUMBER } from '@/lib/webhook/customerMode'

const DUTY = 'whatsapp:+14165559999'
const CUSTOMER = 'whatsapp:+14165550100'
const SANDBOX = `whatsapp:${TWILIO_SANDBOX_NUMBER}`
const message = (from: string, Body: string, extra: Record<string, string> = {}) => ({
  From: from,
  To: SANDBOX,
  Body,
  MessageSid: `SM${Math.random().toString(16).slice(2).padEnd(32, '0').slice(0, 32)}`,
  AccountSid: 'AC0123',
  ...extra,
})

const saved = { ...process.env }

beforeEach(() => {
  vi.clearAllMocks()
  process.env.DISPATCHER_PHONE = '+14165559999'
  process.env.CUSTOMER_MODE = 'on'
  process.env.TWILIO_WHATSAPP_NUMBER = SANDBOX
  checkRateLimit.mockResolvedValue({ limited: false, shouldNotify: false })
  deduplicateMessage.mockResolvedValue(false)
  handleCustomerMessage.mockResolvedValue('Got it — a *ride* to *Terminal 1*.')
  handleDispatcherMessage.mockResolvedValue('✅ Confirmed *#1*.')
  sendWhatsApp.mockResolvedValue(undefined)
})

afterEach(() => {
  process.env = { ...saved }
})

// ─── The guard ────────────────────────────────────────────────────────────────

describe('customerModeEnabled', () => {
  it('is on with CUSTOMER_MODE=on and the sandbox sender', () => {
    expect(customerModeEnabled({ CUSTOMER_MODE: 'on', TWILIO_WHATSAPP_NUMBER: SANDBOX })).toBe(true)
    expect(customerModeEnabled({ CUSTOMER_MODE: ' ON ', TWILIO_WHATSAPP_NUMBER: TWILIO_SANDBOX_NUMBER })).toBe(true)
  })

  it('is off without the variable, or with any other value', () => {
    expect(customerModeEnabled({ TWILIO_WHATSAPP_NUMBER: SANDBOX })).toBe(false)
    expect(customerModeEnabled({ CUSTOMER_MODE: 'true', TWILIO_WHATSAPP_NUMBER: SANDBOX })).toBe(false)
    expect(customerModeEnabled({ CUSTOMER_MODE: 'off', TWILIO_WHATSAPP_NUMBER: SANDBOX })).toBe(false)
  })

  it('is off on a real WhatsApp Business number, even with the variable left on', () => {
    expect(customerModeEnabled({ CUSTOMER_MODE: 'on', TWILIO_WHATSAPP_NUMBER: 'whatsapp:+16475550000' })).toBe(false)
    expect(customerModeEnabled({ CUSTOMER_MODE: 'on' })).toBe(false)
  })
})

describe('customerModeMessage', () => {
  const ON = { CUSTOMER_MODE: 'on', TWILIO_WHATSAPP_NUMBER: SANDBOX }

  it('strips the prefix, with or without a space, in any case', () => {
    expect(customerModeMessage('c: Hello I need a ride', false, ON)).toBe('Hello I need a ride')
    expect(customerModeMessage('C:yes', false, ON)).toBe('yes')
    expect(customerModeMessage('  c:   100 King St W ', false, ON)).toBe('100 King St W')
    expect(customerModeMessage('c:', false, ON)).toBe('')
  })

  it('ignores messages without the prefix', () => {
    expect(customerModeMessage('CONFIRM 1', false, ON)).toBeNull()
    expect(customerModeMessage('cash', false, ON)).toBeNull()
    expect(customerModeMessage('complete: done', false, ON)).toBeNull()
  })

  it('never applies to a location pin', () => {
    expect(customerModeMessage('c: here', true, ON)).toBeNull()
  })
})

// ─── Routing ──────────────────────────────────────────────────────────────────

describe('processWebhookPayload — customer mode', () => {
  it('"c: …" from the duty phone is handled as a customer message from that number', async () => {
    await processWebhookPayload(message(DUTY, 'c: Hello I need a ride to Terminal 1'))

    expect(handleCustomerMessage).toHaveBeenCalledWith(DUTY, 'Hello I need a ride to Terminal 1', undefined, undefined)
    expect(handleDispatcherMessage).not.toHaveBeenCalled()
    expect(sendWhatsApp).toHaveBeenCalledWith(DUTY, '🧪 *Customer view*\n\nGot it — a *ride* to *Terminal 1*.')
  })

  it('goes through rate limiting and dedup like any customer', async () => {
    await processWebhookPayload(message(DUTY, 'c: hi'))
    expect(checkRateLimit).toHaveBeenCalledWith(DUTY)
    expect(deduplicateMessage).toHaveBeenCalled()
  })

  it('a dispatcher command in the same chat still goes to the dispatcher', async () => {
    await processWebhookPayload(message(DUTY, 'CONFIRM 1'))

    expect(handleDispatcherMessage).toHaveBeenCalledWith('CONFIRM 1', undefined)
    expect(handleCustomerMessage).not.toHaveBeenCalled()
    expect(sendWhatsApp).toHaveBeenCalledWith(DUTY, '✅ Confirmed *#1*.')
  })

  it('a pin from the duty phone stays a dispatcher pin', async () => {
    await processWebhookPayload(message(DUTY, '', { Latitude: '43.65', Longitude: '-79.38' }))
    expect(handleDispatcherMessage).toHaveBeenCalledWith('', { lat: 43.65, lng: -79.38 })
    expect(handleCustomerMessage).not.toHaveBeenCalled()
  })

  it('with customer mode off, "c: …" is an ordinary dispatcher message', async () => {
    delete process.env.CUSTOMER_MODE
    await processWebhookPayload(message(DUTY, 'c: hi'))
    expect(handleDispatcherMessage).toHaveBeenCalledWith('c: hi', undefined)
    expect(handleCustomerMessage).not.toHaveBeenCalled()
  })

  it('off on a real WhatsApp Business number', async () => {
    process.env.TWILIO_WHATSAPP_NUMBER = 'whatsapp:+16475550000'
    await processWebhookPayload(message(DUTY, 'c: hi'))
    expect(handleDispatcherMessage).toHaveBeenCalled()
    expect(handleCustomerMessage).not.toHaveBeenCalled()
  })

  it('a real customer\'s "c: …" is passed on as typed, with no label', async () => {
    await processWebhookPayload(message(CUSTOMER, 'c: hi'))
    expect(handleCustomerMessage).toHaveBeenCalledWith(CUSTOMER, 'c: hi', undefined, undefined)
    expect(sendWhatsApp).toHaveBeenCalledWith(CUSTOMER, 'Got it — a *ride* to *Terminal 1*.')
  })
})
