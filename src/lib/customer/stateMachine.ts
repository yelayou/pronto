import type { ConversationStage } from '@/types'

// ─── Error ────────────────────────────────────────────────────────────────────

export class InvalidTransitionError extends Error {
  readonly from: ConversationStage
  readonly to: ConversationStage

  constructor(from: ConversationStage, to: ConversationStage) {
    super(`Invalid stage transition: ${from} → ${to}`)
    this.name = 'InvalidTransitionError'
    this.from = from
    this.to = to
  }
}

// ─── Transition map ───────────────────────────────────────────────────────────

/**
 * Every stage change the conversation turn (turn.ts) can make.
 *
 * Kept in sync with decideTurn by __tests__/unit/transition-sync.test.ts,
 * which works the required entries out from computeNextStage. If that test
 * fails, change this map, not the test.
 *
 * Why stages can move "backward" (PRO-78):
 *  - Switching service type swaps the detail questions (passengers ↔ package
 *    size / recipient), at any stage up to confirmation.
 *  - An address that can't be geocoded is cleared and asked for again
 *    (→ awaiting_pickup / awaiting_dropoff).
 *  - A landmark answer can arrive before earlier questions were answered, so
 *    awaiting_landmark can exit to any collection stage.
 *  - A correction at confirmation can name a landmark, so awaiting_confirm can
 *    go to awaiting_landmark (PRO-96).
 *  - The first message can already hold details ("a ride to Terminal 1"), so
 *    idle can go to any collection stage, and so can awaiting_name once a new
 *    customer gives their name (PRO-107). If routing fails there, the
 *    conversation waits at awaiting_confirm with no price.
 * What it still forbids: entering awaiting_name or awaiting_service from the
 * middle of a booking, reaching confirmed except from awaiting_confirm, and
 * leaving confirmed.
 */
const DETAIL_STAGES: ConversationStage[] = [
  'awaiting_pax',
  'awaiting_pkg_size',
  'awaiting_recipient',
  'awaiting_payment',
]

/** Where the first message (or the name reply after it) can lead. */
const FIRST_MESSAGE_STAGES: ConversationStage[] = [
  'awaiting_service',
  'awaiting_pickup',
  'awaiting_dropoff',
  ...DETAIL_STAGES,
  'awaiting_confirm',
  'awaiting_landmark',
]

export const ALLOWED_TRANSITIONS: Record<ConversationStage, ConversationStage[]> = {
  idle: ['awaiting_name', ...FIRST_MESSAGE_STAGES],
  awaiting_name: FIRST_MESSAGE_STAGES,
  awaiting_service: [
    'awaiting_service',
    'awaiting_pickup',
    'awaiting_dropoff',
    ...DETAIL_STAGES,
    'awaiting_confirm',
    'awaiting_landmark',
  ],
  awaiting_pickup: ['awaiting_pickup', 'awaiting_dropoff', ...DETAIL_STAGES, 'awaiting_confirm', 'awaiting_landmark'],
  awaiting_dropoff: ['awaiting_pickup', 'awaiting_dropoff', ...DETAIL_STAGES, 'awaiting_confirm', 'awaiting_landmark'],
  awaiting_landmark: [
    'awaiting_service',
    'awaiting_pickup',
    'awaiting_dropoff',
    ...DETAIL_STAGES,
    'awaiting_confirm',
    'awaiting_landmark',
  ],
  awaiting_pax: ['awaiting_pickup', 'awaiting_dropoff', ...DETAIL_STAGES, 'awaiting_confirm', 'awaiting_landmark'],
  awaiting_pkg_size: ['awaiting_pickup', 'awaiting_dropoff', ...DETAIL_STAGES, 'awaiting_confirm', 'awaiting_landmark'],
  awaiting_recipient: [
    'awaiting_pickup',
    'awaiting_dropoff',
    'awaiting_pax',
    'awaiting_recipient',
    'awaiting_payment',
    'awaiting_confirm',
    'awaiting_landmark',
  ],
  awaiting_payment: ['awaiting_pickup', 'awaiting_dropoff', ...DETAIL_STAGES, 'awaiting_confirm', 'awaiting_landmark'],
  awaiting_confirm: [
    'awaiting_pickup',
    'awaiting_dropoff',
    'awaiting_pax',
    'awaiting_pkg_size',
    'awaiting_recipient',
    'awaiting_confirm',
    'awaiting_landmark',
    'confirmed',
  ],
  confirmed: [],
}

// ─── Guard ────────────────────────────────────────────────────────────────────

/**
 * Assert that a stage transition is legal.
 * Throws InvalidTransitionError if not in the allowed-transitions map.
 */
export function assertValidTransition(from: ConversationStage, to: ConversationStage): void {
  if (!ALLOWED_TRANSITIONS[from].includes(to)) {
    throw new InvalidTransitionError(from, to)
  }
}
