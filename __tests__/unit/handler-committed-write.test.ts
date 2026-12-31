/**
 * The customer handler marks failures that a retry would make worse (PRO-82).
 *
 * Our own data-access modules are mocked; decideTurn is stubbed to submit a
 * booking so the test controls exactly which write fails.
 */

import { describe, it, expect, vi, beforeEach } from 'vitest'

const createBooking = vi.hoisted(() => vi.fn())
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
  createBooking,
  getPendingBookings: vi.fn().mockResolvedValue([]),
  markDispatcherNotified: vi.fn(),
}))
vi.mock('@/lib/maps/client', () => ({ geocodeAddress: vi.fn(), reverseGeocode: vi.fn(), getRoute: vi.fn() }))
vi.mock('@/lib/twilio/client', () => ({ sendWhatsApp: vi.fn() }))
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
const STATE = { customerPhone: '+14165550100', stage: 'confirmed' as const }

function turn(withBooking: boolean) {
  return {
    conversation: { kind: 'save', state: STATE },
    replies: [],
    effects: withBooking
      ? [{ kind: 'submitBooking', booking: { serviceType: 'ride', pickupAddress: 'A', dropoffAddress: 'B', paymentMethod: 'cash', fareResult: FARE } }]
      : [],
  }
}

beforeEach(() => {
  vi.clearAllMocks()
  createBooking.mockResolvedValue({ id: 'b1', queueNumber: 4 })
})

describe('handleCustomerMessage — failures after a write', () => {
  it('booking created, conversation save fails → CommittedWriteError (never retried)', async () => {
    decideTurn.mockResolvedValue(turn(true))
    upsertConversationState.mockRejectedValue(new Error('Failed to upsert', { cause: { code: '', message: 'fetch failed' } }))

    const err = await handleCustomerMessage('whatsapp:+14165550100', 'yes').catch((e: unknown) => e)

    expect(err).toBeInstanceOf(CommittedWriteError)
    expect((err as Error).message).toContain('#4')
  })

  it('booking insert fails, even with a network error → CommittedWriteError (it may have been saved)', async () => {
    decideTurn.mockResolvedValue(turn(true))
    createBooking.mockRejectedValue(new Error('Failed to create booking', { cause: { code: '', message: 'fetch failed' } }))

    await expect(handleCustomerMessage('whatsapp:+14165550100', 'yes')).rejects.toBeInstanceOf(CommittedWriteError)
    expect(upsertConversationState).not.toHaveBeenCalled()
  })

  it('no booking, conversation save fails → the original error (safe to retry)', async () => {
    decideTurn.mockResolvedValue(turn(false))
    const original = new Error('Failed to upsert', { cause: { code: '', message: 'fetch failed' } })
    upsertConversationState.mockRejectedValue(original)

    await expect(handleCustomerMessage('whatsapp:+14165550100', 'hi')).rejects.toBe(original)
  })

  it('a concurrent write is left as ConversationVersionError, so the processor still drops it', async () => {
    decideTurn.mockResolvedValue(turn(true))
    upsertConversationState.mockRejectedValue(new ConversationVersionError('+14165550100'))

    await expect(handleCustomerMessage('whatsapp:+14165550100', 'yes')).rejects.toBeInstanceOf(ConversationVersionError)
  })
})
