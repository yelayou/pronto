/**
 * Field extraction — a language model reads one customer message and returns
 * what it changed (PRT-63, reworked in PRO-80).
 *
 * The model is a parser, not an agent: it never chooses the stage or the reply.
 * decideTurn (turn.ts) merges the result into the conversation.
 *
 * The model is set by INTENT_MODEL as "provider:model" (PRO-102), e.g.
 * "google:gemini-3.5-flash-lite". Default: Claude Haiku.
 */

import { generateText, jsonSchema, tool, type LanguageModel } from 'ai'
import { createAnthropic } from '@ai-sdk/anthropic'
import { createGoogleGenerativeAI } from '@ai-sdk/google'
import type { ConversationState, FieldDelta } from '@/types'
import { findLandmark } from '@/lib/landmarks'
import { logger } from '@/lib/logger'

// ─── Model selection ──────────────────────────────────────────────────────────

export const DEFAULT_INTENT_MODEL = 'anthropic:claude-haiku-4-5-20251001'

const PROVIDERS = {
  anthropic: { keyVar: 'ANTHROPIC_API_KEY', create: (apiKey: string) => createAnthropic({ apiKey }) },
  google: { keyVar: 'GOOGLE_GENERATIVE_AI_API_KEY', create: (apiKey: string) => createGoogleGenerativeAI({ apiKey }) },
} as const

/**
 * Turn "provider:model" into a model. Throws on an unknown provider, a missing
 * model name, or a missing API key, so misconfiguration fails at startup.
 */
export function resolveIntentModel(spec: string, env: Record<string, string | undefined> = process.env): LanguageModel {
  const sep = spec.indexOf(':')
  const providerName = sep > 0 ? spec.slice(0, sep) : ''
  const modelId = sep > 0 ? spec.slice(sep + 1).trim() : ''
  if (!(providerName in PROVIDERS) || !modelId) {
    throw new Error(`INTENT_MODEL must be "anthropic:<model>" or "google:<model>", got "${spec}"`)
  }
  const provider = PROVIDERS[providerName as keyof typeof PROVIDERS]
  const apiKey = env[provider.keyVar]
  if (!apiKey) throw new Error(`${provider.keyVar} is required for INTENT_MODEL "${spec}"`)
  return provider.create(apiKey)(modelId)
}

const INTENT_MODEL = process.env.INTENT_MODEL?.trim() || DEFAULT_INTENT_MODEL

// `next build` loads this module to collect page data. The staging build runs
// in GitHub Actions after `vercel pull`, which only sees a placeholder for
// Sensitive variables, so the model is resolved at runtime instead (PRO-104).
// At runtime it is still resolved on module load, so misconfiguration fails on
// startup.
const IS_NEXT_BUILD = process.env.NEXT_PHASE === 'phase-production-build'
let model: LanguageModel | undefined = IS_NEXT_BUILD ? undefined : resolveIntentModel(INTENT_MODEL)
const getModel = () => (model ??= resolveIntentModel(INTENT_MODEL))

// ─── Tool schema ──────────────────────────────────────────────────────────────

const TOOL_NAME = 'extract_booking_fields'

// No validate function: the SDK passes the model's input through as-is, and
// toDelta() keeps only well-formed fields.
const EXTRACTION_TOOL = tool({
  description:
    'Extract structured booking fields from customer WhatsApp message for Pronto ride/delivery service',
  inputSchema: jsonSchema<Record<string, unknown>>({
    type: 'object',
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
        enum: ['cash', 'etransfer', 'card'],
        description: 'Payment method: cash, e-transfer, or card (credit or debit card, Apple Pay, Google Pay)'
      },
      confirmationIntent: {
        type: 'string',
        enum: ['confirm', 'cancel', 'correction'],
        description:
          'Only when the bot is showing a booking summary: set if the customer confirms it, cancels it, or asks to change something'
      }
    }
  }),
})

// ─── Confirm/cancel shortcut ──────────────────────────────────────────────────
// At confirmation, a message made only of these words is answered without a
// model call. Anything else ("no, the pickup is 10 Bay St") goes to the model.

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
  return null // e.g. "yes cancel it": let the model decide
}

// ─── Parsing the model's output ──────────────────────────────────────────────────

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
    paymentMethod: oneOf(raw.paymentMethod, ['cash', 'etransfer', 'card'] as const),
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

/** Read one message and return only what it changed. Returns {} if the model is unavailable. */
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
    const result = await generateText({
      model: getModel(),
      maxOutputTokens: 1024,
      maxRetries: 2,
      tools: { [TOOL_NAME]: EXTRACTION_TOOL },
      toolChoice: { type: 'tool', toolName: TOOL_NAME },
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

    const call = result.toolCalls.find((c) => c.toolName === TOOL_NAME)
    return call ? toDelta(call.input as Record<string, unknown>) : {}
  } catch (error) {
    logger.error('Intent extraction error', { model: INTENT_MODEL }, error)
    return {}
  }
}
