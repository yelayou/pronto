/**
 * Dispatcher synonyms, "Did you mean…", and Confirm/Decline without a number
 * (PRO-109).
 *
 * Our own modules are mocked (bookings, dispatcher state, the WhatsApp
 * sender); no Supabase or Twilio SDK is touched.
 */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import type { BookingRecord } from '@/types'

const bookings = vi.hoisted(() => ({
  getPendingBookings: vi.fn(),
  markAllUnnotifiedAsNotified: vi.fn(),
  getBookingByQueueNumber: vi.fn(),
  getActiveBooking: vi.fn(),
  updateBookingStatus: vi.fn(),
  logIncident: vi.fn(),
  saveStripeSession: vi.fn(),
}))
const sendWhatsApp = vi.hoisted(() => vi.fn())

vi.mock('@/lib/supabase/bookings', () => bookings)
vi.mock('@/lib/supabase/dispatcher', () => ({ setOnDuty: vi.fn(), setOffDuty: vi.fn(), setLocation: vi.fn() }))
vi.mock('@/lib/supabase/customers', () => ({ incrementIncidentCount: vi.fn() }))
vi.mock('@/lib/supabase/conversations', () => ({ resetConversation: vi.fn() }))
vi.mock('@/lib/twilio/client', () => ({ sendWhatsApp }))
vi.mock('@/lib/config', () => ({ ETRANSFER_LINK: 'payments@pronto.ca' }))

import { parseDispatcherCommand, suggestCommand } from '@/lib/dispatcher/commands'
import { handleDispatcherMessage } from '@/lib/dispatcher/handler'

function booking(queueNumber: number, over: Partial<BookingRecord> = {}): BookingRecord {
  return {
    id: `booking-${queueNumber}`,
    queueNumber,
    customerPhone: `+1416555000${queueNumber}`,
    serviceType: 'ride',
    pickupAddress: 'Union Station',
    dropoffAddress: 'Terminal 1',
    passengerCount: 1,
    fare: 25.09,
    paymentMethod: 'cash',
    status: 'pending',
    ...over,
  } as BookingRecord
}

beforeEach(() => {
  bookings.getPendingBookings.mockResolvedValue([])
  bookings.markAllUnnotifiedAsNotified.mockResolvedValue(undefined)
})

afterEach(() => {
  vi.clearAllMocks()
})

// ─── Synonyms ─────────────────────────────────────────────────────────────────

describe('parseDispatcherCommand — synonyms', () => {
  const cases: Record<string, string[]> = {
    ARRIVED: ['arrived', 'reached', 'here', 'at pickup', "i'm here", 'outside'],
    COMPLETE: ['complete', 'done', 'finished', 'dropped off', 'completed', 'delivered'],
    NOSHOW: ['noshow', 'no show', 'no-show', 'not here', "didn't show"],
    ON_DUTY: ['on duty', 'onduty', 'on-duty', 'online', 'start'],
    OFF_DUTY: ['off duty', 'offduty', 'off-duty', 'offline'],
    QUEUE: ['queue', 'list', 'pending', 'bookings'],
  }

  for (const [type, phrases] of Object.entries(cases)) {
    for (const phrase of phrases) {
      it(`"${phrase}" is ${type}`, () => {
        expect(parseDispatcherCommand(phrase)).toEqual({ type })
      })
    }
  }

  it.each(['confirm 3', 'CONFIRM #3', 'accept 3', 'ok 3', 'okay 3', 'yes 3', 'Yes #3'])('"%s" confirms #3', (text) => {
    expect(parseDispatcherCommand(text)).toEqual({ type: 'CONFIRM', queueNumber: 3 })
  })

  it.each(['decline 3', 'DECLINE #3', 'reject 3', 'no 3', 'No #3'])('"%s" declines #3', (text) => {
    expect(parseDispatcherCommand(text)).toEqual({ type: 'DECLINE', queueNumber: 3 })
  })

  it.each(['confirm', 'accept', 'Confirm.'])('"%s" confirms without a number', (text) => {
    expect(parseDispatcherCommand(text)).toEqual({ type: 'CONFIRM' })
  })

  it.each(['decline', 'reject', 'REJECT!'])('"%s" declines without a number', (text) => {
    expect(parseDispatcherCommand(text)).toEqual({ type: 'DECLINE' })
  })
})

describe('parseDispatcherCommand — capitals, spaces and punctuation', () => {
  it.each(['Reached!', 'REACHED', '  reached  ', 'reached.', 'Reached?!', 'I’m here', "I'm  HERE!"])(
    '"%s" is ARRIVED',
    (text) => {
      expect(parseDispatcherCommand(text)).toEqual({ type: 'ARRIVED' })
    }
  )

  it('keeps the zone after ON DUTY, with its capitals and without trailing punctuation', () => {
    expect(parseDispatcherCommand('On duty North York.')).toEqual({ type: 'ON_DUTY', zone: 'North York' })
    expect(parseDispatcherCommand('on-duty Islington')).toEqual({ type: 'ON_DUTY', zone: 'Islington' })
    expect(parseDispatcherCommand('On duty!')).toEqual({ type: 'ON_DUTY' })
  })

  it('stays fast on a long run of punctuation (no ReDoS)', () => {
    const start = Date.now()
    expect(parseDispatcherCommand(`${'!'.repeat(50_000)}x`).type).toBe('UNKNOWN')
    expect(parseDispatcherCommand(`on duty ${'!'.repeat(50_000)}x`).type).toBe('ON_DUTY')
    expect(Date.now() - start).toBeLessThan(500)
  })

  it('"Off duty." is OFF_DUTY', () => {
    expect(parseDispatcherCommand('Off duty.')).toEqual({ type: 'OFF_DUTY' })
  })
})

describe('parseDispatcherCommand — yes, ok and no alone are not commands', () => {
  it('"stop" is not OFF DUTY: Twilio treats it as an opt-out', () => {
    expect(parseDispatcherCommand('stop').type).toBe('UNKNOWN')
  })

  it.each(['yes', 'ok', 'no', 'Yes!', 'OK', 'okay'])('"%s" is UNKNOWN with no suggestion', (text) => {
    expect(parseDispatcherCommand(text)).toEqual({ type: 'UNKNOWN', raw: text })
  })
})

// ─── "Did you mean…" ─────────────────────────────────────────────────────────

describe('suggestCommand', () => {
  it.each([
    ['arived', 'ARRIVED'],
    ['reachd', 'ARRIVED'],
    ['complet', 'COMPLETE'],
    ['no shw', 'NOSHOW'],
    ['off dutty', 'OFF DUTY'],
    ['qeue', 'QUEUE'],
    ['confrim', 'CONFIRM'],
    ['declin', 'DECLINE'],
    ['confrim 3', 'CONFIRM 3'],
    ['confirm3', 'CONFIRM 3'],
    ['rejct #12', 'DECLINE 12'],
  ])('"%s" → %s', (text, expected) => {
    expect(suggestCommand(text)).toBe(expected)
  })

  it.each(['hello', 'what is going on', 'of duty', 'yes', 'ok', 'no', 'xyz 3', 'a'.repeat(100)])(
    'nothing is close (or it is a tie) for "%s"',
    (text) => {
      expect(suggestCommand(text)).toBeUndefined()
    }
  )

  it('is carried on the UNKNOWN command', () => {
    expect(parseDispatcherCommand('Arived!')).toEqual({ type: 'UNKNOWN', raw: 'Arived!', suggestion: 'ARRIVED' })
  })
})

describe('handleDispatcherMessage — unknown messages', () => {
  it('suggests the closest command instead of listing them all', async () => {
    const reply = await handleDispatcherMessage('Arived')
    expect(reply).toContain('Did you mean *ARRIVED*?')
    expect(reply).not.toContain('Valid commands')
  })

  it('suggests the numbered command to send', async () => {
    expect(await handleDispatcherMessage('confrim 4')).toContain('Did you mean *CONFIRM 4*?')
  })

  it('lists every command when nothing is close', async () => {
    const reply = await handleDispatcherMessage('hello there')
    expect(reply).toContain('Unrecognised command: "hello there"')
    expect(reply).toContain('Valid commands')
  })

  it('treats a bare "yes" as unknown and changes nothing', async () => {
    bookings.getPendingBookings.mockResolvedValue([booking(7)])
    const reply = await handleDispatcherMessage('yes')
    expect(reply).toContain('Unrecognised command')
    expect(bookings.updateBookingStatus).not.toHaveBeenCalled()
  })
})

// ─── Confirm / Decline without a number ──────────────────────────────────────

describe('handleDispatcherMessage — Confirm / Decline without a number', () => {
  it('confirms the only pending booking and names it', async () => {
    bookings.getPendingBookings.mockResolvedValueOnce([booking(7)]).mockResolvedValueOnce([])
    const reply = await handleDispatcherMessage('Accept')
    expect(bookings.updateBookingStatus).toHaveBeenCalledWith('booking-7', 'confirmed')
    expect(sendWhatsApp).toHaveBeenCalledWith('+14165550007', expect.stringContaining('confirmed'))
    expect(reply).toContain('✅ Confirmed *#7* (Union Station → Terminal 1)')
    expect(reply).toContain('No more pending bookings')
  })

  it('declines the only pending booking and names it', async () => {
    bookings.getPendingBookings.mockResolvedValueOnce([booking(7)]).mockResolvedValueOnce([])
    const reply = await handleDispatcherMessage('decline')
    expect(bookings.updateBookingStatus).toHaveBeenCalledWith('booking-7', 'declined')
    expect(reply).toContain('🚫 Declined *#7* (Union Station → Terminal 1)')
  })

  it('asks which one when several are pending, and changes nothing', async () => {
    bookings.getPendingBookings.mockResolvedValue([booking(7), booking(8, { pickupAddress: 'CN Tower' })])
    const reply = await handleDispatcherMessage('confirm')
    expect(bookings.updateBookingStatus).not.toHaveBeenCalled()
    expect(sendWhatsApp).not.toHaveBeenCalled()
    expect(reply).toContain('2 bookings are pending')
    expect(reply).toContain('*#7*')
    expect(reply).toContain('*#8* — 🚗 CN Tower → Terminal 1')
    expect(reply).toContain('Reply *CONFIRM [#]*, e.g. *CONFIRM 7*')
  })

  it('asks for DECLINE [#] when several are pending', async () => {
    bookings.getPendingBookings.mockResolvedValue([booking(7), booking(8)])
    expect(await handleDispatcherMessage('reject')).toContain('Reply *DECLINE [#]*')
  })

  it('says so when nothing is pending', async () => {
    expect(await handleDispatcherMessage('confirm')).toBe('📋 No pending bookings to confirm.')
    expect(await handleDispatcherMessage('reject')).toBe('📋 No pending bookings to decline.')
    expect(bookings.updateBookingStatus).not.toHaveBeenCalled()
  })
})

describe('handleDispatcherMessage — Confirm / Decline with a number', () => {
  it('confirms via a synonym and names the booking', async () => {
    bookings.getBookingByQueueNumber.mockResolvedValue(booking(3))
    bookings.getPendingBookings.mockResolvedValue([booking(4, { pickupAddress: 'CN Tower' })])
    const reply = await handleDispatcherMessage('ok 3')
    expect(bookings.getBookingByQueueNumber).toHaveBeenCalledWith(3)
    expect(bookings.updateBookingStatus).toHaveBeenCalledWith('booking-3', 'confirmed')
    expect(reply).toContain('✅ Confirmed *#3* (Union Station → Terminal 1)')
    expect(reply).toContain('1 booking(s) still pending')
    expect(reply).toContain('*#4* — 🚗 CN Tower → Terminal 1')
  })

  it('still refuses a booking that is not pending', async () => {
    bookings.getBookingByQueueNumber.mockResolvedValue(booking(3, { status: 'confirmed' }))
    expect(await handleDispatcherMessage('no 3')).toBe('⚠️ Booking *#3* is already *confirmed*.')
    expect(bookings.updateBookingStatus).not.toHaveBeenCalled()
  })

  it('still reports an unknown number', async () => {
    bookings.getBookingByQueueNumber.mockResolvedValue(null)
    expect(await handleDispatcherMessage('yes 99')).toBe('❌ Booking *#99* not found.')
  })
})

describe('handleDispatcherMessage — synonyms act directly', () => {
  it('"Reached!" marks the active booking arrived', async () => {
    bookings.getActiveBooking.mockResolvedValue(booking(5, { status: 'confirmed' }))
    const reply = await handleDispatcherMessage('Reached!')
    expect(bookings.updateBookingStatus).toHaveBeenCalledWith('booking-5', 'arrived')
    expect(reply).toContain('Marked as ARRIVED')
  })

  it('"done" completes an arrived booking', async () => {
    bookings.getActiveBooking.mockResolvedValue(booking(5, { status: 'arrived' }))
    const reply = await handleDispatcherMessage('done')
    expect(bookings.updateBookingStatus).toHaveBeenCalledWith('booking-5', 'complete')
    expect(reply).toContain('marked COMPLETE')
  })
})
