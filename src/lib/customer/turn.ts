/**
 * Conversation turn (PRO-77) — decides what Pronto does with one customer
 * message: the next conversation state, the replies, and any side effects.
 *
 * decideTurn() owns every customer-flow rule: stage progression, the
 * transition guard, landmark disambiguation, location pins, the fare quote,
 * confirmation, session expiry and greetings. It never touches Supabase or
 * Twilio. Lookups it needs mid-turn (Claude extraction, geocoding, routing)
 * are passed in as `resolvers`; persistence and messaging are returned as
 * data for the shell (handler.ts) to carry out.
 *
 * See CONTEXT.md → "Conversation turn".
 */

import type {
  ConversationStage,
  ConversationState,
  FareResult,
  FieldDelta,
  PackageSize,
  PaymentMethod,
  PendingLandmark,
  RouteResult,
  ServiceType,
} from '@/types'
import { validateGTALocation } from '@/lib/geofence/gta'
import { calculateFare, formatFareForCustomer } from '@/lib/fare/calculator'
import { buildGreeting } from '@/lib/customer/greetings'
import { fareTimeOfDay } from '@/lib/time/toronto'
import { LANDMARKS, getLandmarkOption } from '@/lib/landmarks'
import { assertValidTransition, InvalidTransitionError } from '@/lib/customer/stateMachine'
import { logger, maskPhone } from '@/lib/logger'

// ─── Interface ────────────────────────────────────────────────────────────────

export type { FieldDelta }

export interface LatLng {
  lat: number
  lng: number
}

/** Lookups a turn may need. Production: Claude + Google Maps. Tests: fakes. */
export interface TurnResolvers {
  extractFields(text: string, conversation: ConversationState, customerName?: string): Promise<FieldDelta>
  geocode(address: string): Promise<LatLng | null>
  reverseGeocode(lat: number, lng: number): Promise<string>
  route(from: LatLng, to: LatLng): Promise<RouteResult | null>
}

export interface TurnContext {
  /** Customer phone, without the whatsapp: prefix. */
  phone: string
  /** Stored conversation, or null if none. */
  conversation: ConversationState | null
  customer: { name?: string }
  dispatcherOnDuty: boolean
}

export type TurnInput =
  | { kind: 'text'; body: string }
  | { kind: 'pin'; lat: number; lng: number }

/** What to do with the stored conversation. */
export type ConversationOutcome =
  | { kind: 'keep' }
  | { kind: 'save'; state: Omit<ConversationState, 'updatedAt'> }
  | { kind: 'reset' }

export type BookingDraft = Omit<ConversationState, 'updatedAt'> & { fareResult: FareResult }

export type TurnEffect =
  | { kind: 'saveCustomerName'; name: string }
  /**
   * Create the booking, then save the conversation, then notify the
   * dispatcher. The shell adds the reply (it needs the queue number):
   * see bookingSubmittedReply().
   */
  | { kind: 'submitBooking'; booking: BookingDraft }

export interface TurnResult {
  conversation: ConversationOutcome
  replies: string[]
  effects: TurnEffect[]
}

// ─── Entry point ──────────────────────────────────────────────────────────────

export async function decideTurn(
  ctx: TurnContext,
  input: TurnInput,
  now: Date,
  resolvers: TurnResolvers
): Promise<TurnResult> {
  if (!ctx.dispatcherOnDuty) return keep(offDutyMessage())

  let convo = ctx.conversation
  if (convo && isExpired(convo, now)) {
    logger.info('Conversation expired — starting fresh', { phone: maskPhone(ctx.phone) })
    convo = null
  }

  try {
    if (!convo || convo.stage === 'idle') return freshStart(ctx, now)

    // `return await`, not `return`: the catch below only sees errors from awaited promises.
    const turn: Turn = { ctx, convo, input, now, resolvers }
    switch (convo.stage) {
      case 'awaiting_name':
        return nameCollection(turn)
      case 'confirmed':
        return keep(`Your booking is confirmed and waiting for the driver. We'll message you as soon as it's accepted! 🙏`)
      case 'awaiting_confirm':
        return await confirmation(turn)
      case 'awaiting_landmark':
        if (convo.pendingLandmark) return await landmarkResolution(turn, convo.pendingLandmark)
        return await fieldCollection(turn)
      default:
        return await fieldCollection(turn)
    }
  } catch (err) {
    if (err instanceof InvalidTransitionError && convo) {
      // Keep everything the customer has told us and ask the current question again.
      logger.error('Invalid stage transition — keeping state', { phone: maskPhone(ctx.phone) }, err)
      return keep(currentPrompt(convo))
    }
    throw err
  }
}

/** The customer's reply after the shell has created the booking. */
export function bookingSubmittedReply(queueNumber: number, fareResult: FareResult): string {
  return (
    `✅ Booking *#${queueNumber}* submitted!\n\n` +
    `We're connecting you with a driver. You'll get a message as soon as it's confirmed.\n\n` +
    `_Estimated: ${formatFareForCustomer(fareResult)}_`
  )
}

// ─── Stage logic ──────────────────────────────────────────────────────────────

interface Turn {
  ctx: TurnContext
  convo: ConversationState
  input: TurnInput
  now: Date
  resolvers: TurnResolvers
}

type Draft = Omit<ConversationState, 'updatedAt'>

function freshStart(ctx: TurnContext, now: Date): TurnResult {
  if (!ctx.customer.name) {
    assertValidTransition('idle', 'awaiting_name')
    return save(
      { customerPhone: ctx.phone, stage: 'awaiting_name' },
      `${buildGreeting(undefined, ctx.phone, now)}\n\nBefore we get started, what's your name?`
    )
  }
  assertValidTransition('idle', 'awaiting_service')
  return save(
    { customerPhone: ctx.phone, stage: 'awaiting_service' },
    `${buildGreeting(ctx.customer.name, ctx.phone, now)}\n\n${serviceMenuMessage()}`
  )
}

function nameCollection({ convo, input }: Turn): TurnResult {
  const name = textOf(input).trim()
  if (!name || name.length < 2) return keep(`Sorry, I didn't catch that! What's your name?`)

  assertValidTransition(convo.stage, 'awaiting_service')
  return {
    conversation: { kind: 'save', state: { ...convo, stage: 'awaiting_service' } },
    replies: [
      `Nice to meet you, *${name}*! 🙌\n\n` +
        `We offer fast, on-demand rides and package delivery across the GTA.\n\n` +
        serviceMenuMessage(),
    ],
    effects: [{ kind: 'saveCustomerName', name }],
  }
}

/** The customer is choosing a sub-location for an ambiguous landmark. */
async function landmarkResolution(turn: Turn, pending: PendingLandmark): Promise<TurnResult> {
  const { convo, input, resolvers } = turn

  if (input.kind === 'pin') {
    const address = await resolvers.reverseGeocode(input.lat, input.lng)
    return advance(turn, setPlace(convo, pending.field, address, input))
  }

  const option = getLandmarkOption(pending.landmarkId, parseInt(input.body.trim(), 10) - 1)
  if (!option) {
    const optionCount = LANDMARKS[pending.landmarkId]?.options.length ?? 2
    return keep(`Please reply with a number (1–${optionCount}) to choose a spot, or share your 📍 location pin.`)
  }

  const label = pending.field === 'pickup' ? `📍 Pickup set to *${option.label}*` : `📍 Drop-off set to *${option.label}*`
  return advance(turn, setPlace(convo, pending.field, option.label, option), label)
}

/** Every collection stage: run extraction, merge, and advance as far as possible. */
async function fieldCollection(turn: Turn): Promise<TurnResult> {
  const { ctx, convo, input, resolvers } = turn
  if (input.kind === 'pin') return locationPin(turn, input)

  const delta = await resolvers.extractFields(input.body.trim(), convo, ctx.customer.name)
  const merged = applyDelta(convo, delta)
  return askLandmark(turn, delta, merged) ?? advance(turn, merged)
}

/**
 * An address in this message names a landmark with several spots (Pearson,
 * Union Station): ask which one before going on. Null when there's nothing to ask.
 */
function askLandmark({ convo }: Turn, delta: FieldDelta, merged: Draft): TurnResult | null {
  if (!delta.needsDisambiguation || !delta.disambiguationField || !delta.landmarkId) return null
  const landmark = LANDMARKS[delta.landmarkId]
  if (!landmark) return null

  assertValidTransition(convo.stage, 'awaiting_landmark')
  const pendingLandmark: PendingLandmark = { field: delta.disambiguationField, landmarkId: delta.landmarkId }
  // Any earlier price was for the old address; the pick quotes again.
  return save({ ...merged, stage: 'awaiting_landmark', pendingLandmark, fareResult: undefined }, landmark.prompt)
}

async function locationPin(turn: Turn, pin: LatLng): Promise<TurnResult> {
  const { convo, resolvers } = turn
  const fence = validateGTALocation(pin.lat, pin.lng)
  if (!fence.withinGTA) {
    return keep(
      `${fence.reason} We currently serve Toronto and the surrounding GTA.\n\n` +
        `Please provide an address or share a location pin within the GTA.`
    )
  }

  const address = await resolvers.reverseGeocode(pin.lat, pin.lng)
  const needsPickup = !convo.pickupAddress || convo.stage === 'awaiting_pickup' || convo.stage === 'awaiting_service'
  const merged = setPlace(convo, needsPickup ? 'pickup' : 'dropoff', address, pin)
  return advance(turn, merged, `📍 ${needsPickup ? 'Pickup' : 'Drop-off'}: *${address}*`)
}

/**
 * Move to the next unanswered question, or quote once everything is known.
 * `label` (e.g. "📍 Pickup set to …") is put before the reply.
 */
async function advance(turn: Turn, draft: Draft, label?: string): Promise<TurnResult> {
  const nextStage = computeNextStage(draft)
  let result: TurnResult
  if (nextStage === 'awaiting_confirm') {
    result = await quote(turn, draft)
  } else {
    assertValidTransition(turn.convo.stage, nextStage)
    result = save({ ...draft, stage: nextStage, pendingLandmark: undefined }, nextPromptForStage(nextStage, draft))
  }
  if (label) result.replies[0] = `${label}\n\n${result.replies[0]}`
  return result
}

/** The summary is showing: change it, cancel, confirm, or show it again. */
async function confirmation(turn: Turn): Promise<TurnResult> {
  const { ctx, convo, input, resolvers } = turn
  const delta = await resolvers.extractFields(textOf(input).trim(), convo, ctx.customer.name)

  // Any new value is a change, whatever else the message says ("no, the pickup is 10 Bay St").
  // A landmark needs its spot picked first ("actually, pick me up at Pearson").
  if (changesFields(delta)) {
    const merged = applyDelta(convo, delta)
    return askLandmark(turn, delta, merged) ?? advance(turn, merged)
  }

  if (delta.confirmationIntent === 'cancel') {
    return { conversation: { kind: 'reset' }, replies: [`Booking cancelled. No problem — message us anytime to start a new one! 🙏`], effects: [] }
  }

  if (delta.confirmationIntent === 'confirm') {
    // No price (e.g. the last route lookup failed): quote again rather than book without a fare.
    if (!convo.fareResult) return advance(turn, convo)
    assertValidTransition(convo.stage, 'confirmed')
    return {
      conversation: { kind: 'save', state: { ...convo, stage: 'confirmed' } },
      replies: [],
      effects: [{ kind: 'submitBooking', booking: { ...convo, fareResult: convo.fareResult } }],
    }
  }

  if (delta.confirmationIntent === 'correction') {
    return keep(`No problem! What would you like to change? Just send the new detail, like a different pickup or drop-off address.`)
  }

  return keep(`${buildProseSummary(convo)}\n\nDoes that look right? Just say *yes* to confirm or let me know what to change.`)
}

/** Geocode what's missing, route, price, and show the confirmation summary. */
async function quote(turn: Turn, draft: Draft): Promise<TurnResult> {
  const { resolvers, now } = turn
  let convo = draft
  let pickup = convo.pickupLat && convo.pickupLng ? { lat: convo.pickupLat, lng: convo.pickupLng } : null
  let dropoff = convo.dropoffLat && convo.dropoffLng ? { lat: convo.dropoffLat, lng: convo.dropoffLng } : null

  if (!pickup || !dropoff) {
    let pickupGeo: LatLng | null = null
    let dropoffGeo: LatLng | null = null
    try {
      ;[pickupGeo, dropoffGeo] = await Promise.all([
        !pickup && convo.pickupAddress ? resolvers.geocode(convo.pickupAddress) : Promise.resolve(null),
        !dropoff && convo.dropoffAddress ? resolvers.geocode(convo.dropoffAddress) : Promise.resolve(null),
      ])
    } catch (err) {
      logger.error('Geocoding failed — treating as unresolved', {}, err)
    }
    if (pickupGeo) {
      pickup = pickupGeo
      convo = { ...convo, pickupLat: pickupGeo.lat, pickupLng: pickupGeo.lng }
    }
    if (dropoffGeo) {
      dropoff = dropoffGeo
      convo = { ...convo, dropoffLat: dropoffGeo.lat, dropoffLng: dropoffGeo.lng }
    }
  }

  // An address couldn't be found: keep every other answer, clear that address and ask for it again.
  if (!pickup || !dropoff) {
    const missing = [!pickup && convo.pickupAddress, !dropoff && convo.dropoffAddress].filter(Boolean)
    const cleared: Draft = {
      ...convo,
      ...(!pickup && { pickupAddress: undefined, pickupLat: undefined, pickupLng: undefined }),
      ...(!dropoff && { dropoffAddress: undefined, dropoffLat: undefined, dropoffLng: undefined }),
      fareResult: undefined,
      pendingLandmark: undefined,
    }
    const nextStage = computeNextStage(cleared)
    assertValidTransition(turn.convo.stage, nextStage)
    return save(
      { ...cleared, stage: nextStage },
      `Sorry, I couldn't find *${missing.join('* or *')}* on the map.\n\n${nextPromptForStage(nextStage, cleared)}`
    )
  }

  let route: RouteResult | null = null
  try {
    route = await resolvers.route(pickup, dropoff)
  } catch (err) {
    logger.error('Route lookup failed — returning null route', {}, err)
  }
  if (!route) {
    // Keep the answers (and any coordinates found) at the current stage; "yes" retries the quote.
    assertValidTransition(turn.convo.stage, turn.convo.stage)
    return save(
      { ...convo, stage: turn.convo.stage, fareResult: undefined, pendingLandmark: undefined },
      `Sorry, I couldn't calculate the route right now. Could you confirm your addresses?\n\n` +
          `📍 Pickup: ${convo.pickupAddress}\n📍 Drop-off: ${convo.dropoffAddress}\n\n` +
          `Reply *yes* to retry or type a corrected address.`
    )
  }

  const fareResult = calculateFare({
    distanceKm: route.distanceKm,
    durationMin: route.durationMin,
    serviceType: convo.serviceType!,
    timeOfDay: fareTimeOfDay(now),
    heavyTraffic: route.heavyTraffic,
    packageSize: convo.packageSize,
    fragile: convo.fragile,
  })

  assertValidTransition(turn.convo.stage, 'awaiting_confirm')
  const updated: Draft = { ...convo, stage: 'awaiting_confirm', fareResult, pendingLandmark: undefined }
  return save(updated, `${buildProseSummary(updated)}\n\nDoes that look right? Say *yes* to confirm or let me know what to change.`)
}

// ─── Rules ────────────────────────────────────────────────────────────────────

/** The furthest stage the collected fields allow. */
export function computeNextStage(convo: Partial<Draft>): ConversationStage {
  if (!convo.serviceType) return 'awaiting_service'
  if (!convo.pickupAddress) return 'awaiting_pickup'
  if (!convo.dropoffAddress) return 'awaiting_dropoff'

  if (convo.serviceType === 'ride') {
    if (!convo.passengerCount) return 'awaiting_pax'
  } else {
    if (!convo.packageSize) return 'awaiting_pkg_size'
    if (convo.fragile === undefined) return 'awaiting_recipient'
    if (!convo.recipientName) return 'awaiting_recipient'
  }

  if (!convo.paymentMethod) return 'awaiting_payment'
  return 'awaiting_confirm'
}

function isExpired(convo: ConversationState, now: Date): boolean {
  // A missing expiresAt is treated as valid (legacy rows before PRT-34).
  return !!convo.expiresAt && new Date(convo.expiresAt) < now
}

const DELTA_FIELDS = [
  'serviceType',
  'pickupAddress',
  'dropoffAddress',
  'passengerCount',
  'packageSize',
  'fragile',
  'recipientName',
  'paymentMethod',
] as const

function changesFields(delta: FieldDelta): boolean {
  return DELTA_FIELDS.some((field) => delta[field] !== undefined)
}

function applyDelta(convo: Draft, delta: FieldDelta): Draft {
  // Coordinates belong to an address: clear them only when the address actually changes.
  const newPickup = delta.pickupAddress && delta.pickupAddress !== convo.pickupAddress
  const newDropoff = delta.dropoffAddress && delta.dropoffAddress !== convo.dropoffAddress
  return {
    ...convo,
    ...(delta.serviceType && { serviceType: delta.serviceType }),
    ...(newPickup && { pickupAddress: delta.pickupAddress, pickupLat: undefined, pickupLng: undefined }),
    ...(newDropoff && { dropoffAddress: delta.dropoffAddress, dropoffLat: undefined, dropoffLng: undefined }),
    ...(delta.passengerCount !== undefined && { passengerCount: delta.passengerCount }),
    ...(delta.packageSize && { packageSize: delta.packageSize }),
    ...(delta.fragile !== undefined && { fragile: delta.fragile }),
    ...(delta.recipientName && { recipientName: delta.recipientName }),
    ...(delta.paymentMethod && { paymentMethod: delta.paymentMethod }),
  }
}

function setPlace(convo: Draft, field: 'pickup' | 'dropoff', address: string, at: LatLng): Draft {
  return field === 'pickup'
    ? { ...convo, pickupAddress: address, pickupLat: at.lat, pickupLng: at.lng }
    : { ...convo, dropoffAddress: address, dropoffLat: at.lat, dropoffLng: at.lng }
}

// ─── Replies ──────────────────────────────────────────────────────────────────

/** The question the customer is currently being asked. */
function currentPrompt(convo: ConversationState): string {
  if (convo.stage === 'awaiting_landmark' && convo.pendingLandmark) {
    const landmark = LANDMARKS[convo.pendingLandmark.landmarkId]
    if (landmark) return landmark.prompt
  }
  if (convo.stage === 'awaiting_confirm') {
    return `${buildProseSummary(convo)}\n\nDoes that look right? Just say *yes* to confirm or let me know what to change.`
  }
  return nextPromptForStage(convo.stage, convo)
}

function nextPromptForStage(stage: ConversationStage, convo: Partial<Draft>): string {
  switch (stage) {
    case 'awaiting_service':
      return serviceMenuMessage()
    case 'awaiting_pickup':
      return convo.serviceType === 'ride'
        ? `🚗 Great! What's the *pickup address*? Type an address or share your 📍 location.`
        : `📦 Got it! What's the *pickup address* (where we're collecting from)? Type an address or share your 📍 location.`
    case 'awaiting_dropoff':
      return `📍 Pickup: *${convo.pickupAddress}*\n\nNow, what's the *drop-off address*? Type an address or share your 📍 location.`
    case 'awaiting_pax':
      return `📍 Drop-off: *${convo.dropoffAddress}*\n\nHow many *passengers*? (including yourself)`
    case 'awaiting_pkg_size':
      return (
        `📍 Drop-off: *${convo.dropoffAddress}*\n\n` +
        `What size is the package?\n\n` +
        `1️⃣  *Small* — fits in a backpack\n` +
        `2️⃣  *Large* — needs both hands`
      )
    case 'awaiting_recipient':
      if (convo.fragile === undefined) return `Is the package fragile? _(We'll handle it with extra care, +$3.00)_`
      return `What's the *recipient's name*? (Who should the driver ask for at drop-off?)`
    case 'awaiting_payment':
      return paymentPrompt()
    default:
      return `Got it! Anything else?`
  }
}

/** The single prose confirmation message (PRT-67). */
function buildProseSummary(convo: Partial<Draft>): string {
  const type = convo.serviceType === 'ride' ? 'ride' : 'package delivery'
  const pickup = convo.pickupAddress ?? 'unknown pickup'
  const dropoff = convo.dropoffAddress ?? 'unknown drop-off'

  let details: string
  if (convo.serviceType === 'ride') {
    const pax = convo.passengerCount ?? 1
    details = `${pax} ${pax === 1 ? 'passenger' : 'passengers'}`
  } else {
    const size = convo.packageSize ?? 'small'
    const fragileLabel = convo.fragile ? ', fragile' : ''
    const recipientLabel = convo.recipientName ? ` for *${convo.recipientName}*` : ''
    details = `${size} package${fragileLabel}${recipientLabel}`
  }

  const payment = convo.paymentMethod === 'cash' ? 'cash' : 'Interac e-Transfer'
  const fareStr = convo.fareResult
    ? ` — estimated *$${convo.fareResult.rangeL.toFixed(2)}–$${convo.fareResult.rangeH.toFixed(2)}* (HST included)`
    : ''

  return `Here's what I've got: *${type}* from *${pickup}* to *${dropoff}*, ${details}, paying ${payment}${fareStr}.`
}

function serviceMenuMessage(): string {
  return (
    `What can we help you with today?\n\n` +
    `1️⃣  *Ride* — get picked up ASAP\n` +
    `2️⃣  *Package delivery*\n\n` +
    `Just tell me what you need — no need to reply with a number!`
  )
}

function paymentPrompt(): string {
  return (
    `How would you like to pay?\n\n` +
    `💵  *Cash* — pay the driver directly\n` +
    `📲  *Interac e-Transfer*\n\n` +
    `Just say "cash" or "e-transfer"!`
  )
}

function offDutyMessage(): string {
  return (
    `Hi! Thanks for reaching out to *Pronto* 🙏\n\n` +
    `We're not available right now, but we'll be back soon.\n\n` +
    `Feel free to message us again later — we'd love to help! 🚗`
  )
}

// ─── Helpers ──────────────────────────────────────────────────────────────────

function keep(reply: string): TurnResult {
  return { conversation: { kind: 'keep' }, replies: [reply], effects: [] }
}

function save(state: Draft, reply: string): TurnResult {
  return { conversation: { kind: 'save', state }, replies: [reply], effects: [] }
}

function textOf(input: TurnInput): string {
  return input.kind === 'text' ? input.body : ''
}
