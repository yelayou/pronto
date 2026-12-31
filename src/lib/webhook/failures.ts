/**
 * Pronto — which processing failures QStash may retry (PRO-82)
 *
 * A retry runs the whole message again, so it is only safe when the failure
 * is temporary (a network blip, a 5xx, a database restart) and nothing that
 * a second run would repeat has been written yet.
 */

/** Thrown by the processor when QStash should deliver the message again. */
export class RetryableFailure extends Error {
  constructor(cause: unknown) {
    super('Transient failure — the message can be retried', { cause })
    this.name = 'RetryableFailure'
  }
}

/**
 * A failure after a write that running the message again would repeat (e.g.
 * the booking exists but the conversation wasn't saved). Never retried.
 */
export class CommittedWriteError extends Error {
  constructor(message: string, cause: unknown) {
    super(message, { cause })
    this.name = 'CommittedWriteError'
  }
}

/** Running the message again could succeed and wouldn't repeat a write. */
export function canRetry(err: unknown): boolean {
  return !(err instanceof CommittedWriteError) && isTransient(err)
}

const NETWORK_CODES = new Set(['ECONNRESET', 'ECONNREFUSED', 'ETIMEDOUT', 'EPIPE', 'EAI_AGAIN', 'ENOTFOUND'])

/**
 * The failure is likely to go away on its own. Follows `cause` chains, so a
 * wrapped Supabase or Twilio error is judged by the original. Anything not
 * recognised as temporary counts as permanent: a wrong "no" only costs a
 * resend, a wrong "yes" processes a message twice.
 */
export function isTransient(err: unknown, depth = 0): boolean {
  if (err == null || typeof err !== 'object' || depth > 5) return false

  // fetch() network failures and AbortSignal.timeout()
  if (err instanceof TypeError) return true
  const name = (err as { name?: unknown }).name
  if (name === 'TimeoutError') return true

  const status = (err as { status?: unknown }).status
  if (typeof status === 'number' && status > 0) return status >= 500 || status === 429

  const code = (err as { code?: unknown }).code
  if (typeof code === 'string' && (NETWORK_CODES.has(code) || code.startsWith('UND_ERR_'))) return true

  if (err instanceof Error) return isTransient(err.cause, depth + 1)

  // A Supabase (PostgREST) error object, kept as the cause by the data layer.
  if (typeof code === 'string') return isTransientPostgrestCode(code)
  // No code but a message: PostgREST got a non-JSON reply, e.g. a 502 page.
  return code === undefined && typeof (err as { message?: unknown }).message === 'string'
}

/**
 * PostgREST error codes and Postgres SQLSTATEs that mean "try again later".
 * '' is what supabase-js reports when the request never got a response.
 */
function isTransientPostgrestCode(code: string): boolean {
  if (code === '') return true
  if (/^PGRST00[0-3]$/.test(code)) return true // can't reach the database / pool timeout
  if (code.startsWith('08') || code.startsWith('53')) return true // connection, resources
  return ['57P01', '57P02', '57P03', '57014', '40001', '40P01'].includes(code) // restart, timeout, conflict
}
