# 1. Stay on Supabase as Pronto's database

- **Status:** Accepted
- **Date:** 2026-12-30
- **Issue:** PRO-98
- **Research:** [`docs/research/database-choice.md`](../research/database-choice.md)

## Context

Pronto stores conversations, customers, bookings and incidents in Supabase Postgres. The app reaches it only from Vercel functions, through the service-role `supabase-js` client. It uses 7 tables and 3 SQL functions, and none of Supabase's Auth, Storage, Realtime or Edge Functions.

We checked whether another database would serve Pronto better. The candidates were Neon, PlanetScale Postgres, AWS RDS and Aurora, Prisma Postgres and Convex. We judged them on Canadian region, cost at our scale, never sleeping, backups, staging, ops work, and migration effort.

## Decision

Stay on Supabase.

- **Neon and Prisma Postgres** have no Canadian region.
- **AWS** means running the database ourselves, and Aurora costs more.
- **PlanetScale Postgres** is the only close alternative. It would save about $20/month, but costs a 2–4 day rewrite of `src/lib/supabase/*`.

PIPEDA doesn't require hosting in Canada. It does require telling customers about processing outside Canada, which Pronto needs anyway because of Twilio, Anthropic and Google.

The setup we're aiming for, tracked as follow-up issues:

- **Plan:** production on Supabase Pro, which never pauses and keeps daily backups for 7 days.
- **Region:** the database in `ca-central-1`, with Vercel functions in the same place (`yul1`).
- **Keys:** the app uses a new `sb_secret_...` key before the legacy `service_role` key is retired in early 2027.

## Consequences

- We keep the `supabase-js` data layer, the migrations in `supabase/migrations`, and Supabase branching for staging.
- An uptime SLA or a downloadable SOC 2 report would need Supabase Team ($599/month) or Enterprise. **If a customer or partner requires either, revisit this decision** and compare RDS and PlanetScale again.
- **If cost becomes the main constraint**, PlanetScale in `aws-ca-central-1` is the fallback. The migrations are plain Postgres and port as-is.
- Least-privilege roles (PRO-49) have to work within Supabase. That means either a direct `pg` connection as a limited role, or PostgREST with a non-bypass role.
