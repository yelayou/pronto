/**
 * Pronto — Webhook payload processor
 *
 * Shared dispatch logic called by both:
 *   POST /api/worker   — async path (QStash-delivered)
 *   POST /api/webhook  — sync fallback (local dev, QSTASH_TOKEN not set)
 *
 * Receives a parsed Twilio form payload, routes to the correct handler,
 * and sends the reply via WhatsApp.
 *
 * Retries (PRO-82): when a customer message fails for a temporary reason
 * before anything was written, and QStash has attempts left, the MessageSid
 * claim is released and RetryableFailure is thrown, so the worker can ask
 * QStash to deliver the message again. Otherwise the customer is told about
 * the outage, as before.
 */

import { handleDispatcherMessage } from '@/lib/dispatcher/handler'
import { handleCustomerMessage } from '@/lib/customer/handler'
import { sendWhatsApp } from '@/lib/twilio/client'
import { deduplicateMessage, releaseMessage } from '@/lib/supabase/idempotency'
import { checkRateLimit } from '@/lib/ratelimit'
import { TwilioWebhookSchema } from '@/lib/validation/schemas'
import { ConversationVersionError } from '@/lib/supabase/conversations'
import { logger, maskPhone } from '@/lib/logger'
import { canRetry, RetryableFailure } from '@/lib/webhook/failures'
import { customerModeMessage, CUSTOMER_VIEW_LABEL } from '@/lib/webhook/customerMode'

/** Which delivery of a message this is. */
export interface DeliveryAttempt {
  /** Earlier deliveries of the same message (QStash's Upstash-Retried). */
  retried: number
  /** No delivery will follow this one, so failures must be handled now. */
  final: boolean
}

/** Inline processing (the webhook route): a single attempt, never retried. */
const SINGLE_ATTEMPT: DeliveryAttempt = { retried: 0, final: true }

/**
 * Process a single inbound WhatsApp message.
 *
 * @param params   Parsed Twilio form fields (From, Body, Latitude, Longitude, …)
 * @param attempt  Which delivery this is; defaults to a single, final attempt.
 * @throws RetryableFailure when QStash should deliver the message again.
 */
export async function processWebhookPayload(
  params: Record<string, string>,
  attempt: DeliveryAttempt = SINGLE_ATTEMPT
): Promise<void> {
  const parsed = TwilioWebhookSchema.safeParse(params)
  if (!parsed.success) {
    logger.warn('Invalid webhook payload — skipping', {
      issues: parsed.error.issues.map(i => i.message),
      phone: maskPhone(params['From'] ?? ''),
    })
    return
  }

  const { From: from, MessageSid: messageSid, Latitude, Longitude } = parsed.data
  let body = parsed.data.Body
  const lat = Latitude ? parseFloat(Latitude) : undefined
  const lng = Longitude ? parseFloat(Longitude) : undefined

  const dispatcherPhone = process.env.DISPATCHER_PHONE
  let isDispatcher =
    from === `whatsapp:${dispatcherPhone}` || from === dispatcherPhone

  // Customer mode (PRO-114): on staging, "c: …" from the duty phone is a
  // customer message from that number. Off unless CUSTOMER_MODE=on and the
  // sandbox sender is in use.
  const asCustomer = isDispatcher ? customerModeMessage(body, lat !== undefined && lng !== undefined) : null
  if (asCustomer !== null) {
    logger.info('Customer mode — handling a duty-phone message as a customer', { phone: maskPhone(from) })
    isDispatcher = false
    body = asCustomer
  }

  // Rate-limit customer messages (PRT-42). Dispatcher is exempt. A retry was
  // already counted on its first delivery.
  if (!isDispatcher && attempt.retried === 0) {
    const { limited, shouldNotify } = await checkRateLimit(from)
    if (limited) {
      if (shouldNotify) {
        await sendWhatsApp(from, 'Please slow down — send one message at a time 🙏')
      }
      logger.info('Rate limit hit', { phone: maskPhone(from) })
      return
    }
  }

  // Deduplicate customer messages using Twilio MessageSid (PRT-33).
  // Dispatcher commands are short, idempotent by nature, and not at risk of
  // creating duplicate bookings — no dedup needed on that path.
  if (!isDispatcher && messageSid) {
    const isDuplicate = await deduplicateMessage(messageSid)
    if (isDuplicate) return
  }

  if (isDispatcher) {
    const reply = await handleDispatcherMessage(body, lat !== undefined && lng !== undefined ? { lat, lng } : undefined)
    await sendWhatsApp(from, reply)
  } else {
    let reply: string | null
    try {
      reply = await handleCustomerMessage(from, body, lat, lng)
    } catch (err) {
      if (err instanceof ConversationVersionError) {
        logger.warn('Concurrent write detected — dropping duplicate message', {
          phone: maskPhone(from),
          error: err.message,
        })
        return
      }
      if (!attempt.final && canRetry(err) && (await releaseClaim(messageSid))) {
        // Nothing was written: QStash will run the message again. No outage
        // message yet, since the retry will probably reply normally.
        logger.warn('Transient failure — leaving the message for QStash to retry', {
          phone: maskPhone(from),
          retried: attempt.retried,
        }, err)
        throw new RetryableFailure(err)
      }
      // Infrastructure failure (DB down, Maps unreachable, etc.) — notify customer
      // so they aren't left waiting in silence, then re-throw for logging upstream.
      logger.error('Unhandled error processing customer message', {
        phone: maskPhone(from),
      }, err)
      try {
        await sendWhatsApp(from, "We're experiencing a brief outage — please try again in a few minutes 🙏")
      } catch {
        // If even the error reply fails, log and move on
      }
      throw err
    }

    // The conversation is already saved, so a failed send isn't retried:
    // running the message again would apply it twice. sendWhatsApp retries itself.
    if (reply) {
      try {
        await sendWhatsApp(from, asCustomer !== null ? `${CUSTOMER_VIEW_LABEL}\n\n${reply}` : reply)
      } catch (err) {
        logger.error('Reply could not be sent — the conversation was already saved', {
          phone: maskPhone(from),
        }, err)
        throw err
      }
    }
  }
}

/**
 * Release the MessageSid claim so the retried delivery isn't dropped as a
 * duplicate. False if that failed, in which case a retry would be dropped
 * anyway and the failure has to be handled now.
 */
async function releaseClaim(messageSid: string): Promise<boolean> {
  try {
    await releaseMessage(messageSid)
    return true
  } catch (err) {
    logger.error('Could not release MessageSid for retry', { messageId: messageSid }, err)
    return false
  }
}
