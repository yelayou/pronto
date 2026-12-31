/**
 * Pronto — customer message shell (PRO-77)
 *
 * Loads what a conversation turn needs, asks decideTurn() (turn.ts) what to
 * do, then carries it out: Supabase writes, the booking, the dispatcher
 * notification. All customer-flow rules live in turn.ts; keep this file to
 * I/O and ordering.
 */

import { getDispatcherState } from '@/lib/supabase/dispatcher'
import { getCustomer, upsertCustomer, updateCustomerName, isRepeatOffender } from '@/lib/supabase/customers'
import {
  getConversationState,
  upsertConversationState,
  resetConversation,
  ConversationVersionError,
} from '@/lib/supabase/conversations'
import { CommittedWriteError } from '@/lib/webhook/failures'
import { submitBooking, getPendingBookings, markDispatcherNotified } from '@/lib/supabase/bookings'
import { geocodeAddress, reverseGeocode, getRoute } from '@/lib/maps/client'
import { sendWhatsApp } from '@/lib/twilio/client'
import { extractIntent } from '@/lib/customer/intent'
import {
  decideTurn,
  bookingSubmittedReply,
  type BookingDraft,
  type TurnInput,
  type TurnResolvers,
} from '@/lib/customer/turn'
import { logger } from '@/lib/logger'

const DISPATCHER_PHONE = process.env.DISPATCHER_PHONE!

/** Production lookups for a conversation turn: Claude and Google Maps. */
const resolvers: TurnResolvers = {
  extractFields: extractIntent,
  geocode: geocodeAddress,
  reverseGeocode,
  route: getRoute,
}

// ─── Entry point ──────────────────────────────────────────────────────────────

/**
 * Handle an inbound message from a customer.
 * @param from  Customer WhatsApp number (e.g. "whatsapp:+14165550123")
 * @param body  Raw message text
 * @param lat   Latitude if customer shared a location pin
 * @param lng   Longitude if customer shared a location pin
 */
export async function handleCustomerMessage(
  from: string,
  body: string,
  lat?: number,
  lng?: number
): Promise<string | null> {
  const phone = normalisePhone(from)
  const input: TurnInput =
    lat !== undefined && lng !== undefined ? { kind: 'pin', lat, lng } : { kind: 'text', body }

  const dispatcher = await getDispatcherState()
  const [customer, conversation] = await Promise.all([upsertCustomer(phone), getConversationState(phone)])

  const turn = await decideTurn(
    { phone, conversation, customer: { name: customer.name }, dispatcherOnDuty: dispatcher?.dutyStatus === 'on' },
    input,
    new Date(),
    resolvers
  )

  const replies = [...turn.replies]

  // 1. A booking confirms the conversation and is created in one transaction
  //    (PRO-79), so a concurrent message can't leave a booking behind an
  //    unconfirmed conversation. That transaction also saves the conversation.
  const submit = turn.effects.find((e) => e.kind === 'submitBooking')
  const booking = submit?.kind === 'submitBooking' ? await submitOnce(phone, submit.booking) : null
  if (booking && submit?.kind === 'submitBooking') {
    replies.push(bookingSubmittedReply(booking.queueNumber, submit.booking.fareResult))
  }

  // 2. Conversation and customer writes.
  const writes: Promise<unknown>[] = []
  if (turn.conversation.kind === 'save' && !booking) writes.push(upsertConversationState(turn.conversation.state))
  if (turn.conversation.kind === 'reset') writes.push(resetConversation(phone))
  for (const effect of turn.effects) {
    if (effect.kind === 'saveCustomerName') writes.push(updateCustomerName(phone, effect.name))
  }
  await Promise.all(writes)

  // 3. Tell the dispatcher. A failure here leaves dispatcherNotified=false for recovery (PRT-45).
  if (booking) {
    try {
      await notifyDispatcher(booking.queueNumber)
      await markDispatcherNotified(booking.id)
    } catch (err) {
      logger.error('Failed to notify dispatcher — booking needs manual recovery', {
        bookingId: booking.id,
        queueNumber: booking.queueNumber,
      }, err)
    }
  }

  return replies.length > 0 ? replies.join('\n\n') : null
}

/**
 * Submit the booking against the conversation version this turn loaded.
 *
 * - The conversation changed since (a concurrent message won):
 *   ConversationVersionError, and nothing was written. The processor drops it.
 * - Any other failure may still have committed (e.g. the response was lost on
 *   the way back), so it's never retried: a second run could book twice (PRO-82).
 */
async function submitOnce(phone: string, draft: BookingDraft) {
  if (draft.version === undefined) {
    throw new Error('Cannot submit a booking for a conversation without a version')
  }
  try {
    return await submitBooking(toBookingInput(phone, draft), draft.version)
  } catch (err) {
    if (err instanceof ConversationVersionError) throw err
    throw new CommittedWriteError('Booking submission failed and may have been saved', err)
  }
}

function toBookingInput(phone: string, b: BookingDraft) {
  return {
    customerPhone: phone,
    serviceType: b.serviceType!,
    pickupAddress: b.pickupAddress!,
    pickupLat: b.pickupLat,
    pickupLng: b.pickupLng,
    dropoffAddress: b.dropoffAddress!,
    dropoffLat: b.dropoffLat,
    dropoffLng: b.dropoffLng,
    fare: b.fareResult.total,
    fareBreakdown: b.fareResult,
    paymentMethod: b.paymentMethod!,
    passengerCount: b.passengerCount,
    packageSize: b.packageSize,
    fragile: b.fragile,
    recipientName: b.recipientName,
    notes: b.notes,
  }
}

// ─── Dispatcher notification ──────────────────────────────────────────────────

async function notifyDispatcher(newQueueNumber: number): Promise<void> {
  const [pending, dispatcher] = await Promise.all([
    getPendingBookings(),
    getDispatcherState(),
  ])

  const newBooking = pending.find(b => b.queueNumber === newQueueNumber)
  const [customer, repeatOffender] = newBooking
    ? await Promise.all([
        getCustomer(newBooking.customerPhone),
        isRepeatOffender(newBooking.customerPhone),
      ])
    : [null, false]

  const lines = pending.map((b, i) => {
    const isNew = b.queueNumber === newQueueNumber
    const emoji = b.serviceType === 'ride' ? '🚗' : '📦'
    const paxOrPkg = b.serviceType === 'ride'
      ? `${b.passengerCount ?? 1} pax`
      : `${b.packageSize ?? 'small'}${b.fragile ? ' · fragile' : ''}`
    const payment = b.paymentMethod === 'cash' ? 'cash' : 'e-transfer'
    const repeatFlag = isNew && repeatOffender ? ' ⚠️ repeat offender' : ''
    const customerLine = isNew && customer?.name ? `\n    👤 ${customer.name}${repeatFlag}` : ''

    let priorityLine = ''
    if (isNew) {
      if (dispatcher?.currentLat && dispatcher?.currentLng && b.pickupLat && b.pickupLng) {
        const km = haversineKm(dispatcher.currentLat, dispatcher.currentLng, b.pickupLat, b.pickupLng)
        priorityLine = `\n    📏 ~${km.toFixed(1)} km from you`
      } else if (dispatcher?.currentZone) {
        priorityLine = `\n    🗺️ Zone: ${dispatcher.currentZone}`
      }
    }

    return (
      `${i + 1}️⃣  *#${b.queueNumber}* ${emoji} ${paxOrPkg}${isNew ? ' 🆕' : ''}` +
      customerLine + priorityLine +
      `\n    📍 ${b.pickupAddress}\n` +
      `       → ${b.dropoffAddress}\n` +
      `    💰 $${b.fare.toFixed(2)} · ${payment}`
    )
  })

  const msg =
    `🔔 New booking request!\n\n` +
    `*Pending queue:*\n\n${lines.join('\n\n')}\n\n` +
    `Reply *CONFIRM [#]* or *DECLINE [#]* — e.g. CONFIRM ${newQueueNumber}`

  await sendWhatsApp(`whatsapp:${DISPATCHER_PHONE}`, msg)
}

// ─── Haversine distance ───────────────────────────────────────────────────────

function haversineKm(lat1: number, lng1: number, lat2: number, lng2: number): number {
  const R = 6371
  const toRad = (deg: number) => deg * Math.PI / 180
  const dLat = toRad(lat2 - lat1)
  const dLng = toRad(lng2 - lng1)
  const a =
    Math.sin(dLat / 2) ** 2 +
    Math.cos(toRad(lat1)) * Math.cos(toRad(lat2)) * Math.sin(dLng / 2) ** 2
  return R * 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a))
}

// ─── Helpers ──────────────────────────────────────────────────────────────────

function normalisePhone(from: string): string {
  return from.startsWith('whatsapp:') ? from.slice('whatsapp:'.length) : from
}
