import { NextRequest, NextResponse } from 'next/server'
import type Stripe from 'stripe'
import { isCardEnabled, parseStripeEvent } from '@/lib/stripe/client'
import { handleStripeEvent } from '@/lib/stripe/events'
import { logger } from '@/lib/logger'

/**
 * POST /api/stripe
 *
 * Receives Stripe webhooks, the only proof that a card payment went through
 * (PRO-90). The signature is checked against the raw body before anything else.
 *
 * Returns 500 when the payment couldn't be saved, so Stripe delivers it again.
 */
export async function POST(request: NextRequest) {
  if (!isCardEnabled()) return new NextResponse('Not found', { status: 404 })

  const rawBody = await request.text()
  let event: Stripe.Event
  try {
    event = parseStripeEvent(rawBody, request.headers.get('stripe-signature') ?? '')
  } catch {
    logger.warn('Invalid Stripe signature — request rejected')
    return new NextResponse('Invalid signature', { status: 400 })
  }

  try {
    await handleStripeEvent(event)
  } catch (err) {
    logger.error('Error processing Stripe event', { eventId: event.id, type: event.type }, err)
    return new NextResponse('Retry later', { status: 500 })
  }
  return new NextResponse('OK', { status: 200 })
}
