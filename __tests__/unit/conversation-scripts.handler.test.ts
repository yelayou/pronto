/**
 * Runs the scripted conversations against handleCustomerMessage (PRO-76).
 *
 * TEMPORARY EXCEPTION to the CLAUDE.md rule against mocking Supabase and
 * Twilio in unit tests: the handler calls them directly, so this is the only
 * way to pin its behaviour before the conversation turn extraction. This file
 * is deleted in PRO-77, once the same scripts run against decideTurn with no
 * Supabase or Twilio mocks.
 *
 * The repo modules are replaced by small in-memory fakes that keep state
 * between messages (not call-by-call stubs). Claude is faked at the SDK level,
 * so the real keyword shortcut and merge logic in intent.ts still run.
 */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import type { BookingRecord, ConversationState, CustomerRecord } from '@/types'
import {
  CONVERSATION_SCRIPTS,
  CUSTOMER_FROM,
  CUSTOMER_PHONE,
  SCRIPT_NOW,
  type ConversationScript,
} from '../fixtures/conversation-scripts'

// ─── In-memory world ──────────────────────────────────────────────────────────

const world = vi.hoisted(() => ({
  conversations: new Map<string, ConversationState>(),
  customers: new Map<string, CustomerRecord>(),
  bookings: [] as BookingRecord[],
  outbound: [] as Array<{ to: string; body: string }>,
  dispatcherOnDuty: true,
  unresolvable: new Set<string>(),
  /** Claude's tool output for the current step (undefined = must not be called). */
  claude: undefined as Record<string, unknown> | 'error' | undefined,
  claudeCalls: 0,
}))

const clone = <T>(v: T): T => (v == null ? v : JSON.parse(JSON.stringify(v)))
const isoNow = () => new Date().toISOString()
const inTwoHours = () => new Date(Date.now() + 2 * 60 * 60 * 1000).toISOString()

vi.mock('@anthropic-ai/sdk', () => ({
  default: vi.fn(function () {
    return {
      messages: {
        create: vi.fn(async () => {
          world.claudeCalls++
          if (world.claude === undefined || world.claude === 'error') {
            throw new Error('Claude unavailable')
          }
          return {
            content: [{ type: 'tool_use', name: 'extract_booking_fields', input: world.claude }],
          }
        }),
      },
    }
  }),
}))

vi.mock('@/lib/supabase/conversations', () => {
  class ConversationVersionError extends Error {}
  return {
    ConversationVersionError,
    isConversationExpired: (s: ConversationState) => !!s.expiresAt && new Date(s.expiresAt) < new Date(),
    getConversationState: async (phone: string) => clone(world.conversations.get(phone) ?? null),
    upsertConversationState: async (state: Omit<ConversationState, 'updatedAt'>) => {
      const current = world.conversations.get(state.customerPhone)
      if (state.version !== undefined && current?.version !== state.version) {
        throw new ConversationVersionError(state.customerPhone)
      }
      const next = clone({
        ...state,
        version: state.version !== undefined ? state.version + 1 : 1,
        expiresAt: inTwoHours(),
        updatedAt: isoNow(),
      }) as ConversationState
      world.conversations.set(state.customerPhone, next)
      return clone(next)
    },
    resetConversation: async (phone: string) => {
      world.conversations.set(phone, {
        customerPhone: phone,
        stage: 'idle',
        version: 1,
        expiresAt: inTwoHours(),
        updatedAt: isoNow(),
      })
    },
  }
})

vi.mock('@/lib/supabase/customers', () => ({
  upsertCustomer: async (phone: string) => {
    const existing = world.customers.get(phone)
    const record: CustomerRecord = existing
      ? { ...existing, lastSeen: isoNow() }
      : { phone, bookingCount: 0, incidentCount: 0, lastSeen: isoNow() }
    world.customers.set(phone, record)
    return clone(record)
  },
  getCustomer: async (phone: string) => clone(world.customers.get(phone) ?? null),
  updateCustomerName: async (phone: string, name: string) => {
    const existing = world.customers.get(phone)!
    world.customers.set(phone, { ...existing, name })
  },
  isRepeatOffender: async () => false,
}))

vi.mock('@/lib/supabase/bookings', () => ({
  createBooking: async (input: Omit<BookingRecord, 'id' | 'queueNumber' | 'status' | 'dispatcherNotified' | 'createdAt' | 'updatedAt'>) => {
    const n = world.bookings.length + 1
    const record = clone({
      ...input,
      id: `booking-${n}`,
      queueNumber: n,
      status: 'pending',
      dispatcherNotified: false,
      createdAt: isoNow(),
      updatedAt: isoNow(),
    }) as BookingRecord
    world.bookings.push(record)
    return clone(record)
  },
  getPendingBookings: async () => clone(world.bookings.filter((b) => b.status === 'pending')),
  markDispatcherNotified: async (id: string) => {
    const b = world.bookings.find((x) => x.id === id)!
    b.dispatcherNotified = true
  },
}))

vi.mock('@/lib/supabase/dispatcher', () => ({
  getDispatcherState: async () => ({
    dutyStatus: world.dispatcherOnDuty ? 'on' : 'off',
    currentZone: 'Downtown',
    updatedAt: isoNow(),
  }),
}))

vi.mock('@/lib/twilio/client', () => ({
  sendWhatsApp: async (to: string, body: string) => {
    world.outbound.push({ to, body })
  },
}))

vi.mock('@/lib/maps/client', () => ({
  geocodeAddress: async (address: string) =>
    world.unresolvable.has(address) ? null : { lat: 43.6629, lng: -79.3957, formattedAddress: address },
  reverseGeocode: async (lat: number, lng: number) => `Pinned ${lat}, ${lng}`,
  getRoute: async () => ({ distanceKm: 25, durationMin: 30, durationMinNoTraffic: 30, heavyTraffic: false }),
}))

import { handleCustomerMessage } from '@/lib/customer/handler'

// ─── Runner ───────────────────────────────────────────────────────────────────

function seed(script: ConversationScript) {
  world.conversations.clear()
  world.customers.clear()
  world.bookings.length = 0
  world.outbound.length = 0
  world.dispatcherOnDuty = script.world.dispatcherOnDuty ?? true
  world.unresolvable = new Set(script.world.unresolvable ?? [])

  if (script.world.customerName) {
    world.customers.set(CUSTOMER_PHONE, {
      phone: CUSTOMER_PHONE,
      name: script.world.customerName,
      bookingCount: 1,
      incidentCount: 0,
      lastSeen: SCRIPT_NOW.toISOString(),
    })
  }
  if (script.world.conversation) {
    world.conversations.set(CUSTOMER_PHONE, {
      expiresAt: inTwoHours(),
      version: 1,
      ...clone(script.world.conversation),
      customerPhone: CUSTOMER_PHONE,
      updatedAt: SCRIPT_NOW.toISOString(),
    })
  }
}

/** Like toMatchObject, but an expected `undefined` means "absent or undefined". */
function expectSaved(stored: ConversationState | null, saved: Partial<ConversationState>, label: string) {
  const present: Record<string, unknown> = {}
  for (const [key, value] of Object.entries(saved)) {
    if (value === undefined) {
      expect((stored as Record<string, unknown> | null)?.[key], `${label}: saved.${key}`).toBeUndefined()
    } else {
      present[key] = value
    }
  }
  expect(stored, `${label}: saved`).toMatchObject(present)
}

describe('scripted conversations — handleCustomerMessage (current behaviour)', () => {
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ['Date'] })
    vi.setSystemTime(SCRIPT_NOW)
  })
  afterEach(() => vi.useRealTimers())

  it.each(CONVERSATION_SCRIPTS.map((s) => [s.name, s] as const))('%s', async (_name, script) => {
    seed(script)

    for (const [i, step] of script.steps.entries()) {
      const label = `step ${i + 1} (${JSON.stringify(step.say)})`
      world.claude = step.claude
      world.claudeCalls = 0
      const bookingsBefore = world.bookings.length
      const outboundBefore = world.outbound.length

      const turn =
        typeof step.say === 'string'
          ? handleCustomerMessage(CUSTOMER_FROM, step.say)
          : handleCustomerMessage(CUSTOMER_FROM, '', step.say.pin.lat, step.say.pin.lng)

      let reply: string | null = null
      if (step.error) {
        await expect(turn, `${label}: error`).rejects.toMatchObject({ name: step.error })
      } else {
        reply = await turn
      }

      for (const expected of step.reply) {
        if (typeof expected === 'string') expect(reply, `${label}: reply`).toContain(expected)
        else expect(reply, `${label}: reply`).toMatch(expected)
      }

      expect(world.claudeCalls, `${label}: Claude called`).toBe(step.claude === undefined ? 0 : 1)

      const stored = world.conversations.get(CUSTOMER_PHONE) ?? null
      expect(stored?.stage ?? null, `${label}: stage`).toBe(step.stage)
      if (step.saved) expectSaved(stored, step.saved, label)

      if (step.customerName) {
        expect(world.customers.get(CUSTOMER_PHONE)?.name, `${label}: name`).toBe(step.customerName)
      }

      const newBookings = world.bookings.slice(bookingsBefore)
      if (step.booking) {
        expect(newBookings, `${label}: bookings`).toHaveLength(1)
        expect(newBookings[0], `${label}: booking`).toMatchObject(step.booking)
      } else {
        expect(newBookings, `${label}: bookings`).toHaveLength(0)
      }

      const toDispatcher = world.outbound.slice(outboundBefore)
      if (step.dispatcherMessage) {
        expect(toDispatcher, `${label}: dispatcher messages`).toHaveLength(1)
        for (const s of step.dispatcherMessage) {
          expect(toDispatcher[0].body, `${label}: dispatcher message`).toContain(s)
        }
      } else {
        expect(toDispatcher, `${label}: dispatcher messages`).toHaveLength(0)
      }
    }
  })
})
