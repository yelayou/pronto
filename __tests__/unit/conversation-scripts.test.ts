/**
 * Runs the scripted conversations against decideTurn (PRO-77).
 *
 * No Supabase or Twilio mocks: decideTurn never touches them. Lookups are
 * fake resolvers, and the turn's result (conversation outcome + effects) is
 * applied to an in-memory conversation the same way the shell applies it to
 * Supabase. Extraction is the real extractIntent with the Anthropic SDK faked,
 * so the keyword shortcut and merge logic in intent.ts still run.
 */

import { describe, it, expect, vi } from 'vitest'
import type { BookingRecord, ConversationState } from '@/types'
import {
  CONVERSATION_SCRIPTS,
  CUSTOMER_PHONE,
  SCRIPT_NOW,
  type ConversationScript,
  type ScriptStep,
} from '../fixtures/conversation-scripts'

// ─── Fake model (AI SDK generateText) ────────────────────────────────────────────

const claude = vi.hoisted(() => {
  process.env.ANTHROPIC_API_KEY ??= 'test-key'
  return {
  /** Tool output for the current step (undefined = must not be called). */
  next: undefined as Record<string, unknown> | 'error' | undefined,
  calls: 0,
  }
})

vi.mock('ai', async (importOriginal) => ({
  ...(await importOriginal<typeof import('ai')>()),
  generateText: vi.fn(async () => {
    claude.calls++
    if (claude.next === undefined || claude.next === 'error') throw new Error('Claude unavailable')
    return { toolCalls: [{ toolName: 'extract_booking_fields', input: claude.next }] }
  }),
}))

import { decideTurn, bookingSubmittedReply, type TurnResolvers, type TurnResult } from '@/lib/customer/turn'
import { extractIntent } from '@/lib/customer/intent'

// ─── In-memory world ──────────────────────────────────────────────────────────

interface World {
  conversation: ConversationState | null
  customerName?: string
  dispatcherOnDuty: boolean
  cardEnabled: boolean
  bookings: BookingRecord[]
  resolvers: TurnResolvers
}

const clone = <T>(v: T): T => (v == null ? v : JSON.parse(JSON.stringify(v)))
const inTwoHours = () => new Date(SCRIPT_NOW.getTime() + 2 * 60 * 60 * 1000).toISOString()

function createWorld(script: ConversationScript): World {
  const unresolvable = new Set(script.world.unresolvable ?? [])
  return {
    conversation: script.world.conversation
      ? {
          expiresAt: inTwoHours(),
          version: 1,
          ...clone(script.world.conversation),
          customerPhone: CUSTOMER_PHONE,
          updatedAt: SCRIPT_NOW.toISOString(),
        }
      : null,
    customerName: script.world.customerName,
    dispatcherOnDuty: script.world.dispatcherOnDuty ?? true,
    cardEnabled: script.world.cardEnabled ?? false,
    bookings: [],
    resolvers: {
      extractFields: extractIntent,
      geocode: async (address) => (unresolvable.has(address) ? null : { lat: 43.6629, lng: -79.3957 }),
      reverseGeocode: async (lat, lng) => `Pinned ${lat}, ${lng}`,
      route: async () =>
        script.world.noRoute ? null : { distanceKm: 25, durationMin: 30, durationMinNoTraffic: 30, heavyTraffic: false },
    },
  }
}

/** Apply a turn the way the shell does, returning the full reply. */
function apply(world: World, turn: TurnResult): string | null {
  const replies = [...turn.replies]

  for (const effect of turn.effects) {
    if (effect.kind === 'submitBooking') {
      const queueNumber = world.bookings.length + 1
      world.bookings.push(clone({ ...effect.booking, queueNumber }) as unknown as BookingRecord)
      replies.push(bookingSubmittedReply(queueNumber, effect.booking.fareResult))
    }
    if (effect.kind === 'saveCustomerName') world.customerName = effect.name
  }

  const outcome = turn.conversation
  if (outcome.kind === 'save') {
    const v = outcome.state.version
    world.conversation = clone({
      ...outcome.state,
      version: v !== undefined ? v + 1 : 1,
      expiresAt: inTwoHours(),
      updatedAt: SCRIPT_NOW.toISOString(),
    }) as ConversationState
  }
  if (outcome.kind === 'reset') {
    world.conversation = {
      customerPhone: CUSTOMER_PHONE,
      stage: 'idle',
      version: 1,
      expiresAt: inTwoHours(),
      updatedAt: SCRIPT_NOW.toISOString(),
    }
  }

  return replies.length > 0 ? replies.join('\n\n') : null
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

async function runStep(world: World, step: ScriptStep, label: string) {
  claude.next = step.claude
  claude.calls = 0
  const bookingsBefore = world.bookings.length

  const turn = await decideTurn(
    {
      phone: CUSTOMER_PHONE,
      conversation: clone(world.conversation),
      customer: { name: world.customerName },
      dispatcherOnDuty: world.dispatcherOnDuty,
      cardEnabled: world.cardEnabled,
    },
    typeof step.say === 'string' ? { kind: 'text', body: step.say } : { kind: 'pin', ...step.say.pin },
    SCRIPT_NOW,
    world.resolvers
  )
  const reply = apply(world, turn)

  for (const expected of step.reply) {
    if (typeof expected === 'string') expect(reply, `${label}: reply`).toContain(expected)
    else expect(reply, `${label}: reply`).toMatch(expected)
  }
  expect(claude.calls, `${label}: Claude called`).toBe(step.claude === undefined ? 0 : 1)
  expect(world.conversation?.stage ?? null, `${label}: stage`).toBe(step.stage)
  if (step.saved) expectSaved(world.conversation, step.saved, label)
  if (step.customerName) expect(world.customerName, `${label}: name`).toBe(step.customerName)

  const newBookings = world.bookings.slice(bookingsBefore)
  if (step.booking) {
    expect(newBookings, `${label}: bookings`).toHaveLength(1)
    expect(newBookings[0], `${label}: booking`).toMatchObject(step.booking)
  } else {
    expect(newBookings, `${label}: bookings`).toHaveLength(0)
  }
}

// ─── Scripts ──────────────────────────────────────────────────────────────────

describe('scripted conversations — decideTurn', () => {
  it.each(CONVERSATION_SCRIPTS.map((s) => [s.name, s] as const))('%s', async (_name, script) => {
    const world = createWorld(script)
    for (const [i, step] of script.steps.entries()) {
      await runStep(world, step, `step ${i + 1} (${JSON.stringify(step.say)})`)
    }
  })
})
