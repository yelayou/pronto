/**
 * How the customer handler submits a booking and what it does when a write
 * fails (PRO-79, PRO-82).
 *
 * - The booking and the confirmed conversation are written together by
 *   submitBooking (one SQL transaction); a version conflict writes nothing.
 * - Failures a retry would make worse are marked CommittedWriteError.
 *
 * Our own data-access modules are mocked; decideTurn is stubbed so the test
 * controls exactly which write happens and which fails. The SQL function was
 * checked against a real Postgres when it was written (see the PR).
 */

import { describe, it, expect, vi, beforeEach } from 'vitest'

const submitBooking = vi.hoisted(() => vi.fn())
const notifySend = vi.hoisted(() => vi.fn())
const upsertConversationState = vi.hoisted(() => vi.fn())
const decideTurn = vi.hoisted(() => vi.fn())

vi.mock('@/lib/supabase/client', () => ({ supabase: {} }))
vi.mock('@/lib/supabase/dispatcher', () => ({ getDispatcherState: vi.fn().mockResolvedValue({ dutyStatus: 'on' }) }))
vi.mock('@/lib/supabase/customers', () => ({
  getCustomer: vi.fn(),
  upsertCustomer: vi.fn().mockResolvedValue({ name: 'Ana' }),
  updateCustomerName: vi.fn(),
  isRepeatOffender: vi.fn(),
}))
vi.mock('@/lib/supabase/conversations', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/supabase/conversations')>()),
  getConversationState: vi.fn().mockResolvedValue(null),
  upsertConversationState,
  resetConversation: vi.fn(),
}))
vi.mock('@/lib/supabase/bookings', () => ({
  submitBooking,
  getPendingBookings: vi.fn().mockResolvedValue([]),
  markDispatcherNotified: vi.fn(),
}))
vi.mock('@/lib/maps/client', () => ({ geocodeAddress: vi.fn(), reverseGeocode: vi.fn(), getRoute: vi.fn() }))
vi.mock('@/lib/twilio/client', () => ({ sendWhatsApp: notifySend }))
vi.mock('@/lib/customer/intent', () => ({ extractIntent: vi.fn() }))
vi.mock('@/lib/customer/turn', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/customer/turn')>()),
  decideTurn,
}))

import { handleCustomerMessage } from '@/lib/customer/handler'
import { CommittedWriteError } from '@/lib/webhook/failures'
import { ConversationVersionError } from '@/lib/supabase/conversations'
import { calculateFare } from '@/lib/fare/calculator'

const FARE = calculateFare({ distanceKm: 25, durationMin: 30, serviceType: 'ride', timeOfDay: 'normal', heavyTraffic: false })
const STATE = { customerPhone: '+14165550100', stage: 'confirmed' as const, version: 3 }

function turn(withBooking: boolean) {
  return {
    conversation: { kind: 'save', state: STATE },
    replies: [],
    effects: withBooking
      ? [{ kind: 'submitBooking', booking: { ...STATE, stage: 'awaiting_confirm', serviceType: 'ride', pickupAddress: 'A', dropoffAddress: 'B', paymentMethod: 'cash', fareResult: FARE } }]
      : [],
  }
}

beforeEach(() => {
  vi.clearAllMocks()
  submitBooking.mockResolvedValue({ id: 'b1', queueNumber: 4 })
})

describe('handleCustomerMessage — booking submission (PRO-79)', () => {
  it('submits against the version the turn loaded, and does not save the conversation separately', async () => {
    decideTurn.mockResolvedValue(turn(true))

    const reply = await handleCustomerMessage('whatsapp:+14165550100', 'yes')

    expect(submitBooking).toHaveBeenCalledTimes(1)
    expect(submitBooking).toHaveBeenCalledWith(expect.objectContaining({ customerPhone: '+14165550100', pickupAddress: 'A' }), 3)
    expect(upsertConversationState).not.toHaveBeenCalled() // submit_booking confirmed it
    expect(reply).toContain('#4')
  })

  it('a concurrent message won: ConversationVersionError, no booking, dispatcher not told', async () => {
    decideTurn.mockResolvedValue(turn(true))
    submitBooking.mockRejectedValue(new ConversationVersionError('+14165550100'))

    await expect(handleCustomerMessage('whatsapp:+14165550100', 'yes')).rejects.toBeInstanceOf(ConversationVersionError)
    expect(notifySend).not.toHaveBeenCalled()
  })

  it('without a booking, the conversation is saved as usual', async () => {
    decideTurn.mockResolvedValue(turn(false))
    upsertConversationState.mockResolvedValue(undefined)

    await handleCustomerMessage('whatsapp:+14165550100', 'hi')

    expect(submitBooking).not.toHaveBeenCalled()
    expect(upsertConversationState).toHaveBeenCalledWith(STATE)
  })
})

describe('handleCustomerMessage — failures a retry would make worse (PRO-82)', () => {
  it('submission fails, even with a network error → CommittedWriteError (it may have been saved)', async () => {
    decideTurn.mockResolvedValue(turn(true))
    submitBooking.mockRejectedValue(new Error('Failed to submit booking', { cause: { code: '', message: 'fetch failed' } }))

    await expect(handleCustomerMessage('whatsapp:+14165550100', 'yes')).rejects.toBeInstanceOf(CommittedWriteError)
  })

  it('no booking, conversation save fails → the original error (safe to retry)', async () => {
    decideTurn.mockResolvedValue(turn(false))
    const original = new Error('Failed to upsert', { cause: { code: '', message: 'fetch failed' } })
    upsertConversationState.mockRejectedValue(original)

    await expect(handleCustomerMessage('whatsapp:+14165550100', 'hi')).rejects.toBe(original)
  })
})
