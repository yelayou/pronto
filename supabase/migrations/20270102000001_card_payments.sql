-- =============================================================================
-- Migration: 20270102000001_card_payments
-- Description: Card as a payment method, and the Stripe payment on a booking
--              (PRO-90).
-- =============================================================================
--
-- Apply this before setting the STRIPE_* env vars: the app offers "card" as
-- soon as they're set, and the old check constraints would reject it.

alter table bookings drop constraint if exists bookings_payment_method_check;
alter table bookings add constraint bookings_payment_method_check
  check (payment_method in ('cash', 'etransfer', 'card'));

alter table conversation_state drop constraint if exists conversation_state_payment_method_check;
alter table conversation_state add constraint conversation_state_payment_method_check
  check (payment_method in ('cash', 'etransfer', 'card'));

alter table bookings
  add column if not exists stripe_session_id        text,
  add column if not exists stripe_payment_intent_id text,
  add column if not exists paid_at                  timestamptz;

comment on column bookings.paid_at is
  'PRO-90: when Stripe confirmed the card payment. Null for cash and e-transfer, which are not tracked.';
