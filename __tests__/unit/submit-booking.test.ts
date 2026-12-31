/**
 * submitBooking() calls the submit_booking SQL function (PRO-79).
 *
 * The Supabase client is stubbed, as in idempotency.test.ts; this checks the
 * parameters sent and how the result is read. The function's SQL behaviour
 * (version check, one transaction, permissions) was checked against a real
 * Postgres when it was written.
 */

import { describe, it, expect, vi, beforeEach } from 'vitest'

const rpc = vi.hoisted(() => vi.fn())
vi.mock('@/lib/supabase/client', () => ({ supabase: { rpc } }))

import { submitBooking } from '@/lib/supabase/bookings'
import { ConversationVersionError } from '@/lib/supabase/conversations'

const INPUT = {
  customerPhone: '+14165550100',
  serviceType: 'ride' as const,
  pickupAddress: 'Union Station',
  pickupLat: 43.645,
  pickupLng: -79.38,
  dropoffAddress: 'Terminal 1',
  fare: 25.09,
  fareBreakdown: { total: 25.09 } as never,
  paymentMethod: 'cash' as const,
  passengerCount: 1,
}

const ROW = {
  id: 'b1',
  queue_number: 4,
  customer_phone: '+14165550100',
  service_type: 'ride',
  pickup_address: 'Union Station',
  dropoff_address: 'Terminal 1',
  fare: 25.09,
  fare_breakdown: { total: 25.09 },
  status: 'pending',
  payment_method: 'cash',
  dispatcher_notified: false,
  created_at: '2026-12-31T00:00:00Z',
  updated_at: '2026-12-31T00:00:00Z',
}

beforeEach(() => rpc.mockReset())

describe('submitBooking', () => {
  it('sends the expected version, a new expiry and the booking fields', async () => {
    rpc.mockResolvedValue({ data: [ROW], error: null })

    await submitBooking(INPUT, 3)

    expect(rpc).toHaveBeenCalledWith('submit_booking', {
      p_customer_phone: '+14165550100',
      p_expected_version: 3,
      p_expires_at: expect.any(String),
      p_booking: expect.objectContaining({
        service_type: 'ride',
        pickup_address: 'Union Station',
        dropoff_lat: null,
        fare: 25.09,
        passenger_count: 1,
        package_size: null,
        fragile: false,
      }),
    })
    // The phone goes in its own parameter, not inside the booking.
    expect(rpc.mock.calls[0][1].p_booking).not.toHaveProperty('customer_phone')
  })

  it('returns the created booking', async () => {
    rpc.mockResolvedValue({ data: [ROW], error: null })

    const booking = await submitBooking(INPUT, 3)

    expect(booking.queueNumber).toBe(4)
    expect(booking.id).toBe('b1')
  })

  it('no row back means the version no longer matched: ConversationVersionError', async () => {
    rpc.mockResolvedValue({ data: [], error: null })

    await expect(submitBooking(INPUT, 3)).rejects.toBeInstanceOf(ConversationVersionError)
  })

  it('an RPC error is thrown with the Supabase error as its cause', async () => {
    const pgError = { code: '', message: 'TypeError: fetch failed' }
    rpc.mockResolvedValue({ data: null, error: pgError })

    const err = await submitBooking(INPUT, 3).catch((e: unknown) => e)

    expect(err).toBeInstanceOf(Error)
    expect(err).not.toBeInstanceOf(ConversationVersionError)
    expect((err as Error).cause).toBe(pgError)
  })
})
