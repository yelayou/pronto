/**
 * Pronto — Dispatcher command parser
 *
 * Parses raw WhatsApp message text from the dispatcher into structured commands.
 * Deterministic on purpose: no AI reads dispatcher messages.
 *
 * Matching ignores capitals, extra spaces and trailing punctuation, and
 * accepts a few synonyms per command (PRO-109), e.g. "Reached!" is ARRIVED.
 *
 * CONFIRM / DECLINE take a queue number (CONFIRM 3, CONFIRM #3, ACCEPT 3,
 * OK 3, YES 3 / DECLINE 3, REJECT 3, NO 3). "confirm", "accept", "decline" and
 * "reject" also work alone; the handler then acts on the only pending booking.
 * "yes", "ok" and "no" alone are not commands.
 *
 * Anything else is UNKNOWN, with the closest command as a suggestion when one
 * is near enough ("Did you mean ARRIVED?").
 */

export type DispatcherCommand =
  | { type: 'ON_DUTY'; zone?: string }
  | { type: 'OFF_DUTY' }
  | { type: 'CONFIRM'; queueNumber?: number }
  | { type: 'DECLINE'; queueNumber?: number }
  | { type: 'ARRIVED' }
  | { type: 'COMPLETE' }
  | { type: 'NOSHOW' }
  | { type: 'QUEUE' }
  | { type: 'UNKNOWN'; raw: string; suggestion?: string }

type SimpleType = 'ON_DUTY' | 'OFF_DUTY' | 'ARRIVED' | 'COMPLETE' | 'NOSHOW' | 'QUEUE'

/** Whole-message phrases for the commands that take no argument. */
const PHRASES: Record<SimpleType, readonly string[]> = {
  ON_DUTY: ['on duty', 'onduty', 'on-duty', 'online', 'start'],
  // Not "stop": Twilio and WhatsApp treat it as opting out of all messages.
  OFF_DUTY: ['off duty', 'offduty', 'off-duty', 'offline'],
  ARRIVED: ['arrived', 'reached', 'here', 'at pickup', "i'm here", 'im here', 'i am here', 'outside'],
  COMPLETE: ['complete', 'completed', 'done', 'finished', 'dropped off', 'delivered'],
  NOSHOW: ['noshow', 'no show', 'no-show', 'not here', "didn't show", 'didnt show'],
  QUEUE: ['queue', 'list', 'pending', 'bookings'],
}

/** What to tell the dispatcher to send, per command. */
const CANONICAL: Record<SimpleType | 'CONFIRM' | 'DECLINE', string> = {
  ON_DUTY: 'ON DUTY',
  OFF_DUTY: 'OFF DUTY',
  ARRIVED: 'ARRIVED',
  COMPLETE: 'COMPLETE',
  NOSHOW: 'NOSHOW',
  QUEUE: 'QUEUE',
  CONFIRM: 'CONFIRM',
  DECLINE: 'DECLINE',
}

const CONFIRM_WORDS = ['confirm', 'accept', 'ok', 'okay', 'yes']
const DECLINE_WORDS = ['decline', 'reject', 'no']
/** These also work without a number. */
const CONFIRM_ALONE = ['confirm', 'accept']
const DECLINE_ALONE = ['decline', 'reject']

/** Longer messages are never a mistyped command, so they get no suggestion. */
const MAX_SUGGEST_LENGTH = 30

/** Lower case, straight apostrophes, single spaces, no trailing punctuation. */
function normalize(text: string): string {
  return stripTrailingPunctuation(
    text
      .toLowerCase()
      .replace(/[‘’]/g, "'")
      .replace(/\s+/g, ' ')
      .trim()
  )
}

const TRAILING_PUNCTUATION = new Set(['.', '!', '?', ',', ';', ':'])

/**
 * "Reached?!" → "Reached". A loop rather than a regex: /[.!?]+$/ is
 * quadratic on a long run of "!" that doesn't end the message (ReDoS).
 */
function stripTrailingPunctuation(text: string): string {
  let end = text.length
  while (end > 0 && TRAILING_PUNCTUATION.has(text[end - 1])) end--
  return text.slice(0, end).trim()
}

/**
 * Parse a raw message body into a typed DispatcherCommand.
 */
export function parseDispatcherCommand(body: string): DispatcherCommand {
  const raw = body.trim()
  const text = normalize(raw)

  // ON DUTY [zone]  e.g. "ON DUTY" or "ON DUTY Islington" (zone optional, PRO-108).
  // The zone keeps its capitals. One \s then .*: no ReDoS.
  const onDutyMatch = raw.match(/^on[\s-]*duty(\s.*)?$/i)
  if (onDutyMatch) {
    const zone = stripTrailingPunctuation(onDutyMatch[1]?.trim() ?? '')
    return zone ? { type: 'ON_DUTY', zone } : { type: 'ON_DUTY' }
  }

  // CONFIRM / DECLINE with a number: "confirm 3", "ok #3", "reject 3"
  const numbered = text.match(/^([a-z]+) #?(\d+)$/)
  if (numbered) {
    const [, word, digits] = numbered
    const queueNumber = parseInt(digits, 10)
    if (CONFIRM_WORDS.includes(word)) return { type: 'CONFIRM', queueNumber }
    if (DECLINE_WORDS.includes(word)) return { type: 'DECLINE', queueNumber }
  }

  // CONFIRM / DECLINE alone
  if (CONFIRM_ALONE.includes(text)) return { type: 'CONFIRM' }
  if (DECLINE_ALONE.includes(text)) return { type: 'DECLINE' }

  for (const [type, phrases] of Object.entries(PHRASES) as [SimpleType, readonly string[]][]) {
    if (phrases.includes(text)) return { type } as DispatcherCommand
  }

  const suggestion = suggestCommand(text)
  return suggestion ? { type: 'UNKNOWN', raw, suggestion } : { type: 'UNKNOWN', raw }
}

// ─── "Did you mean…" ─────────────────────────────────────────────────────────

/**
 * The exact command to suggest for a message that isn't one, or undefined
 * when nothing is close. A mistyped number command keeps its number
 * ("confrim 3" → "CONFIRM 3").
 */
export function suggestCommand(text: string): string | undefined {
  if (!text || text.length > MAX_SUGGEST_LENGTH) return undefined

  const numbered = text.match(/^(.+?) ?#?(\d+)$/)
  if (numbered) {
    const [, word, digits] = numbered
    const best = closest(word, [
      ...CONFIRM_WORDS.filter((w) => w.length > 3).map((w) => ({ phrase: w, command: 'CONFIRM' as const })),
      ...DECLINE_WORDS.filter((w) => w.length > 3).map((w) => ({ phrase: w, command: 'DECLINE' as const })),
    ])
    return best ? `${CANONICAL[best]} ${parseInt(digits, 10)}` : undefined
  }

  const candidates = [
    ...(Object.entries(PHRASES) as [SimpleType, readonly string[]][]).flatMap(([command, phrases]) =>
      phrases.map((phrase) => ({ phrase, command }))
    ),
    ...CONFIRM_ALONE.map((phrase) => ({ phrase, command: 'CONFIRM' as const })),
    ...DECLINE_ALONE.map((phrase) => ({ phrase, command: 'DECLINE' as const })),
  ]
  const best = closest(text, candidates)
  return best ? CANONICAL[best] : undefined
}

type Candidate = { phrase: string; command: keyof typeof CANONICAL }

/**
 * The command of the nearest phrase, if it's within the typo allowance.
 * A tie between two commands ("of duty": ON or OFF?) suggests nothing.
 */
function closest(text: string, candidates: Candidate[]): Candidate['command'] | undefined {
  let best: { command: Candidate['command'] | undefined; distance: number } | undefined
  for (const { phrase, command } of candidates) {
    const distance = editDistance(text, phrase)
    if (distance > allowance(phrase)) continue
    if (!best || distance < best.distance) best = { command, distance }
    else if (distance === best.distance && command !== best.command) best.command = undefined
  }
  return best?.command
}

/** Typos allowed: none for short words ("no", "ok"), 1 up to 5 letters, then 2. */
function allowance(phrase: string): number {
  if (phrase.length <= 3) return 0
  if (phrase.length <= 5) return 1
  return 2
}

/** Levenshtein distance, with adjacent swaps counted as one edit ("confrim"). */
function editDistance(a: string, b: string): number {
  const d: number[][] = Array.from({ length: a.length + 1 }, (_, i) => [i, ...Array(b.length).fill(0)])
  for (let j = 1; j <= b.length; j++) d[0][j] = j
  for (let i = 1; i <= a.length; i++) {
    for (let j = 1; j <= b.length; j++) {
      const cost = a[i - 1] === b[j - 1] ? 0 : 1
      d[i][j] = Math.min(d[i - 1][j] + 1, d[i][j - 1] + 1, d[i - 1][j - 1] + cost)
      if (i > 1 && j > 1 && a[i - 1] === b[j - 2] && a[i - 2] === b[j - 1]) {
        d[i][j] = Math.min(d[i][j], d[i - 2][j - 2] + 1)
      }
    }
  }
  return d[a.length][b.length]
}
