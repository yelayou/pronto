import type Stripe from 'stripe'
import { markBookingPaid } from '@/lib/supabase/bookings'
import { sendWhatsApp } from '@/lib/twilio/client'
import { logger } from '@/lib/logger'

/**
 * Carry out a verified Stripe event (PRO-90). Only a paid checkout that we
 * created for a booking does anything.
 *
 * Throws if the payment couldn't be saved, so Stripe delivers it again. Stripe
 * can also repeat a delivery that worked: markBookingPaid only succeeds once
 * per booking, so the messages are sent once.
 */
export async function handleStripeEvent(event: Stripe.Event): Promise<void> {
  if (event.type !== 'checkout.session.completed') return

  const session = event.data.object
  const bookingId = session.metadata?.bookingId
  if (!bookingId || session.payment_status !== 'paid') return

  const paymentIntentId =
    typeof session.payment_intent === 'string' ? session.payment_intent : (session.payment_intent?.id ?? null)
  const booking = await markBookingPaid(bookingId, paymentIntentId)
  if (!booking) {
    logger.warn('Stripe payment ignored — booking already paid or not found', { bookingId, eventId: event.id })
    return
  }

  const amount = `$${((session.amount_total ?? 0) / 100).toFixed(2)}`
  const results = await Promise.allSettled([
    sendWhatsApp(booking.customerPhone, `✅ Payment received: *${amount}*. Thank you! 🙏`),
    sendWhatsApp(process.env.DISPATCHER_PHONE!, `💳 Booking *#${booking.queueNumber}* paid by card: *${amount}*.`),
  ])
  for (const result of results) {
    // The payment is saved, so a failed message must not make Stripe retry.
    if (result.status === 'rejected') {
      logger.error('Failed to send payment confirmation', { bookingId }, result.reason)
    }
  }
}
