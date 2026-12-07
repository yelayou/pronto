/**
 * Toronto wall-clock time (PRO-75). Vitest runs in UTC (see vitest.config.ts),
 * matching Vercel, so these instants are given as explicit UTC timestamps.
 */

import { describe, it, expect } from 'vitest'
import { torontoClock, fareTimeOfDay } from '@/lib/time/toronto'
import { calculateFare } from '@/lib/fare/calculator'

describe('torontoClock', () => {
  it('converts UTC to Toronto in winter (EST, UTC−5)', () => {
    const c = torontoClock(new Date('2026-12-07T22:30:00Z'))
    expect(c).toMatchObject({ year: 2026, month: 11, day: 7, hour: 17, weekday: 1, isoDate: '2026-12-07' })
  })

  it('converts UTC to Toronto in summer (EDT, UTC−4)', () => {
    const c = torontoClock(new Date('2026-07-15T21:30:00Z'))
    expect(c).toMatchObject({ month: 6, day: 15, hour: 17 })
  })

  it('stays on the previous Toronto day after UTC midnight', () => {
    const c = torontoClock(new Date('2026-01-01T03:00:00Z')) // 22:00 Dec 31 EST
    expect(c).toMatchObject({ year: 2025, month: 11, day: 31, hour: 22, weekday: 3, isoDate: '2025-12-31' })
  })

  it('reports hour 0 at Toronto midnight, not 24', () => {
    expect(torontoClock(new Date('2026-12-08T05:00:00Z')).hour).toBe(0)
  })
})

describe('fareTimeOfDay', () => {
  const cases: Array<[string, string, string]> = [
    // [UTC instant, Toronto wall clock, expected band]
    ['2026-12-07T11:59:00Z', '06:59 EST', 'normal'],
    ['2026-12-07T12:00:00Z', '07:00 EST', 'peak'],
    ['2026-12-07T13:59:00Z', '08:59 EST', 'peak'],
    ['2026-12-07T14:00:00Z', '09:00 EST', 'normal'],
    ['2026-12-07T21:00:00Z', '16:00 EST', 'peak'],
    ['2026-12-07T23:59:00Z', '18:59 EST', 'peak'],
    ['2026-12-08T00:00:00Z', '19:00 EST', 'normal'],
    ['2026-12-08T03:00:00Z', '22:00 EST', 'late'],
    ['2026-12-08T04:59:00Z', '23:59 EST', 'late'],
    ['2026-12-08T05:00:00Z', '00:00 EST', 'normal'],
    ['2026-07-15T11:00:00Z', '07:00 EDT', 'peak'],
    ['2026-07-15T20:00:00Z', '16:00 EDT', 'peak'],
    ['2026-07-16T02:00:00Z', '22:00 EDT', 'late'],
  ]

  it.each(cases)('%s (%s) → %s', (utc, _local, band) => {
    expect(fareTimeOfDay(new Date(utc))).toBe(band)
  })

  it('regression: 5 pm Toronto peak is not read as 10 pm late-night (UTC)', () => {
    expect(fareTimeOfDay(new Date('2026-12-07T22:00:00Z'))).toBe('peak')
  })

  it('fare benchmark still holds: 25 km / 30 min at normal hours → $25.09', () => {
    const timeOfDay = fareTimeOfDay(new Date('2026-12-07T16:00:00Z')) // 11:00 EST
    const fare = calculateFare({ distanceKm: 25, durationMin: 30, serviceType: 'ride', timeOfDay, heavyTraffic: false })
    expect(fare.total).toBeCloseTo(25.09, 1)
  })
})
