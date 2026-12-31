import { NextRequest, NextResponse } from 'next/server'
import { verifyQStashSignature, QSTASH_RETRIES } from '@/lib/qstash/client'
import { processWebhookPayload } from '@/lib/webhook/processor'
import { RetryableFailure } from '@/lib/webhook/failures'
import { logger } from '@/lib/logger'

/**
 * POST /api/worker
 *
 * Receives async webhook jobs delivered by Upstash QStash.
 * This route does the heavy lifting that used to happen inline in /api/webhook —
 * geocoding, route calculation, Supabase reads/writes, and Twilio replies.
 *
 * Security: QStash signs every delivery with a JWT. We verify it before processing.
 *
 * Retry behaviour (PRO-82):
 *   - Return 503 when the processor throws RetryableFailure: a temporary
 *     failure before anything was written. QStash delivers the job again,
 *     up to QSTASH_RETRIES times.
 *   - Return 200 for everything else, including permanent failures and bad
 *     payloads, so QStash doesn't retry them.
 *
 * PRT-36: async webhook processing via QStash
 */
export async function POST(request: NextRequest) {
  // ── Verify QStash signature ──────────────────────────────────────────────────
  const signature = request.headers.get('upstash-signature') ?? ''
  const rawBody = await request.text()

  const isValid = await verifyQStashSignature(signature, rawBody)
  if (!isValid) {
    logger.warn('Invalid QStash signature — request rejected')
    return new NextResponse('Forbidden', { status: 403 })
  }

  // ── Process the job ──────────────────────────────────────────────────────────
  const retried = Math.max(0, parseInt(request.headers.get('upstash-retried') ?? '0', 10) || 0)
  try {
    const params = JSON.parse(rawBody)
    await processWebhookPayload(params, { retried, final: retried >= QSTASH_RETRIES })
  } catch (err) {
    if (err instanceof RetryableFailure) {
      return new NextResponse('Retry later', { status: 503 })
    }
    // Log but return 200 — we don't want QStash to retry malformed payloads
    // or errors that are unlikely to resolve on retry (e.g. bad Twilio sends).
    logger.error('Error processing job', {}, err)
  }

  return new NextResponse('OK', { status: 200 })
}
