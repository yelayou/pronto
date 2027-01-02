/**
 * "On duty" without a zone, and location pins from the duty phone (PRO-108).
 *
 * Our own modules are mocked (dispatcher state, bookings, the WhatsApp
 * sender); no Supabase or Twilio SDK is touched. The dispatcher-state mock
 * keeps one row in memory, the way the real single-row table behaves.
 */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import type { DispatcherState } from '@/types'

const row = vi.hoisted(() => ({ current: null as DispatcherState | null }))
const db = vi.hoisted(() => ({
  setOnDuty: vi.fn(),
  setOffDuty: vi.fn(),
  setLocation: vi.fn(),
}))

vi.mock('@/lib/supabase/dispatcher', () => db)
vi.mock('@/lib/supabase/bookings', () => ({
  getPendingBookings: vi.fn().mockResolvedValue([]),
  markAllUnnotifiedAsNotified: vi.fn().mockResolvedValue(undefined),
  getBookingByQueueNumber: vi.fn(),
  getActiveBooking: vi.fn(),
  updateBookingStatus: vi.fn(),
  logIncident: vi.fn(),
}))
vi.mock('@/lib/supabase/customers', () => ({ incrementIncidentCount: vi.fn() }))
vi.mock('@/lib/supabase/conversations', () => ({ resetConversation: vi.fn() }))
vi.mock('@/lib/twilio/client', () => ({ sendWhatsApp: vi.fn() }))
vi.mock('@/lib/config', () => ({ ETRANSFER_LINK: 'payments@pronto.ca' }))

import { parseDispatcherCommand } from '@/lib/dispatcher/commands'
import { handleDispatcherMessage } from '@/lib/dispatcher/handler'
import { distanceLine, hasFreshLocation, LOCATION_FRESH_MINUTES } from '@/lib/dispatcher/location'

const NOW = new Date('2027-01-02T15:00:00Z')
const minutesAgo = (m: number) => new Date(NOW.getTime() - m * 60_000).toISOString()

const HOME = { lat: 43.6532, lng: -79.3832 } // downtown Toronto
const PICKUP = { lat: 43.6452, lng: -79.3806 } // Union Station, ~0.9 km away

function state(over: Partial<DispatcherState> = {}): DispatcherState {
  return { dutyStatus: 'on', currentZone: null, updatedAt: NOW.toISOString(), ...over }
}

beforeEach(() => {
  vi.useFakeTimers()
  vi.setSystemTime(NOW)
  row.current = state({ dutyStatus: 'off' })
  db.setOnDuty.mockImplementation(async (zone?: string) => {
    row.current = { ...row.current!, dutyStatus: 'on', currentZone: zone ?? null }
    return row.current
  })
  db.setOffDuty.mockImplementation(async () => {
    row.current = state({ dutyStatus: 'off' })
    return row.current
  })
  db.setLocation.mockImplementation(async (lat: number, lng: number) => {
    row.current = { ...row.current!, currentLat: lat, currentLng: lng, locationUpdatedAt: NOW.toISOString() }
    return row.current
  })
})

afterEach(() => {
  vi.useRealTimers()
  vi.clearAllMocks()
})

// ─── Parser ───────────────────────────────────────────────────────────────────

describe('parseDispatcherCommand — ON DUTY', () => {
  it.each(['On duty', 'ON DUTY', '  on   duty  '])('"%s" needs no zone', (text) => {
    expect(parseDispatcherCommand(text)).toEqual({ type: 'ON_DUTY' })
  })

  it('keeps an optional zone', () => {
    expect(parseDispatcherCommand('ON DUTY Islington')).toEqual({ type: 'ON_DUTY', zone: 'Islington' })
    expect(parseDispatcherCommand('on duty  North York ')).toEqual({ type: 'ON_DUTY', zone: 'North York' })
  })

  it('stays fast on a long run of spaces (CodeQL ReDoS check)', () => {
    const start = performance.now()
    expect(parseDispatcherCommand(`on duty ${' '.repeat(50_000)}x`)).toEqual({ type: 'ON_DUTY', zone: 'x' })
    expect(performance.now() - start).toBeLessThan(100)
  })

  it('still rejects text that only starts like the command', () => {
    expect(parseDispatcherCommand('on dutyfree').type).toBe('UNKNOWN')
  })
})

// ─── Alert line ───────────────────────────────────────────────────────────────

describe('distanceLine', () => {
  it('shows the distance and the pin age while the pin is fresh', () => {
    const d = state({ currentLat: HOME.lat, currentLng: HOME.lng, locationUpdatedAt: minutesAgo(25) })
    expect(distanceLine(d, PICKUP, NOW)).toBe('📏 ~0.9 km from you (location 25 min ago)')
  })

  it('says "just now" for a pin under a minute old', () => {
    const d = state({ currentLat: HOME.lat, currentLng: HOME.lng, locationUpdatedAt: minutesAgo(0.5) })
    expect(distanceLine(d, PICKUP, NOW)).toContain('(location just now)')
  })

  it(`still trusts a pin at exactly ${LOCATION_FRESH_MINUTES} minutes`, () => {
    const d = state({ currentLat: HOME.lat, currentLng: HOME.lng, locationUpdatedAt: minutesAgo(LOCATION_FRESH_MINUTES) })
    expect(distanceLine(d, PICKUP, NOW)).toContain('km from you')
  })

  it('falls back to the zone once the pin is stale', () => {
    const d = state({ currentZone: 'Islington', currentLat: HOME.lat, currentLng: HOME.lng, locationUpdatedAt: minutesAgo(61) })
    expect(distanceLine(d, PICKUP, NOW)).toBe('🗺️ Zone: Islington')
  })

  it('shows nothing when the pin is stale and there is no zone', () => {
    const d = state({ currentLat: HOME.lat, currentLng: HOME.lng, locationUpdatedAt: minutesAgo(90) })
    expect(distanceLine(d, PICKUP, NOW)).toBe('')
  })

  it('shows nothing with no pin and no zone', () => {
    expect(distanceLine(state(), PICKUP, NOW)).toBe('')
    expect(distanceLine(null, PICKUP, NOW)).toBe('')
  })

  it('ignores a location with no timestamp (stored before PRO-108)', () => {
    const d = state({ currentZone: 'Islington', currentLat: HOME.lat, currentLng: HOME.lng })
    expect(distanceLine(d, PICKUP, NOW)).toBe('🗺️ Zone: Islington')
  })

  it('falls back to the zone when the pickup has no coordinates', () => {
    const d = state({ currentZone: 'Islington', currentLat: HOME.lat, currentLng: HOME.lng, locationUpdatedAt: minutesAgo(5) })
    expect(distanceLine(d, {}, NOW)).toBe('🗺️ Zone: Islington')
  })

  it('hasFreshLocation matches the same rule', () => {
    expect(hasFreshLocation(state({ currentLat: 1, currentLng: 1, locationUpdatedAt: minutesAgo(10) }), NOW)).toBe(true)
    expect(hasFreshLocation(state({ currentLat: 1, currentLng: 1, locationUpdatedAt: minutesAgo(61) }), NOW)).toBe(false)
    expect(hasFreshLocation(state(), NOW)).toBe(false)
  })
})

// ─── Handler ──────────────────────────────────────────────────────────────────

describe('handleDispatcherMessage — going on duty', () => {
  it('"On duty" alone goes on duty and invites a pin', async () => {
    const reply = await handleDispatcherMessage('On duty')
    expect(db.setOnDuty).toHaveBeenCalledWith(undefined)
    expect(row.current?.dutyStatus).toBe('on')
    expect(reply).toContain("✅ You're ON DUTY. Bot is active")
    expect(reply).toContain('📍 Share your location pin')
  })

  it('a zone is still accepted', async () => {
    const reply = await handleDispatcherMessage('ON DUTY Islington')
    expect(db.setOnDuty).toHaveBeenCalledWith('Islington')
    expect(reply).toContain("You're ON DUTY in *Islington*")
  })

  it('a pin shared before going on duty is used, not asked for again', async () => {
    await handleDispatcherMessage('', HOME)
    const reply = await handleDispatcherMessage('On duty')
    expect(reply).toContain('📍 Using the location pin you shared')
    expect(reply).not.toContain('Share your location pin')
  })
})

describe('handleDispatcherMessage — location pins', () => {
  it('a pin while on duty updates the location and confirms it', async () => {
    row.current = state({ dutyStatus: 'on' })
    const reply = await handleDispatcherMessage('', HOME)
    expect(db.setLocation).toHaveBeenCalledWith(HOME.lat, HOME.lng)
    expect(row.current).toMatchObject({ currentLat: HOME.lat, currentLng: HOME.lng, locationUpdatedAt: NOW.toISOString() })
    expect(reply).toContain('📍 Location updated')
    expect(reply).not.toContain('OFF DUTY')
  })

  it('a pin while off duty is stored, with a reminder to go on duty', async () => {
    const reply = await handleDispatcherMessage('', HOME)
    expect(db.setLocation).toHaveBeenCalled()
    expect(row.current?.dutyStatus).toBe('off')
    expect(reply).toContain('📍 Location updated')
    expect(reply).toContain("You're OFF DUTY — send *ON DUTY*")
  })

  it('a pin is never read as a command, even with a caption', async () => {
    await handleDispatcherMessage('OFF DUTY', HOME)
    expect(db.setOffDuty).not.toHaveBeenCalled()
    expect(db.setLocation).toHaveBeenCalled()
  })

  it('a newer pin replaces the old one', async () => {
    await handleDispatcherMessage('', HOME)
    await handleDispatcherMessage('', PICKUP)
    expect(row.current).toMatchObject({ currentLat: PICKUP.lat, currentLng: PICKUP.lng })
  })
})

describe('handleDispatcherMessage — going off duty', () => {
  it('clears the location', async () => {
    await handleDispatcherMessage('On duty')
    await handleDispatcherMessage('', HOME)
    const reply = await handleDispatcherMessage('OFF DUTY')
    expect(row.current?.currentLat).toBeUndefined()
    expect(row.current?.locationUpdatedAt).toBeUndefined()
    expect(reply).toContain('Your location pin has been cleared')
  })
})

describe('handleDispatcherMessage — unknown command', () => {
  it('lists the zone as optional and mentions pins', async () => {
    const reply = await handleDispatcherMessage('hello')
    expect(reply).toContain('ON DUTY (zone optional)')
    expect(reply).toContain('location pin')
  })
})
