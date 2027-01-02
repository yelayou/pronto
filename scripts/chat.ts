/**
 * npm run chat — talk to the customer flow from the terminal (PRO-94).
 *
 * Runs decideTurn (src/lib/customer/turn.ts) with real model extraction and
 * real Google Maps, keeping the conversation in memory. No Supabase, no
 * Twilio, no deploy. Applies each turn the way the shell (handler.ts) does.
 *
 * Needs the key for INTENT_MODEL (default Claude: ANTHROPIC_API_KEY; for
 * "google:<model>": GOOGLE_GENERATIVE_AI_API_KEY). GOOGLE_MAPS_API_KEY is optional: without it, maps
 * are faked (every address resolves; every route is 25 km / 30 min).
 * Keys are read from .env.local if present.
 *
 *   npm run chat              # chat
 *   npm run chat -- --logs    # also show the app's info logs
 *   npm run chat -- --fake-maps
 *
 * Type /help for commands. Piped input works too:
 *   printf 'hi\nSam\na ride\n' | npm run chat
 */

import { createInterface } from 'node:readline'
import type { ConversationState, RouteResult } from '@/types'
import type { TurnInput, TurnResolvers, TurnResult } from '@/lib/customer/turn'

const PHONE = '+14165550199'
const SESSION_MS = 2 * 60 * 60 * 1000 // conversations expire after 2 h, as in Supabase
const DOWNTOWN = { lat: 43.6532, lng: -79.3832 }

const args = new Set(process.argv.slice(2))
const showInfoLogs = args.has('--logs')
const fakeMaps = args.has('--fake-maps') || !process.env.GOOGLE_MAPS_API_KEY

// ─── Output ───────────────────────────────────────────────────────────────────

const tty = process.stdout.isTTY
const style = (code: string) => (s: string) => (tty ? `\x1b[${code}m${s}\x1b[0m` : s)
const bold = style('1')
const dim = style('2')
const green = style('32')
const yellow = style('33')

const out = (line = '') => process.stdout.write(line + '\n')

/** WhatsApp formatting → terminal: *bold*, _italic_. */
function whatsapp(text: string): string {
  return text.replace(/\*([^*\n]+)\*/g, (_, s) => bold(s)).replace(/(^|\s)_([^_\n]+)_/g, (_, pre, s) => pre + dim(s))
}

function printReply(reply: string) {
  const lines = whatsapp(reply).split('\n')
  out(`${green('Pronto ›')} ${lines[0]}`)
  for (const line of lines.slice(1)) out(`         ${line}`)
}

// The app logs newline-delimited JSON through console.*; show it as dim one-liners.
function quietLogs() {
  const show = (level: string) => (line: unknown) => {
    try {
      const entry = JSON.parse(String(line))
      if (level === 'info' && !showInfoLogs) return
      const err = entry.error ? ` (${entry.error.message ?? entry.error})` : ''
      out(dim(`  [${level}] ${entry.message}${err}`))
    } catch {
      out(dim(`  [${level}] ${String(line)}`))
    }
  }
  console.log = show('info')
  console.info = show('info')
  console.warn = show('warn')
  console.error = show('error')
}

// ─── Lookups ──────────────────────────────────────────────────────────────────

async function buildResolvers(): Promise<TurnResolvers> {
  const { extractIntent } = await import('@/lib/customer/intent')

  if (fakeMaps) {
    const route: RouteResult = { distanceKm: 25, durationMin: 30, durationMinNoTraffic: 30, heavyTraffic: false }
    return {
      extractFields: extractIntent,
      geocode: async () => DOWNTOWN,
      reverseGeocode: async (lat, lng) => `Pinned ${lat}, ${lng}`,
      route: async () => route,
    }
  }

  const google = await import('@/lib/maps/google')
  return {
    extractFields: extractIntent,
    geocode: google.geocodeUncached,
    reverseGeocode: google.reverseGeocode,
    route: google.getRoute,
  }
}

// ─── Session ──────────────────────────────────────────────────────────────────

interface Session {
  conversation: ConversationState | null
  customerName?: string
  dispatcherOnDuty: boolean
  nextQueueNumber: number
}

/** Carry out a turn the way handler.ts does, against the in-memory session. */
async function apply(session: Session, turn: TurnResult): Promise<string[]> {
  const { bookingSubmittedReply } = await import('@/lib/customer/turn')
  const replies = [...turn.replies]

  for (const effect of turn.effects) {
    if (effect.kind === 'saveCustomerName') session.customerName = effect.name
    if (effect.kind === 'submitBooking') {
      const queueNumber = session.nextQueueNumber++
      replies.push(bookingSubmittedReply(queueNumber, effect.booking.fareResult))
      out(dim(`  [booking #${queueNumber} created; the dispatcher would be notified]`))
    }
  }

  const now = new Date()
  if (turn.conversation.kind === 'save') {
    const { version } = turn.conversation.state
    session.conversation = {
      ...turn.conversation.state,
      version: (version ?? 0) + 1,
      expiresAt: new Date(now.getTime() + SESSION_MS).toISOString(),
      updatedAt: now.toISOString(),
    }
  }
  if (turn.conversation.kind === 'reset') {
    session.conversation = { customerPhone: PHONE, stage: 'idle', updatedAt: now.toISOString() }
  }
  return replies
}

const HELP = `Commands:
  /pin [lat,lng]   share a location pin (default: downtown Toronto)
  /state           show the stored conversation
  /reset           forget the conversation (keeps the customer's name)
  /name [name]     set the customer's name; /name alone makes them first-time
  /offduty         toggle the dispatcher on or off duty
  /help, /quit`

/** Handle a slash command. Returns a pin to send, or null if handled. */
function command(session: Session, line: string): TurnInput | null | 'quit' {
  const [cmd, ...rest] = line.slice(1).split(' ')
  const arg = rest.join(' ').trim()
  switch (cmd) {
    case 'pin': {
      if (!arg) return { kind: 'pin', ...DOWNTOWN }
      const [lat, lng] = arg.split(',').map(Number)
      if (Number.isFinite(lat) && Number.isFinite(lng)) return { kind: 'pin', lat, lng }
      out(yellow('  Usage: /pin 43.6532,-79.3832'))
      return null
    }
    case 'state':
      out(dim(JSON.stringify(session.conversation, null, 2) ?? 'null'))
      return null
    case 'reset':
      session.conversation = null
      out(dim('  Conversation cleared.'))
      return null
    case 'name':
      session.customerName = arg || undefined
      out(dim(arg ? `  Customer name: ${arg}` : '  Customer is now first-time (no name).'))
      return null
    case 'offduty':
      session.dispatcherOnDuty = !session.dispatcherOnDuty
      out(dim(`  Dispatcher is ${session.dispatcherOnDuty ? 'on' : 'off'} duty.`))
      return null
    case 'quit':
    case 'exit':
      return 'quit'
    default:
      out(HELP)
      return null
  }
}

// ─── Main ─────────────────────────────────────────────────────────────────────

async function main() {
  quietLogs()

  // intent.ts checks INTENT_MODEL and its API key when it loads.
  let decideTurn: typeof import('@/lib/customer/turn').decideTurn
  let modelName: string
  try {
    ;({ decideTurn } = await import('@/lib/customer/turn'))
    const { DEFAULT_INTENT_MODEL } = await import('@/lib/customer/intent')
    modelName = process.env.INTENT_MODEL?.trim() || DEFAULT_INTENT_MODEL
  } catch (err) {
    out(`${(err as Error).message}. Add it to .env.local (see .env.example) and try again.`)
    process.exit(1)
  }
  const resolvers = await buildResolvers()
  const session: Session = { conversation: null, dispatcherOnDuty: true, nextQueueNumber: 1 }

  out(bold('Pronto chat') + dim(` — ${modelName}, ${fakeMaps ? 'fake maps (no GOOGLE_MAPS_API_KEY or --fake-maps)' : 'real Google Maps'}, in-memory state.`))
  out(dim('Type as the customer. /help for commands, Ctrl+D to quit.\n'))

  const rl = createInterface({ input: process.stdin, terminal: tty })
  const prompt = () => tty && process.stdout.write(bold('You    › '))
  prompt()

  for await (const raw of rl) {
    const line = raw.trim()
    if (!tty && line) out(`${bold('You    ›')} ${line}`)
    if (!line) {
      prompt()
      continue
    }

    let input: TurnInput | null = { kind: 'text', body: line }
    if (line.startsWith('/')) {
      const result = command(session, line)
      if (result === 'quit') break
      input = result
    }

    if (input) {
      try {
        const turn = await decideTurn(
          {
            phone: PHONE,
            conversation: session.conversation,
            customer: { name: session.customerName },
            dispatcherOnDuty: session.dispatcherOnDuty,
            cardEnabled: true,
          },
          input,
          new Date(),
          resolvers
        )
        for (const reply of await apply(session, turn)) printReply(reply)
        out(dim(`  (stage: ${session.conversation?.stage ?? 'none'})`))
      } catch (err) {
        out(yellow(`  The turn threw — in production the customer gets the outage message: ${(err as Error).message}`))
      }
    }
    out()
    prompt()
  }
  rl.close()
}

main()
