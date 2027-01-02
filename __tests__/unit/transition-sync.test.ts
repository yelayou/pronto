/**
 * Keeps ALLOWED_TRANSITIONS in sync with the conversation turn (PRO-78).
 *
 * Works out every stage change decideTurn can make from the fields a
 * conversation can hold, and requires the transition map to allow exactly
 * those: missing entries strand customers (the turn repeats its question
 * forever), extra entries weaken the guard.
 *
 * How a turn can move, given the stored fields S at stage `from`:
 * - Fields only ever get added or replaced, never cleared, and the service
 *   type can switch. The turn moves to computeNextStage of the new fields T.
 * - An address can name a landmark → awaiting_landmark, at a collection stage
 *   or in a correction at confirmation (PRO-96).
 * - When T is complete the turn quotes. If an address can't be geocoded it is
 *   cleared and asked for again; if routing fails the stage stays the same.
 * - awaiting_confirm moves only by confirming or by a correction (same rules).
 * - The first message (idle), and the name reply after it (awaiting_name),
 *   start from no fields and follow the same rules, except that a failed
 *   route waits at awaiting_confirm (PRO-107).
 */

import { describe, it, expect } from 'vitest'
import { ALLOWED_TRANSITIONS } from '@/lib/customer/stateMachine'
import { computeNextStage } from '@/lib/customer/turn'
import type { ConversationStage, ConversationState } from '@/types'

type Fields = Partial<ConversationState>

const SERVICE_TYPES = [undefined, 'ride', 'package'] as const
const OPTIONAL_FIELDS: Fields[] = [
  { pickupAddress: 'A' },
  { dropoffAddress: 'B' },
  { passengerCount: 1 },
  { packageSize: 'small' },
  { fragile: false },
  { recipientName: 'R' },
  { paymentMethod: 'cash' },
]

/** Every combination of fields a conversation can hold. */
function allFieldStates(): Fields[] {
  const states: Fields[] = []
  for (const serviceType of SERVICE_TYPES) {
    for (let mask = 0; mask < 1 << OPTIONAL_FIELDS.length; mask++) {
      const state: Fields = serviceType ? { serviceType } : {}
      OPTIONAL_FIELDS.forEach((f, i) => mask & (1 << i) && Object.assign(state, f))
      states.push(state)
    }
  }
  return states
}

/** T can follow S: nothing cleared; a set service type may switch but not unset. */
function canFollow(s: Fields, t: Fields): boolean {
  if (s.serviceType && !t.serviceType) return false
  return OPTIONAL_FIELDS.every((f) => {
    const key = Object.keys(f)[0] as keyof Fields
    return s[key] === undefined || t[key] !== undefined
  })
}

const COLLECTION_STAGES: ConversationStage[] = [
  'awaiting_service',
  'awaiting_pickup',
  'awaiting_dropoff',
  'awaiting_pax',
  'awaiting_pkg_size',
  'awaiting_recipient',
  'awaiting_payment',
]

function requiredTransitions(): Record<ConversationStage, Set<ConversationStage>> {
  const required = Object.fromEntries(
    Object.keys(ALLOWED_TRANSITIONS).map((stage) => [stage, new Set<ConversationStage>()])
  ) as Record<ConversationStage, Set<ConversationStage>>

  // Fixed entry and exit points, outside the field rules.
  required.idle.add('awaiting_name').add('awaiting_service')
  required.awaiting_name.add('awaiting_service')
  required.awaiting_confirm.add('confirmed')

  const states = allFieldStates()

  // First message and the name reply: from no fields to any T (PRO-107).
  for (const from of ['idle', 'awaiting_name'] as const) {
    const add = (to: ConversationStage) => required[from].add(to)
    add('awaiting_landmark')
    for (const t of states) {
      const next = computeNextStage(t)
      add(next)
      if (next === 'awaiting_confirm') {
        add(computeNextStage({ ...t, pickupAddress: undefined }))
        add(computeNextStage({ ...t, dropoffAddress: undefined }))
      }
    }
  }

  for (const s of states) {
    const natural = computeNextStage(s)
    // Stages a conversation holding S can be stored at.
    const fromStages: ConversationStage[] =
      natural === 'awaiting_confirm' ? ['awaiting_confirm', 'awaiting_landmark'] : [natural, 'awaiting_landmark']

    for (const from of fromStages) {
      const add = (to: ConversationStage) => required[from].add(to)
      add('awaiting_landmark')

      for (const t of states) {
        if (!canFollow(s, t)) continue
        const next = computeNextStage(t)
        add(next)
        if (next === 'awaiting_confirm') {
          add(from) // routing failed: stay
          add(computeNextStage({ ...t, pickupAddress: undefined })) // pickup not found
          add(computeNextStage({ ...t, dropoffAddress: undefined })) // drop-off not found
        }
      }
    }
  }
  return required
}

describe('ALLOWED_TRANSITIONS matches what decideTurn can do', () => {
  const required = requiredTransitions()

  it.each(Object.keys(ALLOWED_TRANSITIONS) as ConversationStage[])('from %s', (from) => {
    expect([...ALLOWED_TRANSITIONS[from]].sort()).toEqual([...required[from]].sort())
  })

  it('every collection stage can reach a landmark question', () => {
    for (const stage of COLLECTION_STAGES) expect(ALLOWED_TRANSITIONS[stage]).toContain('awaiting_landmark')
  })
})
