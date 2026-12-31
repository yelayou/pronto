import { logger } from '@/lib/logger'

export type RetryOptions = {
  maxAttempts?: number
  isRetryable?: (err: unknown) => boolean
}

const BASE_DELAY_MS = 200

function defaultIsRetryable(err: unknown): boolean {
  if (err instanceof TypeError) return true // network / connection errors
  // AbortError from AbortSignal.timeout — transient, worth retrying
  if (err instanceof DOMException && err.name === 'TimeoutError') return true
  if (err != null && typeof err === 'object' && 'status' in err) {
    return (err as { status: number }).status >= 500
  }
  return true
}

async function sleep(ms: number): Promise<void> {
  return new Promise(resolve => setTimeout(resolve, ms))
}

export async function withRetry<T>(
  fn: () => Promise<T>,
  options: RetryOptions = {}
): Promise<T> {
  const maxAttempts = options.maxAttempts ?? 3
  const isRetryable = options.isRetryable ?? defaultIsRetryable

  let lastErr: unknown
  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    try {
      return await fn()
    } catch (err) {
      lastErr = err
      if (attempt === maxAttempts || !isRetryable(err)) {
        logger.error('Retry exhausted', { attempt }, err)
        throw err
      }
      const backoff = BASE_DELAY_MS * 2 ** (attempt - 1)
      const jitter = Math.floor(Math.random() * backoff)
      await sleep(backoff + jitter)
    }
  }
  throw lastErr
}

/** A non-2xx HTTP response, for calls made with fetch(), which doesn't throw on them. */
export class HttpError extends Error {
  constructor(public readonly status: number, message: string) {
    super(message)
    this.name = 'HttpError'
  }
}
