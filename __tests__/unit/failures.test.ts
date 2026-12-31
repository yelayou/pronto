/**
 * Which processing failures QStash may retry (PRO-82).
 */

import { describe, it, expect, vi } from 'vitest'

// conversations.ts loads the Supabase client, which needs env vars; nothing here queries it.
vi.mock('@/lib/supabase/client', () => ({ supabase: {} }))

import { isTransient, canRetry, CommittedWriteError } from '@/lib/webhook/failures'
import { HttpError } from '@/lib/retry'
import { ConversationVersionError } from '@/lib/supabase/conversations'
import { InvalidTransitionError } from '@/lib/customer/stateMachine'

/** What the data layer throws: our message, with the Supabase error as the cause. */
function supabaseFailure(error: object): Error {
  return new Error('Failed to fetch conversation', { cause: error })
}

/** Twilio's RestException is an Error with the HTTP status. */
function twilioError(status: number): Error {
  return Object.assign(new Error('Twilio said no'), { status })
}

describe('isTransient', () => {
  it.each([
    ['fetch() network failure', new TypeError('fetch failed')],
    ['AbortSignal.timeout()', new DOMException('timed out', 'TimeoutError')],
    ['Google 503', new HttpError(503, 'Google Maps responded 503')],
    ['Twilio 500', twilioError(500)],
    ['Twilio 429 (rate limited)', twilioError(429)],
    ['Node socket reset', Object.assign(new Error('socket hang up'), { code: 'ECONNRESET' })],
    ['undici socket error', Object.assign(new Error('other side closed'), { code: 'UND_ERR_SOCKET' })],
    ['Supabase request never answered', supabaseFailure({ message: 'TypeError: fetch failed', details: '', hint: '', code: '' })],
    ['Supabase non-JSON reply (502 page)', supabaseFailure({ message: '<html>Bad gateway</html>' })],
    ['PostgREST cannot reach the database', supabaseFailure({ message: 'connect failed', code: 'PGRST000' })],
    ['PostgREST pool timeout', supabaseFailure({ message: 'timed out', code: 'PGRST003' })],
    ['Postgres connection failure', supabaseFailure({ message: 'connection failure', code: '08006' })],
    ['Postgres too many connections', supabaseFailure({ message: 'too many connections', code: '53300' })],
    ['Postgres shutting down', supabaseFailure({ message: 'admin shutdown', code: '57P01' })],
    ['Postgres statement timeout', supabaseFailure({ message: 'canceling statement', code: '57014' })],
    ['Postgres deadlock', supabaseFailure({ message: 'deadlock detected', code: '40P01' })],
  ])('%s → temporary', (_label, err) => {
    expect(isTransient(err)).toBe(true)
  })

  it.each([
    ['a plain bug', new Error('undefined is not a function')],
    ['invalid stage transition', new InvalidTransitionError('awaiting_pax', 'idle')],
    ['concurrent conversation write', new ConversationVersionError('+14165550100')],
    ['Google 400', new HttpError(400, 'Google Maps responded 400')],
    ['Twilio 400 (bad number)', twilioError(400)],
    ['Supabase unique violation', supabaseFailure({ message: 'duplicate key', code: '23505' })],
    ['Supabase permission denied', supabaseFailure({ message: 'permission denied', code: '42501' })],
    ['PostgREST bad request', supabaseFailure({ message: 'no rows', code: 'PGRST116' })],
    ['a string', 'boom'],
    ['null', null],
  ])('%s → permanent', (_label, err) => {
    expect(isTransient(err)).toBe(false)
  })

  it('follows a chain of causes', () => {
    const deep = new Error('outer', { cause: new Error('middle', { cause: new TypeError('fetch failed') }) })
    expect(isTransient(deep)).toBe(true)
  })
})

describe('canRetry', () => {
  it('allows a temporary failure', () => {
    expect(canRetry(new TypeError('fetch failed'))).toBe(true)
  })

  it('never retries after a write a second run would repeat, even if the cause was temporary', () => {
    expect(canRetry(new CommittedWriteError('booking created', new TypeError('fetch failed')))).toBe(false)
  })

  it('does not retry a permanent failure', () => {
    expect(canRetry(new Error('bug'))).toBe(false)
  })
})
