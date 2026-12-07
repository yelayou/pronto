/**
 * Toronto wall-clock time (PRO-75).
 *
 * Servers run in UTC (Vercel), but fares and greetings depend on the local
 * time in the GTA. Never call Date#getHours()/getDay()/getMonth() for
 * business rules — read the wall clock through this module instead.
 */

import type { TimeOfDay } from '@/types'

export const TORONTO_TZ = 'America/Toronto'

export interface TorontoClock {
  year: number
  /** 0–11, like Date#getMonth() */
  month: number
  /** 1–31 */
  day: number
  /** 0–23 */
  hour: number
  /** 0 = Sunday … 6 = Saturday, like Date#getDay() */
  weekday: number
  /** YYYY-MM-DD, the Toronto calendar date */
  isoDate: string
}

const formatter = new Intl.DateTimeFormat('en-CA', {
  timeZone: TORONTO_TZ,
  year: 'numeric',
  month: '2-digit',
  day: '2-digit',
  hour: '2-digit',
  hourCycle: 'h23',
  weekday: 'short',
})

const WEEKDAYS = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat']

/** The Toronto wall clock at the given instant (DST-aware). */
export function torontoClock(now: Date): TorontoClock {
  const parts: Record<string, string> = {}
  for (const p of formatter.formatToParts(now)) parts[p.type] = p.value

  const year = Number(parts.year)
  const month = Number(parts.month) - 1
  const day = Number(parts.day)
  return {
    year,
    month,
    day,
    hour: Number(parts.hour),
    weekday: WEEKDAYS.indexOf(parts.weekday),
    isoDate: `${parts.year}-${parts.month}-${parts.day}`,
  }
}

/**
 * Fare time-of-day band at the given instant, in Toronto time.
 * Peak: 07:00–09:00 and 16:00–19:00. Late: 22:00–24:00. Otherwise normal.
 */
export function fareTimeOfDay(now: Date): TimeOfDay {
  const { hour } = torontoClock(now)
  if ((hour >= 7 && hour < 9) || (hour >= 16 && hour < 19)) return 'peak'
  if (hour >= 22) return 'late'
  return 'normal'
}
