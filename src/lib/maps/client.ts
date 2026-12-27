/**
 * Pronto — Google Maps client used by the app.
 *
 *   geocodeAddress() — text address → LatLng + canonical formatted address,
 *                      cached in Supabase for 7 days
 *   reverseGeocode() — LatLng → formatted address string
 *   getRoute()       — origin + destination → distance, duration, traffic flag
 *
 * The Google calls themselves live in google.ts (no database), so tools that
 * run without Supabase can use them directly.
 */

import { geocodeUncached, type GeocodeResult } from '@/lib/maps/google'
import { getCachedGeocode, setCachedGeocode } from '@/lib/supabase/geocodeCache'

export { reverseGeocode, getRoute, type GeocodeResult } from '@/lib/maps/google'

/**
 * Convert a free-text address to coordinates + canonical formatted address.
 * Returns null if Google can't find a match.
 */
export async function geocodeAddress(address: string): Promise<GeocodeResult | null> {
  const cached = await getCachedGeocode(address)
  if (cached) return cached

  const geocoded = await geocodeUncached(address)
  if (geocoded) await setCachedGeocode(address, geocoded)
  return geocoded
}
