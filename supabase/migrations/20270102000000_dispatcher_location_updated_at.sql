-- =============================================================================
-- Migration: 20270102000000_dispatcher_location_updated_at
-- Description: Record when the dispatcher last shared a location pin, so new
--              booking alerts only show a distance while the pin is recent
--              (PRO-108).
-- =============================================================================
--
-- current_lat / current_lng have existed since the initial schema but nothing
-- set them. A pin from the duty phone now does, and stamps this column. Alerts
-- show "~X km from you" for 60 minutes after the pin, then fall back to the
-- zone. OFF DUTY clears all three.

alter table dispatcher_state
  add column if not exists location_updated_at timestamptz;
