-- =============================================================================
-- Migration: 20261231000000_submit_booking
-- Description: Confirm the conversation and create the booking in one
--              transaction, so a concurrent message can't leave a booking
--              behind an unconfirmed conversation (PRO-79).
-- =============================================================================
--
-- Before: the app inserted the booking, then saved the conversation as
-- 'confirmed' with the optimistic lock (version column, PRT-46). If that save
-- lost to a concurrent message, the booking already existed but the
-- conversation was still at 'awaiting_confirm', and the customer's next "yes"
-- created a second booking.
--
-- Now both writes happen here, in one transaction. If the conversation is no
-- longer at p_expected_version, nothing is written and no row is returned;
-- the app treats that as a ConversationVersionError.
--
-- Only the stage changes at confirmation: decideTurn confirms the conversation
-- exactly as it was loaded, and the version check guarantees nothing else
-- changed since.

create or replace function submit_booking(
  p_customer_phone   text,
  p_expected_version integer,
  p_expires_at       timestamptz,
  p_booking          jsonb
)
returns setof bookings
language plpgsql
security definer
set search_path = public
as $$
begin
  update conversation_state
     set stage      = 'confirmed',
         version    = version + 1,
         expires_at = p_expires_at,
         updated_at = now()
   where customer_phone = p_customer_phone
     and version = p_expected_version
     and stage = 'awaiting_confirm';

  if not found then
    return; -- a concurrent write won: no booking
  end if;

  return query
  insert into bookings (
    customer_phone, service_type,
    pickup_address, pickup_lat, pickup_lng,
    dropoff_address, dropoff_lat, dropoff_lng,
    fare, fare_breakdown, payment_method,
    passenger_count, package_size, fragile, recipient_name, notes,
    status, dispatcher_notified
  ) values (
    p_customer_phone,
    p_booking->>'service_type',
    p_booking->>'pickup_address',
    (p_booking->>'pickup_lat')::double precision,
    (p_booking->>'pickup_lng')::double precision,
    p_booking->>'dropoff_address',
    (p_booking->>'dropoff_lat')::double precision,
    (p_booking->>'dropoff_lng')::double precision,
    (p_booking->>'fare')::numeric,
    p_booking->'fare_breakdown',
    p_booking->>'payment_method',
    (p_booking->>'passenger_count')::integer,
    p_booking->>'package_size',
    coalesce((p_booking->>'fragile')::boolean, false),
    p_booking->>'recipient_name',
    p_booking->>'notes',
    'pending',
    false
  )
  returning *;
end;
$$;

-- Only the server (service role) may submit bookings; keep it out of the
-- public API that the anon key can reach.
revoke execute on function submit_booking(text, integer, timestamptz, jsonb) from public;
revoke execute on function submit_booking(text, integer, timestamptz, jsonb) from anon, authenticated;
grant execute on function submit_booking(text, integer, timestamptz, jsonb) to service_role;

comment on function submit_booking(text, integer, timestamptz, jsonb) is
  'PRO-79: confirms the conversation (optimistic lock on version) and inserts the booking in one transaction. Returns no row if the version no longer matches.';
