/**
 * Pronto — dispatcher location (PRO-108)
 *
 * The dispatcher shares a 📍 pin from the duty phone; new booking alerts then
 * show how far each pickup is from there. WhatsApp pins are one-off (no live
 * location), so a pin is only trusted for LOCATION_FRESH_MINUTES: after that
 * the alert falls back to the zone, or shows nothing.
 *
 * Pure functions: no Supabase, no Twilio.
 */

import type { DispatcherState } from '@/types'

export const LOCATION_FRESH_MINUTES = 60

/** Minutes since the pin, or null when there's no usable pin. */
export function locationAgeMinutes(dispatcher: DispatcherState | null, now: Date): number | null {
  if (!dispatcher || dispatcher.currentLat == null || dispatcher.currentLng == null) return null
  if (!dispatcher.locationUpdatedAt) return null // set before PRO-108: age unknown
  const age = (now.getTime() - new Date(dispatcher.locationUpdatedAt).getTime()) / 60_000
  return Number.isFinite(age) ? Math.max(0, age) : null
}

export function hasFreshLocation(dispatcher: DispatcherState | null, now: Date): boolean {
  const age = locationAgeMinutes(dispatcher, now)
  return age !== null && age <= LOCATION_FRESH_MINUTES
}

/**
 * The alert line for a new booking: distance from a recent pin, else the zone,
 * else nothing ('').
 */
export function distanceLine(
  dispatcher: DispatcherState | null,
  pickup: { lat?: number; lng?: number },
  now: Date
): string {
  const age = locationAgeMinutes(dispatcher, now)
  if (dispatcher && age !== null && age <= LOCATION_FRESH_MINUTES && pickup.lat != null && pickup.lng != null) {
    const km = haversineKm(dispatcher.currentLat!, dispatcher.currentLng!, pickup.lat, pickup.lng)
    return `📏 ~${km.toFixed(1)} km from you (location ${formatAge(age)})`
  }
  if (dispatcher?.currentZone) return `🗺️ Zone: ${dispatcher.currentZone}`
  return ''
}

function formatAge(minutes: number): string {
  const whole = Math.floor(minutes)
  return whole < 1 ? 'just now' : `${whole} min ago`
}

export function haversineKm(lat1: number, lng1: number, lat2: number, lng2: number): number {
  const R = 6371
  const toRad = (deg: number) => (deg * Math.PI) / 180
  const dLat = toRad(lat2 - lat1)
  const dLng = toRad(lng2 - lng1)
  const a = Math.sin(dLat / 2) ** 2 + Math.cos(toRad(lat1)) * Math.cos(toRad(lat2)) * Math.sin(dLng / 2) ** 2
  return R * 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a))
}
