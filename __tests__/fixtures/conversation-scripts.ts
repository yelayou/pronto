/**
 * Scripted customer conversations (PRO-76).
 *
 * Each script is a sequence of customer messages with what Pronto does in
 * response: the reply, the stage the conversation is left in, and anything
 * saved or booked.
 *
 * They pin the customer flow's behaviour. Written against the old handler
 * (PRO-76), they now run against decideTurn (conversation-scripts.test.ts).
 * A step marked `bug` records current behaviour that is wrong, with the issue
 * that fixes it; the fix turns it into a corrected expectation.
 *
 * World every runner must provide:
 * - Clock: Tuesday 2026-12-08, 11:00 Toronto (normal fare hours).
 * - Geocoding: every address resolves to a point in the GTA, except those in
 *   `unresolvable`.
 * - Routing: always 25 km / 30 min, no heavy traffic (unless `noRoute`). A ride is therefore
 *   $25.09, shown as the range $23.83–$26.34.
 * - Reverse geocoding: a pin at (lat, lng) resolves to "Pinned <lat>, <lng>".
 */

import type { BookingRecord, ConversationStage, ConversationState } from '@/types'
import { calculateFare } from '@/lib/fare/calculator'
import { LANDMARKS } from '@/lib/landmarks'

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
  /** Stage the stored conversation is left in; null if none exists. */
  stage: ConversationStage | null
  /** Fields the stored conversation must have (undefined = cleared/absent). */
  saved?: Partial<ConversationState>
  /** The customer's stored name after this message. */
  customerName?: string
  /** A booking created by this message. Absent = no booking created. */
  booking?: Partial<BookingRecord>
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
    /** Stripe is configured. Default false. */
    cardEnabled?: boolean
    /** Stored conversation before the first message; absent = none. */
    conversation?: Omit<ConversationState, 'customerPhone' | 'updatedAt'>
    /** Addresses geocoding can't resolve. */
    unresolvable?: string[]
    /** Routing fails for every request. */
    noRoute?: boolean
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
const PKG_SIZE_PROMPT = 'What size is the package?'
/** The reply doesn't show the service menu. */
const NO_SERVICE_MENU = /^(?![\s\S]*What can we help you with today\?)/

const [TERMINAL_1] = LANDMARKS.pearson.options
const [, UNION_BAY_ST] = LANDMARKS.union_station.options

// ─── Scripts ──────────────────────────────────────────────────────────────────

export const CONVERSATION_SCRIPTS: ConversationScript[] = [
  {
    name: 'paying by card (PRO-90)',
    world: { customerName: 'Ana', cardEnabled: true },
    steps: [
      {
        say: 'ride from 123 Queen St W to 456 Bloor St W for 1',
        claude: { serviceType: 'ride', pickupAddress: '123 Queen St W', dropoffAddress: '456 Bloor St W', passengerCount: 1 },
        reply: [PAYMENT_PROMPT, '*Card*', '"card"'],
        stage: 'awaiting_payment',
      },
      {
        say: 'apple pay',
        claude: { paymentMethod: 'card' },
        reply: ['paying by card', RIDE_FARE_RANGE],
        stage: 'awaiting_confirm',
        saved: { paymentMethod: 'card' },
      },
      { say: 'yes', reply: ['submitted'], stage: 'confirmed', booking: { paymentMethod: 'card' } },
    ],
  },
  {
    name: 'asking for card when it is off asks again (PRO-90)',
    world: {
      customerName: 'Ana',
      conversation: { ...RIDE_AWAITING_CONFIRM, stage: 'awaiting_payment', paymentMethod: undefined, fareResult: undefined },
    },
    steps: [
      {
        say: 'card',
        claude: { paymentMethod: 'card' },
        reply: [PAYMENT_PROMPT, /^(?![\s\S]*\*Card\*)/],
        stage: 'awaiting_payment',
        saved: { paymentMethod: undefined },
      },
    ],
  },
  {
    name: '"yes, by card" when card is off does not book with cash (PRO-90)',
    world: { customerName: 'Ana', conversation: RIDE_AWAITING_CONFIRM },
    steps: [
      {
        say: 'yes, by card',
        claude: { paymentMethod: 'card', confirmationIntent: 'confirm' },
        reply: ['paying cash'],
        stage: 'awaiting_confirm',
      },
    ],
  },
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
        },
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
      },
    ],
  },

  // ─── First message (PRO-107) ──────────────────────────────────────────────

  {
    name: 'returning customer: the first message already says where to go',
    world: { customerName: 'Ana' },
    steps: [
      {
        say: 'Hello I need a ride to Terminal 1',
        claude: { serviceType: 'ride', dropoffAddress: 'Terminal 1' },
        reply: ['Ana', 'Got it — a *ride* to *Terminal 1*.', "What's the *pickup address*?", NO_SERVICE_MENU],
        stage: 'awaiting_pickup',
        saved: { serviceType: 'ride', dropoffAddress: 'Terminal 1' },
      },
      {
        say: '100 King St W',
        claude: { pickupAddress: '100 King St W' },
        reply: [PAX_PROMPT],
        stage: 'awaiting_pax',
      },
      {
        say: 'just me',
        claude: { passengerCount: 1 },
        reply: [PAYMENT_PROMPT],
        stage: 'awaiting_payment',
      },
      {
        say: 'cash',
        claude: { paymentMethod: 'cash' },
        reply: ['from *100 King St W* to *Terminal 1*', RIDE_FARE_RANGE],
        stage: 'awaiting_confirm',
      },
      {
        say: 'yes',
        reply: ['✅ Booking *#1* submitted!'],
        stage: 'confirmed',
        booking: { serviceType: 'ride', pickupAddress: '100 King St W', dropoffAddress: 'Terminal 1', passengerCount: 1 },
      },
    ],
  },

  {
    name: 'returning customer: pickup and drop-off in the first message are said once',
    world: { customerName: 'Ana' },
    steps: [
      {
        say: 'hi, ride from 123 Queen St W to 456 Bloor St W please',
        claude: { serviceType: 'ride', pickupAddress: '123 Queen St W', dropoffAddress: '456 Bloor St W' },
        reply: ['Got it — a *ride* from *123 Queen St W* to *456 Bloor St W*.', PAX_PROMPT, /^(?![\s\S]*📍 Drop-off)/],
        stage: 'awaiting_pax',
      },
    ],
  },

  {
    name: 'new customer: details in the first message are kept while we ask their name',
    world: {},
    steps: [
      {
        say: 'hey, can you deliver a package from 10 Bay St to 200 Front St W?',
        claude: { serviceType: 'package', pickupAddress: '10 Bay St', dropoffAddress: '200 Front St W' },
        reply: ['Got it — a *package delivery* from *10 Bay St* to *200 Front St W*.', "what's your name?"],
        stage: 'awaiting_name',
        saved: { serviceType: 'package', pickupAddress: '10 Bay St', dropoffAddress: '200 Front St W' },
      },
      {
        say: 'Sam',
        reply: ['Nice to meet you, *Sam*!', PKG_SIZE_PROMPT, NO_SERVICE_MENU],
        stage: 'awaiting_pkg_size',
        customerName: 'Sam',
        saved: { serviceType: 'package', pickupAddress: '10 Bay St', dropoffAddress: '200 Front St W' },
      },
    ],
  },

  {
    name: 'a plain greeting gets the menu without a model call',
    world: { customerName: 'Ana' },
    steps: [{ say: 'Hey there, good morning! 👋', reply: ['Ana', SERVICE_MENU], stage: 'awaiting_service' }],
  },

  {
    name: 'a first message with nothing to book gets the menu',
    world: { customerName: 'Ana' },
    steps: [{ say: 'can you help me?', claude: {}, reply: [SERVICE_MENU], stage: 'awaiting_service' }],
  },

  {
    name: 'the model is unavailable on the first message: the conversation starts as usual',
    world: {},
    steps: [{ say: 'I need a ride to Terminal 1', claude: 'error', reply: ["what's your name?"], stage: 'awaiting_name' }],
  },

  {
    name: 'returning customer: a landmark in the first message asks which terminal',
    world: { customerName: 'Ana' },
    steps: [
      {
        say: 'ride from 100 King St W to the airport',
        claude: { serviceType: 'ride', pickupAddress: '100 King St W', dropoffAddress: 'the airport' },
        reply: ['Got it — a *ride* from *100 King St W* to *the airport*.', 'Which terminal at Pearson?'],
        stage: 'awaiting_landmark',
        saved: { pendingLandmark: { field: 'dropoff', landmarkId: 'pearson' } },
      },
      {
        say: '1',
        reply: ['📍 Drop-off set to *Terminal 1*', PAX_PROMPT],
        stage: 'awaiting_pax',
        saved: { dropoffAddress: 'Terminal 1', dropoffLat: TERMINAL_1.lat, pendingLandmark: undefined },
      },
    ],
  },

  {
    name: 'new customer: a landmark in the first message is asked after their name',
    world: {},
    steps: [
      {
        say: 'pick me up at union station',
        claude: { pickupAddress: 'Union Station' },
        reply: ['Got it — pickup at *Union Station*.', "what's your name?"],
        stage: 'awaiting_name',
        saved: { pickupAddress: 'Union Station', pendingLandmark: { field: 'pickup', landmarkId: 'union_station' } },
      },
      {
        say: 'Sam',
        reply: ['Nice to meet you, *Sam*!', 'Which entrance at Union Station?'],
        stage: 'awaiting_landmark',
        customerName: 'Sam',
      },
      {
        say: '2',
        reply: ['📍 Pickup set to *Bay St entrance*', SERVICE_MENU],
        stage: 'awaiting_service',
        saved: { pickupAddress: UNION_BAY_ST.label, pickupLat: UNION_BAY_ST.lat, pendingLandmark: undefined },
      },
    ],
  },

  {
    name: 'everything in the first message: the booking is quoted straight away',
    world: { customerName: 'Ana' },
    steps: [
      {
        say: 'ride from 123 Queen St W to 456 Bloor St W, 2 of us, cash',
        claude: { serviceType: 'ride', pickupAddress: '123 Queen St W', dropoffAddress: '456 Bloor St W', passengerCount: 2, paymentMethod: 'cash' },
        reply: ['Ana', "Here's what I've got: *ride* from *123 Queen St W* to *456 Bloor St W*, 2 passengers", RIDE_FARE_RANGE, /^(?![\s\S]*Got it —)/],
        stage: 'awaiting_confirm',
        saved: { fareResult: expectFare(25.086) },
      },
      {
        say: 'yes',
        reply: ['✅ Booking *#1* submitted!'],
        stage: 'confirmed',
        booking: { serviceType: 'ride', passengerCount: 2, paymentMethod: 'cash' },
      },
    ],
  },

  {
    name: 'everything in the first message but the route fails: the quote is retried on yes',
    world: { customerName: 'Ana', noRoute: true },
    steps: [
      {
        say: 'ride from 123 Queen St W to 456 Bloor St W, just me, cash',
        claude: { serviceType: 'ride', pickupAddress: '123 Queen St W', dropoffAddress: '456 Bloor St W', passengerCount: 1, paymentMethod: 'cash' },
        reply: ["couldn't calculate the route", 'Reply *yes* to retry'],
        stage: 'awaiting_confirm',
        saved: { pickupAddress: '123 Queen St W', dropoffAddress: '456 Bloor St W', fareResult: undefined },
      },
      {
        say: 'yes',
        reply: ["couldn't calculate the route"],
        stage: 'awaiting_confirm',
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
    name: 'at confirmation, "no" with a change is a change, and "no thanks" cancels',
    world: { customerName: 'Ana', conversation: RIDE_AWAITING_CONFIRM },
    steps: [
      {
        say: 'no, the pickup is 10 Bay St',
        claude: { pickupAddress: '10 Bay St' },
        reply: ['from *10 Bay St* to *456 Bloor St W*', RIDE_FARE_RANGE],
        stage: 'awaiting_confirm',
        saved: { pickupAddress: '10 Bay St' },
      },
      {
        say: 'No thanks!',
        reply: ['Booking cancelled.'],
        stage: 'idle',
      },
    ],
  },

  {
    name: 'at confirmation, a pickup changed to a landmark asks which spot, then re-prices',
    world: { customerName: 'Ana', conversation: RIDE_AWAITING_CONFIRM },
    steps: [
      {
        say: 'actually, pick me up at the airport',
        claude: { pickupAddress: 'the airport', confirmationIntent: 'correction' },
        reply: ['Which terminal at Pearson?'],
        stage: 'awaiting_landmark',
        saved: { pendingLandmark: { field: 'pickup', landmarkId: 'pearson' }, fareResult: undefined },
      },
      {
        say: '1',
        reply: ['📍 Pickup set to *Terminal 1*', 'from *Terminal 1* to *456 Bloor St W*', RIDE_FARE_RANGE],
        stage: 'awaiting_confirm',
        saved: { pickupAddress: 'Terminal 1', pickupLat: TERMINAL_1.lat, pickupLng: TERMINAL_1.lng, pendingLandmark: undefined },
      },
      {
        say: 'yes',
        reply: ['✅ Booking *#1* submitted!'],
        stage: 'confirmed',
        booking: { pickupAddress: 'Terminal 1', dropoffAddress: '456 Bloor St W' },
      },
    ],
  },

  {
    name: 'at confirmation, a drop-off changed to Union Station asks which entrance',
    world: { customerName: 'Ana', conversation: RIDE_AWAITING_CONFIRM },
    steps: [
      {
        say: 'drop me at Union Station instead',
        claude: { dropoffAddress: 'Union Station' },
        reply: [LANDMARKS.union_station.prompt],
        stage: 'awaiting_landmark',
        saved: { pendingLandmark: { field: 'dropoff', landmarkId: 'union_station' }, fareResult: undefined },
      },
      {
        say: '2',
        reply: [`📍 Drop-off set to *${UNION_BAY_ST.label}*`, `to *${UNION_BAY_ST.label}*`, RIDE_FARE_RANGE],
        stage: 'awaiting_confirm',
        saved: { dropoffAddress: UNION_BAY_ST.label, dropoffLat: UNION_BAY_ST.lat, dropoffLng: UNION_BAY_ST.lng },
      },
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
        saved: { dropoffAddress: 'Terminal 1', dropoffLat: TERMINAL_1.lat, dropoffLng: TERMINAL_1.lng },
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
    name: 'every detail in one message, then the terminal: the booking is quoted',
    world: { customerName: 'Ana', conversation: { stage: 'awaiting_service' } },
    steps: [
      {
        say: 'ride from 100 King St W to the airport, 2 of us, paying cash',
        claude: { serviceType: 'ride', pickupAddress: '100 King St W', dropoffAddress: 'the airport', passengerCount: 2, paymentMethod: 'cash' },
        reply: ['Which terminal at Pearson?'],
        stage: 'awaiting_landmark',
      },
      {
        say: '1',
        reply: ['📍 Drop-off set to *Terminal 1*', 'from *100 King St W* to *Terminal 1*', RIDE_FARE_RANGE],
        stage: 'awaiting_confirm',
        saved: { dropoffLat: TERMINAL_1.lat, dropoffLng: TERMINAL_1.lng, fareResult: expectFare(25.086) },
      },
    ],
  },

  {
    name: 'Union Station: the customer picks an entrance',
    world: { customerName: 'Ana', conversation: { stage: 'awaiting_service' } },
    steps: [
      {
        say: 'pick me up at union station',
        claude: { pickupAddress: 'Union Station' },
        reply: ['Which entrance at Union Station?'],
        stage: 'awaiting_landmark',
        saved: { pendingLandmark: { field: 'pickup', landmarkId: 'union_station' } },
      },
      {
        say: '2',
        reply: ['📍 Pickup set to *Bay St entrance*', SERVICE_MENU],
        stage: 'awaiting_service',
        saved: { pickupAddress: UNION_BAY_ST.label, pickupLat: UNION_BAY_ST.lat, pickupLng: UNION_BAY_ST.lng, pendingLandmark: undefined },
      },
    ],
  },

  {
    name: 'airport pickup chosen before the service',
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
        reply: ['📍 Pickup set to *Terminal 1*', SERVICE_MENU],
        stage: 'awaiting_service',
        saved: { pickupAddress: 'Terminal 1', pickupLat: TERMINAL_1.lat, pickupLng: TERMINAL_1.lng, pendingLandmark: undefined },
      },
      {
        say: 'a ride please',
        claude: { serviceType: 'ride' },
        reply: [DROPOFF_PROMPT],
        stage: 'awaiting_dropoff',
        saved: { serviceType: 'ride', pickupLat: TERMINAL_1.lat, pickupLng: TERMINAL_1.lng },
      },
    ],
  },

  {
    name: 'switching from ride to package at payment',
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
        reply: [PKG_SIZE_PROMPT],
        stage: 'awaiting_pkg_size',
        saved: { serviceType: 'package', pickupAddress: '123 Queen St W', dropoffAddress: '456 Bloor St W' },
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
        saved: { pickupAddress: 'Pinned 43.6532, -79.3832', pickupLat: GTA_PIN.lat, pickupLng: GTA_PIN.lng },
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
    name: 'an address that cannot be geocoded is asked for again',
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
        reply: ["couldn't find *Nowhere Lane*", DROPOFF_PROMPT],
        stage: 'awaiting_dropoff',
        saved: { paymentMethod: 'cash', pickupAddress: '123 Queen St W', dropoffAddress: undefined, fareResult: undefined },
      },
      {
        say: 'the drop-off is 456 Bloor St W',
        claude: { dropoffAddress: '456 Bloor St W' },
        reply: ['from *123 Queen St W* to *456 Bloor St W*', 'paying cash', RIDE_FARE_RANGE],
        stage: 'awaiting_confirm',
        saved: { dropoffAddress: '456 Bloor St W', paymentMethod: 'cash' },
      },
    ],
  },

  {
    name: 'route lookup fails: the answer is kept and the quote retried',
    world: {
      customerName: 'Ana',
      noRoute: true,
      conversation: {
        stage: 'awaiting_payment',
        serviceType: 'ride',
        pickupAddress: '123 Queen St W',
        dropoffAddress: '456 Bloor St W',
        passengerCount: 1,
      },
    },
    steps: [
      {
        say: 'cash',
        claude: { paymentMethod: 'cash' },
        reply: ["couldn't calculate the route"],
        stage: 'awaiting_payment',
        saved: { paymentMethod: 'cash', fareResult: undefined },
      },
    ],
  },

  {
    name: 'a change at confirmation re-prices the booking',
    world: { customerName: 'Ana', conversation: RIDE_AWAITING_CONFIRM },
    steps: [
      {
        say: 'drop-off is 200 Front St W actually',
        claude: { dropoffAddress: '200 Front St W' },
        reply: ['to *200 Front St W*', RIDE_FARE_RANGE, 'Does that look right?'],
        stage: 'awaiting_confirm',
        saved: { dropoffAddress: '200 Front St W' },
      },
      {
        say: 'change the drop-off to 10 Bay St',
        claude: { dropoffAddress: '10 Bay St', confirmationIntent: 'correction' },
        reply: ['to *10 Bay St*', 'Does that look right?'],
        stage: 'awaiting_confirm',
        saved: { dropoffAddress: '10 Bay St' },
      },
      {
        say: 'I want to change something',
        claude: { confirmationIntent: 'correction' },
        reply: ['What would you like to change?'],
        stage: 'awaiting_confirm',
        saved: { dropoffAddress: '10 Bay St' },
      },
      {
        say: 'yes please',
        reply: ['✅ Booking *#1* submitted!'],
        stage: 'confirmed',
        booking: { dropoffAddress: '10 Bay St' },
      },
    ],
  },

  {
    name: 'addresses containing confirm/cancel words are read as addresses',
    world: { customerName: 'Ana', conversation: { stage: 'awaiting_dropoff', serviceType: 'ride', pickupAddress: '123 Queen St W' } },
    steps: [
      {
        say: 'Brookfield Place',
        claude: { dropoffAddress: 'Brookfield Place' },
        reply: [PAX_PROMPT],
        stage: 'awaiting_pax',
        saved: { dropoffAddress: 'Brookfield Place' },
      },
      {
        say: 'sorry, North York Centre',
        claude: { dropoffAddress: 'North York Centre' },
        reply: [PAX_PROMPT],
        stage: 'awaiting_pax',
        saved: { dropoffAddress: 'North York Centre' },
      },
      {
        say: 'Oakville GO station',
        claude: { dropoffAddress: 'Oakville GO station' },
        reply: [PAX_PROMPT],
        stage: 'awaiting_pax',
        saved: { dropoffAddress: 'Oakville GO station', pendingLandmark: undefined },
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
