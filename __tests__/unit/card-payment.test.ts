/**
 * Card payments (PRO-90): the link sent on ARRIVED, and the Stripe webhook.
 *
 * The Stripe SDK's network calls are faked; its signature check is real. Our
 * own data access and WhatsApp sender are mocked.
 */

import { describe, it, expect, vi, beforeEach } from 'vitest'
import { NextRequest } from 'next/server'
import Stripe from 'stripe'

const WEBHOOK_SECRET = vi.hoisted(() => {
  process.env.STRIPE_SECRET_KEY = 'sk_test_x'
  process.env.STRIPE_WEBHOOK_SECRET = 'whsec_test'
  process.env.DISPATCHER_PHONE = '+14165550999'
  process.env.APP_BASE_URL = 'https://pronto.test'
  return 'whsec_test'
})
const db = vi.hoisted(() => ({
  getActiveBooking: vi.fn(),
  updateBookingStatus: vi.fn(),
  saveStripeSession: vi.fn(),
  markBookingPaid: vi.fn(),
  logIncident: vi.fn(),
}))
const sendWhatsApp = vi.hoisted(() => vi.fn())
const sessions = vi.hoisted(() => ({ create: vi.fn(), expire: vi.fn() }))

vi.mock('@/lib/supabase/bookings', () => db)
vi.mock('@/lib/supabase/customers', () => ({ incrementIncidentCount: vi.fn() }))
vi.mock('@/lib/supabase/conversations', () => ({ resetConversation: vi.fn() }))
vi.mock('@/lib/supabase/dispatcher', () => ({}))
vi.mock('@/lib/twilio/client', () => ({ sendWhatsApp }))
vi.mock('@/lib/config', () => ({ ETRANSFER_LINK: 'payments@pronto.ca' }))
vi.mock('stripe', async (importOriginal) => {
  const Real = (await importOriginal<typeof import('stripe')>()).default
  return {
    default: class extends Real {
      constructor(...args: ConstructorParameters<typeof Real>) {
        super(...args)
        Object.assign(this.checkout.sessions, sessions)
      }
    },
  }
})

import { handleDispatcherMessage } from '@/lib/dispatcher/handler'
import { POST } from '@/app/api/stripe/route'

const booking = {
  id: 'booking-uuid-card',
  queueNumber: 7,
  customerPhone: '+14165550001',
  serviceType: 'ride',
  fare: 25.09,
  status: 'confirmed',
  paymentMethod: 'card',
}
const URL = 'https://checkout.stripe.com/c/pay/cs_1'

beforeEach(() => {
  vi.resetAllMocks()
  db.getActiveBooking.mockResolvedValue(booking)
  sessions.create.mockResolvedValue({ id: 'cs_1', url: URL })
})

describe('ARRIVED for a card booking', () => {
  it('sends a link for the exact fare and remembers the session', async () => {
    const reply = await handleDispatcherMessage('ARRIVED')

    const [params, options] = sessions.create.mock.calls[0]
    expect(params.line_items[0].price_data).toMatchObject({ currency: 'cad', unit_amount: 2509 })
    expect(params.allowed_payment_method_types).toEqual(['card'])
    expect(params.metadata).toEqual({ bookingId: booking.id })
    expect(params.success_url).toBe('https://pronto.test/paid')
    expect(options.idempotencyKey).toContain(booking.id)
    expect(JSON.stringify(params)).not.toContain(booking.customerPhone)
    expect(db.saveStripeSession).toHaveBeenCalledWith(booking.id, 'cs_1')
    expect(sendWhatsApp).toHaveBeenCalledWith(booking.customerPhone, expect.stringContaining(URL))
    expect(reply).toContain('Card payment link sent')
  })

  it('falls back to e-transfer when Stripe refuses, without retrying a 4xx', async () => {
    sessions.create.mockRejectedValue(Object.assign(new Error('bad request'), { statusCode: 400 }))

    const reply = await handleDispatcherMessage('ARRIVED')

    expect(sessions.create).toHaveBeenCalledTimes(1)
    expect(sendWhatsApp).toHaveBeenCalledWith(booking.customerPhone, expect.stringContaining('payments@pronto.ca'))
    expect(reply).toContain("couldn't be created")
  })

  it('does not ask for payment again once paid', async () => {
    db.getActiveBooking.mockResolvedValue({ ...booking, paidAt: '2027-01-02T15:00:00Z' })
    await handleDispatcherMessage('ARRIVED')
    expect(sessions.create).not.toHaveBeenCalled()
    expect(sendWhatsApp).toHaveBeenCalledWith(booking.customerPhone, expect.stringContaining('already paid'))
  })

  it('never calls Stripe for cash', async () => {
    db.getActiveBooking.mockResolvedValue({ ...booking, paymentMethod: 'cash' })
    await handleDispatcherMessage('ARRIVED')
    expect(sessions.create).not.toHaveBeenCalled()
    expect(sendWhatsApp).toHaveBeenCalledWith(booking.customerPhone, expect.stringContaining('*cash*'))
  })
})

describe('closing a card booking', () => {
  it('COMPLETE warns only when unpaid', async () => {
    db.getActiveBooking.mockResolvedValue({ ...booking, status: 'arrived' })
    expect(await handleDispatcherMessage('COMPLETE')).toContain('No card payment received')
    db.getActiveBooking.mockResolvedValue({ ...booking, status: 'arrived', paidAt: '2027-01-02T15:00:00Z' })
    expect(await handleDispatcherMessage('COMPLETE')).not.toContain('No card payment received')
  })

  it('NOSHOW closes the link, and still works if that fails', async () => {
    db.getActiveBooking.mockResolvedValue({ ...booking, status: 'arrived', stripeSessionId: 'cs_1' })
    sessions.expire.mockRejectedValue(Object.assign(new Error('already complete'), { statusCode: 400 }))
    expect(await handleDispatcherMessage('NOSHOW')).toContain('NOSHOW logged')
    expect(sessions.expire).toHaveBeenCalledWith('cs_1')
  })
})

describe('POST /api/stripe', () => {
  function post(session: Record<string, unknown>, secret = WEBHOOK_SECRET, type = 'checkout.session.completed') {
    const payload = JSON.stringify({ id: 'evt_1', object: 'event', type, data: { object: session } })
    const signature = new Stripe('sk_test_x').webhooks.generateTestHeaderString({ payload, secret })
    return POST(
      new NextRequest('https://pronto.test/api/stripe', {
        method: 'POST',
        body: payload,
        headers: { 'stripe-signature': signature },
      })
    )
  }
  const paid = { metadata: { bookingId: booking.id }, payment_status: 'paid', payment_intent: 'pi_1', amount_total: 2509 }

  it('marks the booking paid and messages the customer and dispatcher', async () => {
    db.markBookingPaid.mockResolvedValue(booking)
    expect((await post(paid)).status).toBe(200)
    expect(db.markBookingPaid).toHaveBeenCalledWith(booking.id, 'pi_1')
    expect(sendWhatsApp).toHaveBeenCalledWith(booking.customerPhone, expect.stringContaining('$25.09'))
    expect(sendWhatsApp).toHaveBeenCalledWith('+14165550999', expect.stringContaining('#7'))
  })

  it('sends nothing for a repeated delivery', async () => {
    db.markBookingPaid.mockResolvedValue(null)
    expect((await post(paid)).status).toBe(200)
    expect(sendWhatsApp).not.toHaveBeenCalled()
  })

  it('rejects a bad signature', async () => {
    expect((await post(paid, 'whsec_wrong')).status).toBe(400)
    expect(db.markBookingPaid).not.toHaveBeenCalled()
  })

  it.each([
    ['unpaid', { ...paid, payment_status: 'unpaid' }, 'checkout.session.completed'],
    ['not ours', { ...paid, metadata: {} }, 'checkout.session.completed'],
    ['another event', paid, 'checkout.session.expired'],
  ])('ignores a session that is %s', async (_name, session, type) => {
    expect((await post(session, WEBHOOK_SECRET, type)).status).toBe(200)
    expect(db.markBookingPaid).not.toHaveBeenCalled()
  })

  it('asks Stripe to retry when the payment cannot be saved', async () => {
    db.markBookingPaid.mockRejectedValue(new Error('db down'))
    expect((await post(paid)).status).toBe(500)
  })

  it('does not ask for a retry when only a message fails', async () => {
    db.markBookingPaid.mockResolvedValue(booking)
    sendWhatsApp.mockRejectedValue(new Error('twilio down'))
    expect((await post(paid)).status).toBe(200)
  })
})
