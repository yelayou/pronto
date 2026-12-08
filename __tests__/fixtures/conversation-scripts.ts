/**
 * Scripted customer conversations (PRO-76).
 *
 * Each script is a sequence of customer messages with what Pronto does in
 * response: the reply, the stage the conversation is left in, and anything
 * saved, booked or sent to the dispatcher.
 *
 * These pin the behaviour of the customer flow *as it is today*, so the
 * conversation turn extraction (PRO-77) can be checked against them. Steps
 * marked `bug` record current behaviour that is wrong; the bug-fix issues
 * (PRO-78, PRO-80) turn them into corrected expectations.
 *
 * The scripts are runner-agnostic data. Today they run against
 * handleCustomerMessage (conversation-scripts.handler.test.ts); PRO-77 adds a
 * runner for decideTurn and deletes the handler one.
 *
 * World every runner must provide:
 * - Clock: Tuesday 2026-12-08, 11:00 Toronto (normal fare hours).
 * - Geocoding: every address resolves to a point in the GTA, except those in
 *   `unresolvable`.
 * - Routing: always 25 km / 30 min, no heavy traffic. A ride is therefore
 *   $25.09, shown as the range $23.83–$26.34.
 * - Reverse geocoding: a pin at (lat, lng) resolves to "Pinned <lat>, <lng>".
 */

import type { BookingRecord, ConversationStage, ConversationState } from '@/types'
import { calculateFare } from '@/lib/fare/calculator'

export const SCRIPT_NOW = new Date('2026-12-08T16:00:00Z') // Tue 11:00 EST
export const CUSTOMER_FROM = 'whatsapp:+14165550100'
export const CUSTOMER_PHONE = '+14165550100'

export const RIDE_FARE_RANGE = '$23.83–$26.34'

export type Say = string | { pin: { lat: number; lng: number } }

export interface ScriptStep {
  /** The customer's message: text, or a shared location pin. */
  say: Say
  /**
   * What Claude's extract_booking_fields tool returns for this message.
   * Omit when the message must not reach Claude (handled before it, e.g. by
   * keyword shortcuts or stage logic). 'error' means the API call fails.
   */
  claude?: Record<string, unknown> | 'error'
  /** Substrings or patterns that must all appear in Pronto's reply. */
  reply: Array<string | RegExp>
  /**
   * The turn fails with this error instead of replying (`reply` must be []).
   * The processor then sends the customer its generic outage message.
   */
  error?: 'InvalidTransitionError'
  /** Stage the stored conversation is left in; null if none exists. */
  stage: ConversationStage | null
  /** Fields the stored conversation must have (undefined = cleared/absent). */
  saved?: Partial<ConversationState>
  /** The customer's stored name after this message. */
  customerName?: string
  /** A booking created by this message. Absent = no booking created. */
  booking?: Partial<BookingRecord>
  /** Substrings of a WhatsApp sent to the dispatcher. Absent = none sent. */
  dispatcherMessage?: string[]
  /** Current behaviour is wrong: what should happen, and which issue fixes it. */
  bug?: string
}

export interface ConversationScript {
  name: string
  world: {
    /** Stored customer name; absent = first-time customer. */
    customerName?: string
    /** Default true. */
    dispatcherOnDuty?: boolean
    /** Stored conversation before the first message; absent = none. */
    conversation?: Omit<ConversationState, 'customerPhone' | 'updatedAt'>
    /** Addresses geocoding can't resolve. */
    unresolvable?: string[]
  }
  steps: ScriptStep[]
}

// ─── Shared fixtures ──────────────────────────────────────────────────────────

const GTA_PIN = { lat: 43.6532, lng: -79.3832 } // downtown Toronto
const OTTAWA_PIN = { lat: 45.4215, lng: -75.6972 }

const RIDE_FARE = calculateFare({
  distanceKm: 25,
  durationMin: 30,
  serviceType: 'ride',
  timeOfDay: 'normal',
  heavyTraffic: false,
})

const RIDE_AWAITING_CONFIRM: Omit<ConversationState, 'customerPhone' | 'updatedAt'> = {
  stage: 'awaiting_confirm',
  serviceType: 'ride',
  pickupAddress: '123 Queen St W',
  pickupLat: 43.6503,
  pickupLng: -79.3871,
  dropoffAddress: '456 Bloor St W',
  dropoffLat: 43.6654,
  dropoffLng: -79.4073,
  passengerCount: 1,
  paymentMethod: 'cash',
  fareResult: RIDE_FARE,
}

const SERVICE_MENU = 'What can we help you with today?'
const PAX_PROMPT = 'How many *passengers*?'
const PAYMENT_PROMPT = 'How would you like to pay?'
const DROPOFF_PROMPT = "what's the *drop-off address*?"

// ─── Scripts ──────────────────────────────────────────────────────────────────

export const CONVERSATION_SCRIPTS: ConversationScript[] = [
  {
    name: 'first-time customer books a ride, one field per message',
    world: {},
    steps: [
      { say: 'hi', reply: ["what's your name?"], stage: 'awaiting_name' },
      { say: 'a', reply: ["Sorry, I didn't catch that! What's your name?"], stage: 'awaiting_name' },
      {
        say: 'Sam',
        reply: ['Nice to meet you, *Sam*!', SERVICE_MENU],
        stage: 'awaiting_service',
        customerName: 'Sam',
      },
      {
        say: 'I need a ride',
        claude: { serviceType: 'ride' },
        reply: ["What's the *pickup address*?"],
        stage: 'awaiting_pickup',
        saved: { serviceType: 'ride' },
      },
      {
        say: '123 Queen St W',
        claude: { pickupAddress: '123 Queen St W' },
        reply: ['📍 Pickup: *123 Queen St W*', DROPOFF_PROMPT],
        stage: 'awaiting_dropoff',
      },
      {
        say: '456 Bloor St W',
        claude: { dropoffAddress: '456 Bloor St W' },
        reply: ['📍 Drop-off: *456 Bloor St W*', PAX_PROMPT],
        stage: 'awaiting_pax',
      },
      {
        say: '2',
        claude: { passengerCount: 2 },
        reply: [PAYMENT_PROMPT],
        stage: 'awaiting_payment',
        saved: { passengerCount: 2 },
      },
      {
        say: 'cash',
        claude: { paymentMethod: 'cash' },
        reply: [
          "Here's what I've got: *ride* from *123 Queen St W* to *456 Bloor St W*, 2 passengers, paying cash",
          RIDE_FARE_RANGE,
          'Say *yes* to confirm',
        ],
        stage: 'awaiting_confirm',
        saved: { paymentMethod: 'cash', fareResult: expectFare(25.086) },
      },
      {
        say: 'yes',
        reply: ['✅ Booking *#1* submitted!'],
        stage: 'confirmed',
        booking: {
          queueNumber: 1,
          customerPhone: CUSTOMER_PHONE,
          serviceType: 'ride',
          pickupAddress: '123 Queen St W',
          dropoffAddress: '456 Bloor St W',
          passengerCount: 2,
          paymentMethod: 'cash',
          dispatcherNotified: true,
        },
        dispatcherMessage: ['New booking request', '*#1*', '👤 Sam', 'CONFIRM 1'],
      },
      { say: 'hello?', reply: ['Your booking is confirmed and waiting for the driver'], stage: 'confirmed' },
    ],
  },

  {
    name: 'returning customer sends a package, several fields in one message',
    world: { customerName: 'Ana' },
    steps: [
      { say: 'hi', reply: ['Ana', SERVICE_MENU], stage: 'awaiting_service' },
      {
        say: 'send a small package from 10 Bay St to 200 Front St W',
        claude: {
          serviceType: 'package',
          packageSize: 'small',
          pickupAddress: '10 Bay St',
          dropoffAddress: '200 Front St W',
        },
        reply: ['Is the package fragile?'],
        stage: 'awaiting_recipient',
        saved: { serviceType: 'package', packageSize: 'small', pickupAddress: '10 Bay St', dropoffAddress: '200 Front St W' },
      },
      {
        say: "no it's just books",
        reply: ['Is the package fragile?'],
        stage: 'awaiting_recipient',
        saved: { fragile: undefined },
        bug: 'Starts with "no", so the keyword shortcut reads it as a cancel and Claude never sees it; the answer is ignored. Should record fragile: false (PRO-80).',
      },
      {
        say: "it isn't fragile",
        claude: { fragile: false },
        reply: ["What's the *recipient's name*?"],
        stage: 'awaiting_recipient',
        saved: { fragile: false },
      },
      {
        say: 'Maria Lopez',
        claude: { recipientName: 'Maria Lopez' },
        reply: [PAYMENT_PROMPT],
        stage: 'awaiting_payment',
      },
      {
        say: 'e-transfer',
        claude: { paymentMethod: 'etransfer' },
        reply: [
          "Here's what I've got: *package delivery* from *10 Bay St* to *200 Front St W*, small package for *Maria Lopez*, paying Interac e-Transfer",
          /estimated \*\$\d+\.\d\d–\$\d+\.\d\d\*/,
        ],
        stage: 'awaiting_confirm',
      },
      {
        say: 'book it',
        reply: ['✅ Booking *#1* submitted!'],
        stage: 'confirmed',
        booking: { serviceType: 'package', packageSize: 'small', fragile: false, recipientName: 'Maria Lopez', paymentMethod: 'etransfer' },
        dispatcherMessage: ['New booking request', '📦 small', 'e-transfer'],
      },
    ],
  },

  {
    name: 'customer cancels at confirmation, then starts again',
    world: { customerName: 'Ana', conversation: RIDE_AWAITING_CONFIRM },
    steps: [
      {
        say: 'cancel',
        reply: ['Booking cancelled.'],
        stage: 'idle',
        saved: { serviceType: undefined, pickupAddress: undefined },
      },
      { say: 'hi', reply: [SERVICE_MENU], stage: 'awaiting_service' },
    ],
  },

  {
    name: 'ride to Pearson: the customer picks a terminal',
    world: { customerName: 'Ana', conversation: { stage: 'awaiting_service' } },
    steps: [
      {
        say: 'ride from 100 King St W to the airport',
        claude: { serviceType: 'ride', pickupAddress: '100 King St W', dropoffAddress: 'the airport' },
        reply: ['Which terminal at Pearson?'],
        stage: 'awaiting_landmark',
        saved: { pendingLandmark: { field: 'dropoff', landmarkId: 'pearson' } },
      },
      {
        say: '7',
        reply: ['Please reply with a number (1–2)'],
        stage: 'awaiting_landmark',
      },
      {
        say: '1',
        reply: ['📍 Drop-off set to *Terminal 1*', PAX_PROMPT],
        stage: 'awaiting_pax',
        saved: { dropoffAddress: 'Terminal 1', dropoffLat: 43.6777, dropoffLng: -79.6248, pendingLandmark: undefined },
      },
      {
        say: 'just me',
        claude: { passengerCount: 1 },
        reply: [PAYMENT_PROMPT],
        stage: 'awaiting_payment',
        saved: { dropoffAddress: 'Terminal 1', dropoffLat: undefined, dropoffLng: undefined },
        bug: "The terminal's coordinates are wiped because every turn re-sets both addresses. The fare is later priced by geocoding the label \"Terminal 1\". Should keep 43.6777, -79.6248 (PRO-78).",
      },
      {
        say: 'cash',
        claude: { paymentMethod: 'cash' },
        reply: ['from *100 King St W* to *Terminal 1*', RIDE_FARE_RANGE],
        stage: 'awaiting_confirm',
      },
    ],
  },

  {
    name: 'Union Station never asks which entrance',
    world: { customerName: 'Ana', conversation: { stage: 'awaiting_service' } },
    steps: [
      {
        say: 'pick me up at union station',
        claude: { pickupAddress: 'Union Station' },
        reply: [SERVICE_MENU],
        stage: 'awaiting_service',
        saved: { pickupAddress: 'Union Station', pendingLandmark: undefined },
        bug: 'The handler looks the landmark up with findLandmark("union_station"), which matches trigger words in free text, not ids, so it finds nothing and skips the question. Billy Bishop has the same problem; Pearson only works because its id is also a trigger. Should ask "Which entrance at Union Station?" (PRO-78).',
      },
    ],
  },

  {
    name: 'airport pickup chosen before the service fails the turn',
    world: { customerName: 'Ana', conversation: { stage: 'awaiting_service' } },
    steps: [
      {
        say: 'pick me up at the airport',
        claude: { pickupAddress: 'the airport' },
        reply: ['Which terminal at Pearson?'],
        stage: 'awaiting_landmark',
        saved: { pendingLandmark: { field: 'pickup', landmarkId: 'pearson' } },
      },
      {
        say: '1',
        reply: [],
        error: 'InvalidTransitionError',
        stage: 'awaiting_landmark',
        bug: 'awaiting_landmark → awaiting_service is missing from the transition map. The handler means to reset and apologise, but returns the stage handler without await, so its catch never runs: the error escapes, the customer gets the generic outage message, and every retry fails the same way. Should set pickup to Terminal 1 and ask for the service (PRO-78).',
      },
    ],
  },

  {
    name: 'switching from ride to package at payment fails the turn',
    world: {
      customerName: 'Ana',
      conversation: {
        stage: 'awaiting_payment',
        serviceType: 'ride',
        pickupAddress: '123 Queen St W',
        dropoffAddress: '456 Bloor St W',
        passengerCount: 2,
      },
    },
    steps: [
      {
        say: "actually it's a package, not a ride",
        claude: { serviceType: 'package' },
        reply: [],
        error: 'InvalidTransitionError',
        stage: 'awaiting_payment',
        saved: { serviceType: 'ride' },
        bug: 'awaiting_payment → awaiting_pkg_size is a backward transition. The error escapes the handler (see the airport script), so the customer gets the generic outage message and cannot switch. Should keep both addresses and ask for the package size (PRO-78).',
      },
    ],
  },

  {
    name: 'pickup by location pin; a pin outside the GTA is refused',
    world: { customerName: 'Ana', conversation: { stage: 'awaiting_pickup', serviceType: 'ride' } },
    steps: [
      {
        say: { pin: GTA_PIN },
        reply: ['📍 Pickup: *Pinned 43.6532, -79.3832*', DROPOFF_PROMPT],
        stage: 'awaiting_dropoff',
        saved: { pickupAddress: 'Pinned 43.6532, -79.3832', pickupLat: 43.6532, pickupLng: -79.3832 },
      },
      {
        say: '456 Bloor St W',
        claude: { dropoffAddress: '456 Bloor St W' },
        reply: [PAX_PROMPT],
        stage: 'awaiting_pax',
        saved: { pickupAddress: 'Pinned 43.6532, -79.3832', pickupLat: undefined, pickupLng: undefined },
        bug: "The pin's exact coordinates are wiped by the next turn and re-geocoded from the address text later. Should keep 43.6532, -79.3832 (PRO-78).",
      },
      {
        say: { pin: OTTAWA_PIN },
        reply: ['outside our GTA service area', 'within the GTA'],
        stage: 'awaiting_pax',
      },
    ],
  },

  {
    name: 'dispatcher off duty',
    world: { customerName: 'Ana', dispatcherOnDuty: false },
    steps: [
      { say: 'hi', reply: ["We're not available right now"], stage: null },
    ],
  },

  {
    name: 'expired conversation starts fresh',
    world: {
      customerName: 'Ana',
      conversation: {
        stage: 'awaiting_dropoff',
        serviceType: 'ride',
        pickupAddress: '123 Queen St W',
        expiresAt: '2026-12-08T15:00:00Z', // an hour before SCRIPT_NOW
      },
    },
    steps: [
      {
        say: 'hi',
        reply: [SERVICE_MENU],
        stage: 'awaiting_service',
        saved: { serviceType: undefined, pickupAddress: undefined },
      },
    ],
  },

  {
    name: 'an address that cannot be geocoded loses the payment answer',
    world: {
      customerName: 'Ana',
      unresolvable: ['Nowhere Lane'],
      conversation: {
        stage: 'awaiting_payment',
        serviceType: 'ride',
        pickupAddress: '123 Queen St W',
        dropoffAddress: 'Nowhere Lane',
        passengerCount: 1,
      },
    },
    steps: [
      {
        say: 'cash',
        claude: { paymentMethod: 'cash' },
        reply: ["I couldn't resolve one of the addresses", '📍 Drop-off: Nowhere Lane'],
        stage: 'awaiting_payment',
        saved: { paymentMethod: undefined },
        bug: 'Nothing is saved when geocoding fails, so "cash" is lost. Should keep paymentMethod and ask only for a new drop-off (PRO-78).',
      },
      {
        say: 'the drop-off is 456 Bloor St W',
        claude: { dropoffAddress: '456 Bloor St W' },
        reply: [PAYMENT_PROMPT],
        stage: 'awaiting_payment',
        saved: { dropoffAddress: '456 Bloor St W' },
        bug: 'Asks for payment again because the earlier answer was lost (PRO-78).',
      },
    ],
  },

  {
    name: 'a change at confirmation is ignored',
    world: { customerName: 'Ana', conversation: RIDE_AWAITING_CONFIRM },
    steps: [
      {
        say: 'drop-off is 200 Front St W actually',
        claude: { dropoffAddress: '200 Front St W' },
        reply: ['to *456 Bloor St W*', 'Does that look right?'],
        stage: 'awaiting_confirm',
        saved: { dropoffAddress: '456 Bloor St W' },
        bug: 'Claude extracts the new drop-off but returns no confirmation intent, so the handler re-shows the old summary. Should re-price with 200 Front St W (PRO-80).',
      },
      {
        say: 'change the drop-off to 200 Front St W',
        reply: ['to *456 Bloor St W*', 'Does that look right?'],
        stage: 'awaiting_confirm',
        saved: { dropoffAddress: '456 Bloor St W' },
        bug: '"change" triggers the correction keyword shortcut, which skips Claude, so no new fields are extracted. Should re-price with 200 Front St W (PRO-80).',
      },
    ],
  },

  {
    name: 'addresses misread as confirm/cancel keywords',
    world: { customerName: 'Ana', conversation: { stage: 'awaiting_dropoff', serviceType: 'ride', pickupAddress: '123 Queen St W' } },
    steps: [
      {
        say: 'Brookfield Place',
        reply: [DROPOFF_PROMPT],
        stage: 'awaiting_dropoff',
        saved: { dropoffAddress: undefined },
        bug: '"Brookfield" contains "ok", so it is read as a confirmation and Claude never sees it. Should set the drop-off (PRO-80).',
      },
      {
        say: 'North York Centre',
        reply: [DROPOFF_PROMPT],
        stage: 'awaiting_dropoff',
        saved: { dropoffAddress: undefined },
        bug: '"North" starts with "no", so it is read as a cancel and Claude never sees it. Should set the drop-off (PRO-80).',
      },
    ],
  },

  {
    name: 'Claude is unavailable: the current question is asked again',
    world: { customerName: 'Ana', conversation: { stage: 'awaiting_pickup', serviceType: 'ride' } },
    steps: [
      {
        say: '123 Queen St W',
        claude: 'error',
        reply: ["What's the *pickup address*?"],
        stage: 'awaiting_pickup',
        saved: { pickupAddress: undefined },
      },
    ],
  },
]

// ─── Helpers ──────────────────────────────────────────────────────────────────

/** Partial FareResult: only the total is pinned. It is stored unrounded (25.086 is shown as $25.09). */
function expectFare(total: number): ConversationState['fareResult'] {
  return { total } as ConversationState['fareResult']
}
