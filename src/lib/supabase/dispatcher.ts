import { supabase } from './client'
import type { DispatcherState } from '@/types'

const TABLE = 'dispatcher_state'
const ROW_ID = 1

const TTL_MS = (Number(process.env.DISPATCHER_CACHE_TTL_SECONDS) || 30) * 1000

// ─── In-memory cache ──────────────────────────────────────────────────────────

let cache: { value: DispatcherState; cachedAt: number } | null = null

// ─── Read ─────────────────────────────────────────────────────────────────────

/**
 * Fetch the current dispatcher state, served from an in-memory cache with a
 * 30-second TTL (configurable via DISPATCHER_CACHE_TTL_SECONDS).
 * Cache is invalidated immediately on setOnDuty / setOffDuty.
 */
export async function getDispatcherState(): Promise<DispatcherState | null> {
  if (cache && Date.now() - cache.cachedAt < TTL_MS) {
    return cache.value
  }

  const { data, error } = await supabase
    .from(TABLE)
    .select('*')
    .eq('id', ROW_ID)
    .single()

  if (error) {
    if (error.code === 'PGRST116') return null // row not found
    throw new Error(`Failed to fetch dispatcher state: ${error.message}`, { cause: error })
  }

  const value = rowToState(data)
  cache = { value, cachedAt: Date.now() }
  return value
}

// ─── Write ────────────────────────────────────────────────────────────────────

/**
 * Set dispatcher ON DUTY, with an optional zone (PRO-108). A location pin
 * shared before going on duty is kept.
 * Uses upsert so the row is created if the migration seed hasn't run yet.
 */
export async function setOnDuty(zone?: string): Promise<DispatcherState> {
  const { data, error } = await supabase
    .from(TABLE)
    .upsert({
      id: ROW_ID,
      duty_status: 'on',
      current_zone: zone ?? null,
      updated_at: new Date().toISOString(),
    })
    .select()
    .single()

  if (error) throw new Error(`Failed to set ON DUTY: ${error.message}`, { cause: error })
  const value = rowToState(data)
  cache = { value, cachedAt: Date.now() }
  return value
}

/**
 * Set dispatcher OFF DUTY — clears zone and location.
 * Uses upsert so the row is created if the migration seed hasn't run yet.
 */
export async function setOffDuty(): Promise<DispatcherState> {
  const { data, error } = await supabase
    .from(TABLE)
    .upsert({
      id: ROW_ID,
      duty_status: 'off',
      current_zone: null,
      current_lat: null,
      current_lng: null,
      location_updated_at: null,
      updated_at: new Date().toISOString(),
    })
    .select()
    .single()

  if (error) throw new Error(`Failed to set OFF DUTY: ${error.message}`, { cause: error })
  const value = rowToState(data)
  cache = { value, cachedAt: Date.now() }
  return value
}

/**
 * Store a location pin from the duty phone (PRO-108), on or off duty.
 * Duty status and zone are left as they are.
 */
export async function setLocation(lat: number, lng: number): Promise<DispatcherState> {
  const now = new Date().toISOString()
  const { data, error } = await supabase
    .from(TABLE)
    .upsert({
      id: ROW_ID,
      current_lat: lat,
      current_lng: lng,
      location_updated_at: now,
      updated_at: now,
    })
    .select()
    .single()

  if (error) throw new Error(`Failed to save dispatcher location: ${error.message}`, { cause: error })
  const value = rowToState(data)
  cache = { value, cachedAt: Date.now() }
  return value
}

// ─── Helpers ──────────────────────────────────────────────────────────────────

function rowToState(row: Record<string, unknown>): DispatcherState {
  return {
    dutyStatus: row.duty_status as 'on' | 'off',
    currentZone: (row.current_zone as string) ?? null,
    currentLat: (row.current_lat as number | null) ?? undefined,
    currentLng: (row.current_lng as number | null) ?? undefined,
    locationUpdatedAt: (row.location_updated_at as string | null) ?? undefined,
    updatedAt: row.updated_at as string,
  }
}
