/**
 * Field extraction — Claude reads one customer message and returns what it
 * changed (PRT-63, reworked in PRO-80).
 *
 * Claude is a parser, not an agent: it never chooses the stage or the reply.
 * decideTurn (turn.ts) merges the result into the conversation.
 */

import Anthropic from '@anthropic-ai/sdk'
import type { Tool, ToolUseBlock } from '@anthropic-ai/sdk/resources'
import type { ConversationState, FieldDelta } from '@/types'
import { findLandmark } from '@/lib/landmarks'
import { logger } from '@/lib/logger'

const anthropic = new Anthropic({ apiKey: process.env.ANTHROPIC_API_KEY })

// ─── Tool schema for Claude tool_use ──────────────────────────────────────────

const EXTRACTION_TOOL: Tool = {
  name: 'extract_booking_fields',
  description:
    'Extract structured booking fields from customer WhatsApp message for Pronto ride/delivery service',
  input_schema: {
    type: 'object' as const,
    properties: {
      serviceType: {
        type: 'string',
        enum: ['ride', 'package'],
        description: 'Service type: ride for passengers, package for delivery'
      },
      pickupAddress: {
        type: 'string',
        description: 'Pickup address or location. May be ambiguous (e.g. "airport", "union station")'
      },
      dropoffAddress: {
        type: 'string',
        description: 'Drop-off address or location'
      },
      passengerCount: {
        type: 'integer',
        minimum: 1,
        maximum: 6,
        description: 'Number of passengers (ride only)'
      },
      packageSize: {
        type: 'string',
        enum: ['small', 'large'],
        description: 'Package size (package delivery only)'
      },
      fragile: {
        type: 'boolean',
        description: 'Whether package contains fragile items (package delivery only)'
      },
      recipientName: {
        type: 'string',
        description: 'Recipient name for package delivery'
      },
      paymentMethod: {
        type: 'string',
        enum: ['cash', 'etransfer'],
        description: 'Payment method: cash or e-transfer'
      },
      confirmationIntent: {
        type: 'string',
        enum: ['confirm', 'cancel', 'correction'],
        description:
          'Only when the bot is showing a booking summary: set if the customer confirms it, cancels it, or asks to change something'
      }
    }
  }
}

// ─── Confirm/cancel shortcut ──────────────────────────────────────────────────
// At confirmation, a message made only of these words is answered without a
// Claude call. Anything else ("no, the pickup is 10 Bay St") goes to Claude.

const CONFIRM_WORDS = new Set(['yes', 'yep', 'yeah', 'yup', 'sure', 'confirm', 'confirmed', 'book', 'ok', 'okay', 'perfect', 'correct', 'right'])
const CANCEL_WORDS = new Set(['no', 'nope', 'nah', 'cancel', 'nevermind'])
const FILLER_WORDS = new Set([
  'it', 'please', 'pls', 'thanks', 'thank', 'you', 'looks', 'good', 'great', 'go', 'ahead', 'all', 'that',
  "that's", 'thats', 'is', 'do', 'just', 'never', 'mind', 'the', 'booking', 'ride', 'delivery',
])

function quickConfirmation(message: string): 'confirm' | 'cancel' | null {
  const words = message.toLowerCase().replace(/[^a-z' ]/g, ' ').split(/\s+/).filter(Boolean)
  if (words.length === 0) return null
  const known = (w: string) => CONFIRM_WORDS.has(w) || CANCEL_WORDS.has(w) || FILLER_WORDS.has(w)
  if (!words.every(known)) return null

  const cancels = words.some((w) => CANCEL_WORDS.has(w)) || /\bnever mind\b/.test(words.join(' '))
  const confirms = words.some((w) => CONFIRM_WORDS.has(w))
  if (cancels && !confirms) return 'cancel'
  if (confirms && !cancels) return 'confirm'
  return null // e.g. "yes cancel it": let Claude decide
}

// ─── Parsing Claude's output ──────────────────────────────────────────────────

const oneOf = <T extends string>(value: unknown, allowed: readonly T[]): T | undefined =>
  allowed.includes(value as T) ? (value as T) : undefined
const text = (value: unknown): string | undefined =>
  typeof value === 'string' && value.trim() ? value.trim() : undefined

/** Keep only well-formed fields from the tool input. */
function toDelta(raw: Record<string, unknown>): FieldDelta {
  const delta: FieldDelta = {
    serviceType: oneOf(raw.serviceType, ['ride', 'package'] as const),
    pickupAddress: text(raw.pickupAddress),
    dropoffAddress: text(raw.dropoffAddress),
    passengerCount:
      Number.isInteger(raw.passengerCount) && (raw.passengerCount as number) >= 1 && (raw.passengerCount as number) <= 6
        ? (raw.passengerCount as number)
        : undefined,
    packageSize: oneOf(raw.packageSize, ['small', 'large'] as const),
    fragile: typeof raw.fragile === 'boolean' ? raw.fragile : undefined,
    recipientName: text(raw.recipientName),
    paymentMethod: oneOf(raw.paymentMethod, ['cash', 'etransfer'] as const),
    confirmationIntent: oneOf(raw.confirmationIntent, ['confirm', 'cancel', 'correction'] as const),
  }

  // Flag an ambiguous landmark among the addresses given in this message (pickup first).
  for (const field of ['pickup', 'dropoff'] as const) {
    const address = field === 'pickup' ? delta.pickupAddress : delta.dropoffAddress
    const landmark = address ? findLandmark(address) : null
    if (landmark) {
      Object.assign(delta, { needsDisambiguation: true, disambiguationField: field, landmarkId: landmark.id })
      break
    }
  }

  return Object.fromEntries(Object.entries(delta).filter(([, v]) => v !== undefined)) as FieldDelta
}

// ─── Main extraction function ─────────────────────────────────────────────────

/** Read one message and return only what it changed. Returns {} if Claude is unavailable. */
export async function extractIntent(
  message: string,
  convo: ConversationState,
  customerName?: string
): Promise<FieldDelta> {
  if (convo.stage === 'awaiting_confirm') {
    const quick = quickConfirmation(message)
    if (quick) return { confirmationIntent: quick }
  }

  try {
    const response = await anthropic.messages.create({
      model: 'claude-haiku-4-5-20251001',
      max_tokens: 1024,
      tools: [EXTRACTION_TOOL],
      messages: [
        {
          role: 'user',
          content: `Extract booking information from this Pronto customer message (GTA ride/delivery service).

Current conversation state:
- Current stage: ${convo.stage}
- Service type: ${convo.serviceType || 'not yet selected'}
- Pickup: ${convo.pickupAddress || 'not yet provided'}
- Dropoff: ${convo.dropoffAddress || 'not yet provided'}
- Passengers: ${convo.passengerCount ?? 'not yet provided'}
- Package size: ${convo.packageSize || 'not yet provided'}
- Recipient: ${convo.recipientName || 'not yet provided'}
- Payment: ${convo.paymentMethod || 'not yet selected'}
- Customer name: ${customerName || 'unknown'}

Message: "${message}"

The "Current stage" field tells you what the bot is currently waiting for — use it to interpret short replies like "1", "cash", "yes" in context. Return only the fields this message states or changes. Omit every field it doesn't mention — the current state above is context, not something to repeat.`
        }
      ]
    })

    const toolBlock = response.content.find(
      (block): block is ToolUseBlock => block.type === 'tool_use' && block.name === 'extract_booking_fields'
    )
    return toolBlock ? toDelta(toolBlock.input as Record<string, unknown>) : {}
  } catch (error) {
    logger.error('Intent extraction error', {}, error)
    return {}
  }
}
