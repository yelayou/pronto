/**
 * Pronto — Stripe client (PRO-90)
 *
 * Card payments are optional: they're on when both STRIPE_SECRET_KEY and
 * STRIPE_WEBHOOK_SECRET are set. Setting only one throws at module load,
 * because links without the webhook would take money and never mark it paid.
 */

import Stripe from 'stripe'
import type { BookingRecord } from '@/types'
import { resolveWorkerBaseUrl } from '@/lib/qstash/client'
import { withRetry } from '@/lib/retry'

const secretKey = process.env.STRIPE_SECRET_KEY?.trim()
const webhookSecret = process.env.STRIPE_WEBHOOK_SECRET?.trim()

// Not during `next build`, which may not see Sensitive variables (PRO-104).
if (process.env.NEXT_PHASE !== 'phase-production-build' && !secretKey !== !webhookSecret) {
  throw new Error('Set both STRIPE_SECRET_KEY and STRIPE_WEBHOOK_SECRET to take card payments, or neither')
}

// Retries go through withRetry, so the SDK's own are off.
const stripe = secretKey && webhookSecret ? new Stripe(secretKey, { maxNetworkRetries: 0, timeout: 8_000 }) : null

export function isCardEnabled(): boolean {
  return stripe !== null
}

function requireStripe(): Stripe {
  if (!stripe) throw new Error('Card payments are not configured')
  return stripe
}

function isRetryable(err: unknown): boolean {
  const status = (err as { statusCode?: number } | null)?.statusCode
  return status === undefined || status === 429 || status >= 500
}

/**
 * Create the Stripe Checkout page for a booking's fare. The link works for
 * 24 hours (Stripe's default).
 *
 * The idempotency key makes a repeated ARRIVED return the same page, so a
 * customer can't be given two links and pay twice.
 */
export async function createCheckoutLink(booking: BookingRecord): Promise<{ sessionId: string; url: string }> {
  const client = requireStripe()
  const session = await withRetry(
    () =>
      client.checkout.sessions.create(
        {
          mode: 'payment',
          // Cards, including Apple Pay and Google Pay: these confirm immediately.
          allowed_payment_method_types: ['card'],
          line_items: [
            {
              quantity: 1,
              price_data: {
                currency: 'cad',
                unit_amount: Math.round(booking.fare * 100),
                product_data: {
                  name: `Pronto ${booking.serviceType === 'ride' ? 'ride' : 'package delivery'} #${booking.queueNumber} (HST included)`,
                },
              },
            },
          ],
          metadata: { bookingId: booking.id },
          success_url: `${resolveWorkerBaseUrl()}/paid`,
        },
        { idempotencyKey: `booking-checkout-${booking.id}` }
      ),
    { isRetryable }
  )
  if (!session.url) throw new Error(`Stripe returned no URL for checkout session ${session.id}`)
  return { sessionId: session.id, url: session.url }
}

/** Close an unpaid checkout page so its link can't be paid any more. */
export async function expireCheckoutLink(sessionId: string): Promise<void> {
  const client = requireStripe()
  await withRetry(() => client.checkout.sessions.expire(sessionId), { isRetryable })
}

/** Verify a webhook's signature and parse it. Throws if it isn't from Stripe. */
export function parseStripeEvent(rawBody: string, signature: string): Stripe.Event {
  return requireStripe().webhooks.constructEvent(rawBody, signature, webhookSecret!)
}
