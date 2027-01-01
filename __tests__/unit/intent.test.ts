/**
 * Unit tests for field extraction (PRT-63 / PRT-68 / PRT-69, reworked in PRO-80).
 *
 * extractIntent returns only what the current message changed (a FieldDelta).
 * The AI SDK's generateText is mocked — no real API calls are made.
 */

import { describe, it, expect, vi, beforeEach } from 'vitest'
import type { ConversationState } from '@/types'

const mockCreate = vi.hoisted(() => {
  process.env.ANTHROPIC_API_KEY ??= 'test-key'
  return vi.fn()
})

vi.mock('ai', async (importOriginal) => ({
  ...(await importOriginal<typeof import('ai')>()),
  generateText: mockCreate,
}))

import { extractIntent, resolveIntentModel, DEFAULT_INTENT_MODEL } from '@/lib/customer/intent'

// ─── Fixtures ─────────────────────────────────────────────────────────────────

const collecting: ConversationState = {
  customerPhone: '+14165550001',
  stage: 'awaiting_dropoff',
  serviceType: 'ride',
  pickupAddress: '123 King St W',
  updatedAt: new Date().toISOString(),
}

const atConfirm: ConversationState = {
  ...collecting,
  stage: 'awaiting_confirm',
  dropoffAddress: '456 Queen St E',
  passengerCount: 1,
  paymentMethod: 'cash',
}

function toolResponse(fields: Record<string, unknown>) {
  return { toolCalls: [{ toolName: 'extract_booking_fields', input: fields }] }
}

beforeEach(() => {
  mockCreate.mockReset()
  mockCreate.mockResolvedValue(toolResponse({}))
})

// ─── Confirm/cancel shortcut ──────────────────────────────────────────────────

describe('extractIntent — confirm/cancel shortcut at confirmation', () => {
  it.each(['yes', 'Yes please!', 'yep', 'book it', 'looks perfect', 'ok go ahead', 'confirm'])(
    '"%s" confirms without calling Claude',
    async (message) => {
      expect(await extractIntent(message, atConfirm)).toEqual({ confirmationIntent: 'confirm' })
      expect(mockCreate).not.toHaveBeenCalled()
    }
  )

  it.each(['no', 'No thanks!', 'cancel', 'nevermind', 'never mind', 'nope, cancel it'])(
    '"%s" cancels without calling Claude',
    async (message) => {
      expect(await extractIntent(message, atConfirm)).toEqual({ confirmationIntent: 'cancel' })
      expect(mockCreate).not.toHaveBeenCalled()
    }
  )

  it('sends a confirm/cancel word with anything else to Claude', async () => {
    mockCreate.mockResolvedValue(toolResponse({ pickupAddress: '10 Bay St' }))
    expect(await extractIntent('no, the pickup is 10 Bay St', atConfirm)).toEqual({ pickupAddress: '10 Bay St' })
    expect(mockCreate).toHaveBeenCalledTimes(1)
  })

  it('sends correction words to Claude so the new value is extracted', async () => {
    mockCreate.mockResolvedValue(toolResponse({ dropoffAddress: '789 Bloor St W', confirmationIntent: 'correction' }))
    expect(await extractIntent('change the drop-off to 789 Bloor', atConfirm)).toEqual({
      dropoffAddress: '789 Bloor St W',
      confirmationIntent: 'correction',
    })
  })

  it.each(['yes', 'no', 'Brookfield Place', 'North York Centre'])(
    'never shortcuts outside confirmation ("%s" goes to Claude)',
    async (message) => {
      await extractIntent(message, collecting)
      expect(mockCreate).toHaveBeenCalledTimes(1)
    }
  )
})

// ─── Field extraction ─────────────────────────────────────────────────────────

describe('extractIntent — returns only what the message changed', () => {
  it('returns the extracted fields and nothing from the stored conversation', async () => {
    mockCreate.mockResolvedValue(toolResponse({ dropoffAddress: '789 Bloor St W' }))
    expect(await extractIntent('drop me at 789 Bloor', collecting)).toEqual({ dropoffAddress: '789 Bloor St W' })
  })

  it('extracts every field from one message', async () => {
    mockCreate.mockResolvedValue(
      toolResponse({
        serviceType: 'package',
        pickupAddress: '10 Bay St',
        dropoffAddress: '200 Bloor St W',
        packageSize: 'small',
        fragile: true,
        recipientName: 'James',
        paymentMethod: 'etransfer',
      })
    )
    expect(await extractIntent('package from 10 Bay to 200 Bloor, small, fragile, for James, e-transfer', collecting)).toEqual({
      serviceType: 'package',
      pickupAddress: '10 Bay St',
      dropoffAddress: '200 Bloor St W',
      packageSize: 'small',
      fragile: true,
      recipientName: 'James',
      paymentMethod: 'etransfer',
    })
  })

  it('keeps false and numeric answers', async () => {
    mockCreate.mockResolvedValue(toolResponse({ fragile: false, passengerCount: 2 }))
    expect(await extractIntent("not fragile, 2 of us", collecting)).toEqual({ fragile: false, passengerCount: 2 })
  })

  it('drops values outside the schema', async () => {
    mockCreate.mockResolvedValue(
      toolResponse({ serviceType: 'boat', passengerCount: 0, packageSize: 'huge', paymentMethod: 'bitcoin', pickupAddress: '  ' })
    )
    expect(await extractIntent('a boat for 0 people', collecting)).toEqual({})
  })

  it('passes through a confirmation intent from Claude', async () => {
    mockCreate.mockResolvedValue(toolResponse({ confirmationIntent: 'confirm' }))
    expect(await extractIntent('that all looks right to me, thank you', atConfirm)).toEqual({ confirmationIntent: 'confirm' })
  })
})

// ─── Landmarks ────────────────────────────────────────────────────────────────

describe('extractIntent — landmark disambiguation', () => {
  it.each([
    ['airport', 'pearson'],
    ['Union Station', 'union_station'],
    ['billy bishop airport', 'billy_bishop'],
  ])('flags a new pickup at "%s" as %s', async (address, landmarkId) => {
    mockCreate.mockResolvedValue(toolResponse({ pickupAddress: address }))
    expect(await extractIntent(`from ${address}`, collecting)).toMatchObject({
      needsDisambiguation: true,
      disambiguationField: 'pickup',
      landmarkId,
    })
  })

  it('flags a new drop-off', async () => {
    mockCreate.mockResolvedValue(toolResponse({ dropoffAddress: 'Pearson' }))
    expect(await extractIntent('to pearson', collecting)).toMatchObject({ disambiguationField: 'dropoff', landmarkId: 'pearson' })
  })

  it('only checks addresses given in this message', async () => {
    mockCreate.mockResolvedValue(toolResponse({ passengerCount: 1 }))
    const result = await extractIntent('just me', { ...collecting, pickupAddress: 'the airport' })
    expect(result.needsDisambiguation).toBeUndefined()
  })

  it.each(['456 Queen St E', 'Oakville GO station', '12 Porterfield Rd', 'Airportview Crescent'])(
    'does not flag "%s"',
    async (address) => {
      mockCreate.mockResolvedValue(toolResponse({ dropoffAddress: address }))
      const result = await extractIntent(address, collecting)
      expect(result).toEqual({ dropoffAddress: address })
    }
  )
})

// ─── Errors ───────────────────────────────────────────────────────────────────

describe('extractIntent — errors', () => {
  it('returns no fields when the API call fails', async () => {
    mockCreate.mockRejectedValue(new Error('overloaded'))
    expect(await extractIntent('need a ride please', collecting)).toEqual({})
  })

  it('returns no fields when the response has no tool call', async () => {
    mockCreate.mockResolvedValue({ toolCalls: [] })
    expect(await extractIntent('ride please', collecting)).toEqual({})
  })
})

// ─── Model call and selection (PRO-102) ───────────────────────────────────────

describe('extractIntent — model call', () => {
  it('forces the extraction tool and sends the stage and message', async () => {
    await extractIntent('to the airport', collecting)

    const args = mockCreate.mock.calls[0][0]
    expect(args.toolChoice).toEqual({ type: 'tool', toolName: 'extract_booking_fields' })
    expect(Object.keys(args.tools)).toEqual(['extract_booking_fields'])
    expect(args.messages[0].content).toContain('Current stage: awaiting_dropoff')
    expect(args.messages[0].content).toContain('Message: "to the airport"')
  })
})

describe('resolveIntentModel', () => {
  it('defaults to Claude Haiku', () => {
    expect(DEFAULT_INTENT_MODEL).toBe('anthropic:claude-haiku-4-5-20251001')
  })

  it('builds a Gemini model from google:<model>', () => {
    const model = resolveIntentModel('google:gemini-3.5-flash-lite', { GOOGLE_GENERATIVE_AI_API_KEY: 'k' })
    expect(model).toMatchObject({ provider: expect.stringContaining('google'), modelId: 'gemini-3.5-flash-lite' })
  })

  it('builds a Claude model from anthropic:<model>', () => {
    const model = resolveIntentModel('anthropic:claude-haiku-4-5-20251001', { ANTHROPIC_API_KEY: 'k' })
    expect(model).toMatchObject({ provider: expect.stringContaining('anthropic'), modelId: 'claude-haiku-4-5-20251001' })
  })

  it.each(['gemini-3.5-flash-lite', 'openai:gpt-5', 'google:', ':model'])('rejects "%s"', (spec) => {
    expect(() => resolveIntentModel(spec, { GOOGLE_GENERATIVE_AI_API_KEY: 'k' })).toThrow('INTENT_MODEL must be')
  })

  it("throws when the chosen provider's key is missing", () => {
    expect(() => resolveIntentModel('google:gemini-3.5-flash-lite', { ANTHROPIC_API_KEY: 'k' })).toThrow(
      'GOOGLE_GENERATIVE_AI_API_KEY is required'
    )
  })
})
