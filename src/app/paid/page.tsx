/**
 * Where Stripe sends the customer after paying (PRO-90). It doesn't claim the
 * booking is paid: only the Stripe webhook decides that.
 */
export default function PaidPage() {
  return (
    <main style={{ fontFamily: 'sans-serif', padding: '2rem', textAlign: 'center' }}>
      <h1>Thank you!</h1>
      <p>We&apos;ll confirm your payment on WhatsApp. You can close this page.</p>
    </main>
  )
}
