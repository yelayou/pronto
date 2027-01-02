/**
 * Customer mode (PRO-114): staging tests with one phone.
 *
 * From the duty phone, a message starting with "c:" is handled as a customer
 * message from that same number ("c: Hello I need a ride to Terminal 1"), so
 * one WhatsApp chat can play both sides: "c: …" as the customer, "CONFIRM 1"
 * as the dispatcher.
 *
 * Guarded twice, because staging and production share Vercel's Production env
 * vars: CUSTOMER_MODE=on must be set AND Pronto must still be sending from the
 * Twilio WhatsApp sandbox number. Moving to a real WhatsApp Business number
 * turns it off even if the variable is left set.
 */

/** Twilio's shared WhatsApp sandbox sender. */
export const TWILIO_SANDBOX_NUMBER = '+14155238886'

const PREFIX = /^c:/i

/** Marks the reply to a customer-mode message, so the two sides can be told apart. */
export const CUSTOMER_VIEW_LABEL = '🧪 *Customer view*'

export function customerModeEnabled(env: Record<string, string | undefined> = process.env): boolean {
  if (env.CUSTOMER_MODE?.trim().toLowerCase() !== 'on') return false
  const sender = (env.TWILIO_WHATSAPP_NUMBER ?? '').trim().replace(/^whatsapp:/, '')
  return sender === TWILIO_SANDBOX_NUMBER
}

/**
 * The customer message inside a duty-phone message, or null when it isn't a
 * customer-mode message (no prefix, customer mode off, or a location pin).
 */
export function customerModeMessage(
  body: string,
  hasLocation: boolean,
  env: Record<string, string | undefined> = process.env
): string | null {
  if (hasLocation || !customerModeEnabled(env)) return null
  const text = body.trimStart()
  return PREFIX.test(text) ? text.replace(PREFIX, '').trim() : null
}
