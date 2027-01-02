/**
 * Pronto — Dispatcher message handler
 *
 * Receives a parsed dispatcher command and performs the appropriate action.
 * Returns the reply text to send back to the dispatcher via WhatsApp.
 */

import { parseDispatcherCommand } from './commands'
import { ETRANSFER_LINK } from '@/lib/config'
import { setOnDuty, setOffDuty, setLocation } from '@/lib/supabase/dispatcher'
import { hasFreshLocation, LOCATION_FRESH_MINUTES } from './location'
import {
  getBookingByQueueNumber,
  getActiveBooking,
  getPendingBookings,
  updateBookingStatus,
  logIncident,
  markAllUnnotifiedAsNotified,
  saveStripeSession,
} from '@/lib/supabase/bookings'
import { incrementIncidentCount } from '@/lib/supabase/customers'
import { sendWhatsApp } from '@/lib/twilio/client'
import { resetConversation } from '@/lib/supabase/conversations'
import { createCheckoutLink, expireCheckoutLink } from '@/lib/stripe/client'
import { PAYMENT_LABEL } from '@/lib/paymentLabel'
import { logger } from '@/lib/logger'

const NOSHOW_FEE = 5.00

// ─── Helpers ──────────────────────────────────────────────────────────────────

import type { BookingRecord } from '@/types'

/**
 * Format a list of pending bookings as a numbered WhatsApp-friendly queue summary.
 */
function formatPendingQueue(bookings: BookingRecord[]): string {
  return bookings
    .map((b, i) => {
      const emoji = b.serviceType === 'ride' ? '🚗' : '📦'
      const detail =
        b.serviceType === 'ride'
          ? `${b.passengerCount ?? 1} pax`
          : `${b.packageSize ?? 'small'}${b.fragile ? ' · fragile' : ''}`
      const payment = PAYMENT_LABEL[b.paymentMethod]
      return (
        `${i + 1}️⃣  *#${b.queueNumber}* ${emoji} ${detail}\n` +
        `    📍 ${b.pickupAddress}\n` +
        `       → ${b.dropoffAddress}\n` +
        `    💰 $${b.fare.toFixed(2)} · ${payment}`
      )
    })
    .join('\n\n')
}

/** One line per booking: number, service and route. */
function shortQueue(bookings: BookingRecord[]): string {
  return bookings
    .map((b, i) =>
      `${i + 1}️⃣  *#${b.queueNumber}* — ${b.serviceType === 'ride' ? '🚗' : '📦'} ${b.pickupAddress} → ${b.dropoffAddress}`
    )
    .join('\n')
}

/** The bookings still waiting, after one has been confirmed or declined. */
async function remainingQueue(): Promise<string> {
  const remaining = await getPendingBookings()
  return remaining.length > 0
    ? `\n\n*${remaining.length} booking(s) still pending:*\n` + shortQueue(remaining)
    : `\n\nNo more pending bookings.`
}

/** "#7 (Union Station → Terminal 1)", so the dispatcher sees which one it was. */
function bookingLabel(b: BookingRecord): string {
  return `*#${b.queueNumber}* (${b.pickupAddress} → ${b.dropoffAddress})`
}

async function confirmBooking(booking: BookingRecord): Promise<string> {
  await updateBookingStatus(booking.id, 'confirmed')
  await sendWhatsApp(
    booking.customerPhone,
    `✅ Your booking is confirmed! Your driver is on the way to *${booking.pickupAddress}*.\n\nWe'll notify you when they arrive. 🚗`
  )
  return `✅ Confirmed ${bookingLabel(booking)}. Customer notified.${await remainingQueue()}`
}

async function declineBooking(booking: BookingRecord): Promise<string> {
  await updateBookingStatus(booking.id, 'declined')
  await resetConversation(booking.customerPhone)
  await sendWhatsApp(
    booking.customerPhone,
    `Sorry, we're unable to accept your booking at this time. Please try again in a few minutes. 🙏`
  )
  return `🚫 Declined ${bookingLabel(booking)}. Customer notified.${await remainingQueue()}`
}

const COMMAND_LIST =
  `Valid commands:\nON DUTY (zone optional)\nOFF DUTY\nCONFIRM [#]\nDECLINE [#]\nARRIVED\nCOMPLETE\nNOSHOW\nQUEUE\n\nOr share a 📍 location pin.`

/** What the customer is told to pay when the driver arrives, and a note for the dispatcher. */
async function paymentRequest(booking: BookingRecord): Promise<{ message: string; note: string }> {
  const arrived = `Your driver has arrived!`
  const amount = `*$${booking.fare.toFixed(2)}* (HST included)`
  const sent = `Payment instructions sent to customer.`

  if (booking.paidAt) {
    return { message: `${arrived} You've already paid — you're all set. ✅`, note: `Already paid by card.` }
  }
  if (booking.paymentMethod === 'cash') {
    return { message: `${arrived} Please pay ${amount} in *cash* 💵`, note: sent }
  }

  const etransfer = `${arrived} Please send ${amount} via *Interac e-Transfer* to:\n${ETRANSFER_LINK} 💸`
  if (booking.paymentMethod === 'etransfer') return { message: etransfer, note: sent }

  // Card (PRO-90). If Stripe is down, the customer still needs a way to pay.
  try {
    const { sessionId, url } = await createCheckoutLink(booking)
    await saveStripeSession(booking.id, sessionId)
    return {
      message: `${arrived} Please pay ${amount} by *card* here:\n${url} 💳`,
      note: `Card payment link sent to customer. You'll get a message when they've paid.`,
    }
  } catch (err) {
    logger.error('Card link failed — asking for e-transfer instead', { bookingId: booking.id }, err)
    return { message: etransfer, note: `⚠️ The card link couldn't be created, so the customer was asked to pay by e-transfer.` }
  }
}

const PIN_INVITE = `📍 Share your location pin to see how far each pickup is from you.`

/**
 * A 📍 pin from the duty phone (PRO-108): stored on or off duty, so new
 * booking alerts can show the distance to each pickup.
 */
async function handleLocationPin(pin: { lat: number; lng: number }): Promise<string> {
  const state = await setLocation(pin.lat, pin.lng)
  const reply =
    `📍 Location updated. New booking alerts will show how far each pickup is from here ` +
    `for the next ${LOCATION_FRESH_MINUTES} minutes — share a new pin when you move.`
  return state.dutyStatus === 'on' ? reply : `${reply}\n\nYou're OFF DUTY — send *ON DUTY* to start taking bookings.`
}

/**
 * Handle an inbound message from the dispatcher.
 * @param body      Raw WhatsApp message text
 * @param location  A shared 📍 pin, if the message is one (PRO-108)
 * @returns         Reply text to send back to the dispatcher
 */
export async function handleDispatcherMessage(body: string, location?: { lat: number; lng: number }): Promise<string> {
  if (location) return handleLocationPin(location)

  const command = parseDispatcherCommand(body)

  switch (command.type) {

    // ── Duty status ────────────────────────────────────────────────────────────

    case 'ON_DUTY': {
      const [state, pending] = await Promise.all([
        setOnDuty(command.zone),
        getPendingBookings(),
      ])
      await markAllUnnotifiedAsNotified()
      const where = command.zone ? ` in *${command.zone}*` : ''
      const pinLine = hasFreshLocation(state, new Date())
        ? `📍 Using the location pin you shared. Send a new one when you move.`
        : PIN_INVITE
      const base = `✅ You're ON DUTY${where}. Bot is active — customers can now book.\n\n${pinLine}`
      if (pending.length === 0) return base
      return (
        `${base}\n\n` +
        `⚠️ *${pending.length} booking(s) were waiting while you were off:*\n\n` +
        formatPendingQueue(pending) +
        `\n\nReply *CONFIRM [#]* or *DECLINE [#]* to action them.`
      )
    }

    case 'OFF_DUTY': {
      await setOffDuty()
      return `🔴 You're OFF DUTY. Bot is paused — no new bookings will be accepted. Your location pin has been cleared.`
    }

    // ── Booking lifecycle ──────────────────────────────────────────────────────

    case 'CONFIRM':
    case 'DECLINE': {
      const action = command.type
      let booking: BookingRecord | null
      if (command.queueNumber !== undefined) {
        booking = await getBookingByQueueNumber(command.queueNumber)
        if (!booking) return `❌ Booking *#${command.queueNumber}* not found.`
        if (booking.status !== 'pending') {
          return `⚠️ Booking *#${command.queueNumber}* is already *${booking.status}*.`
        }
      } else {
        // No number (PRO-109): act only when there's exactly one to act on.
        const pending = await getPendingBookings()
        if (pending.length === 0) return `📋 No pending bookings to ${action.toLowerCase()}.`
        if (pending.length > 1) {
          return (
            `📋 *${pending.length} bookings are pending* — which one?\n\n` +
            shortQueue(pending) +
            `\n\nReply *${action} [#]*, e.g. *${action} ${pending[0].queueNumber}*.`
          )
        }
        booking = pending[0]
      }
      return action === 'CONFIRM' ? confirmBooking(booking) : declineBooking(booking)
    }

    case 'ARRIVED': {
      const booking = await getActiveBooking()
      if (!booking) return `❌ No active booking found. Has a booking been confirmed?`

      await updateBookingStatus(booking.id, 'arrived')

      const { message, note } = await paymentRequest(booking)
      await sendWhatsApp(booking.customerPhone, message)

      return `📍 Marked as ARRIVED for booking *${booking.id.slice(0, 8)}*. ${note}`
    }

    case 'COMPLETE': {
      const booking = await getActiveBooking()
      if (!booking) return `❌ No active booking found.`
      if (booking.status !== 'arrived') {
        return `⚠️ Current booking status is *${booking.status}* — send ARRIVED first.`
      }

      await updateBookingStatus(booking.id, 'complete')
      await resetConversation(booking.customerPhone)

      await sendWhatsApp(
        booking.customerPhone,
        `Thank you for riding with Pronto! 🚗 Have a great day. Book again anytime by messaging us here.`
      )

      const unpaid = booking.paymentMethod === 'card' && !booking.paidAt
        ? `\n\n⚠️ No card payment received yet. Please check with the customer.`
        : ''

      return `✅ Booking *#${booking.queueNumber}* marked COMPLETE. Ride closed.${unpaid}`
    }

    case 'NOSHOW': {
      const booking = await getActiveBooking()
      if (!booking) return `❌ No active booking found.`

      await updateBookingStatus(booking.id, 'noshow')
      await logIncident(booking.customerPhone, booking.id, 'noshow', NOSHOW_FEE)
      await incrementIncidentCount(booking.customerPhone)
      await resetConversation(booking.customerPhone)

      // Close the card link: it charges the full fare for a trip that didn't happen.
      if (booking.stripeSessionId && !booking.paidAt) {
        try {
          await expireCheckoutLink(booking.stripeSessionId)
        } catch (err) {
          logger.error('Failed to close card link after no-show', { bookingId: booking.id }, err)
        }
      }

      await sendWhatsApp(
        booking.customerPhone,
        `We noticed you weren't at the pickup location. A *$${NOSHOW_FEE.toFixed(2)} no-show fee* has been applied to your account.\n\nPlease settle via e-Transfer to: ${ETRANSFER_LINK}\n\nIf this was a mistake, reply to this message.`
      )

      return `⚠️ NOSHOW logged for booking *${booking.id.slice(0, 8)}*. $${NOSHOW_FEE.toFixed(2)} fee notice sent to customer.`
    }

    // ── Queue ─────────────────────────────────────────────────────────────────

    case 'QUEUE': {
      const pending = await getPendingBookings()
      await markAllUnnotifiedAsNotified()
      if (pending.length === 0) return `📋 No pending bookings.`
      return (
        `📋 *${pending.length} pending booking(s):*\n\n` +
        formatPendingQueue(pending) +
        `\n\nReply *CONFIRM [#]* or *DECLINE [#]* to action them.`
      )
    }

    // ── Fallback ───────────────────────────────────────────────────────────────

    case 'UNKNOWN':
    default:
      if (command.suggestion) {
        return `❓ Did you mean *${command.suggestion}*?\n\nSend *${command.suggestion}* to do that.`
      }
      return `❓ Unrecognised command: "${command.raw}"\n\n${COMMAND_LIST}`
  }
}
