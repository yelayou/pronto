# <img src="docs/steering-wheel.svg" alt="" width="32" height="32" align="left" /> Pronto

**On-demand rides and package delivery across the GTA — dispatched entirely via WhatsApp.**

> Fast. Local. Pronto.

There is no app and no customer-facing web UI. Customers book by texting a WhatsApp number; an AI-assisted conversation flow (Claude extracts booking details from each message) guides them through the flow and a single human dispatcher runs the fleet with short WhatsApp commands.

---

## Stack

| Layer       | Tool                                        |
|-------------|---------------------------------------------|
| Framework   | Next.js 15 (App Router)                     |
| Messaging   | Twilio WhatsApp API                         |
| AI-assisted parsing | Claude Haiku by default, or Google Gemini, via the Vercel AI SDK (single tool call per message; model set by `INTENT_MODEL`) |
| Database    | Supabase (Postgres, service-role, server-side only) |
| Maps        | Google Maps Platform (geocoding + distance matrix) |
| Async jobs  | Upstash QStash (webhook → worker)           |
| Rate limiting | Upstash Redis (in-memory fallback locally) |
| CI/CD       | GitHub Actions + Vercel                     |

---

## How it works

Two actors message the Twilio number:

1. **Customers** — book a ride or package delivery through a multi-step WhatsApp conversation. Claude extracts booking fields from each message via one tool call (`extract_booking_fields`); a deterministic state machine with an explicit transition map drives the conversation. State is persisted per phone number in Supabase.
2. **The dispatcher** — a single human operator identified by `DISPATCHER_PHONE`. They receive booking notifications and progress bookings with short commands.

All inbound messages arrive at `POST /api/webhook`. The webhook validates the Twilio signature, then either enqueues the job to QStash (when `QSTASH_TOKEN` is set) or processes it synchronously (local dev fallback). Either path runs through the shared processor in `src/lib/webhook/processor.ts`, which applies per-phone rate limiting and `MessageSid` deduplication before routing.

---

## Getting started

### 1. Clone and install

```bash
git clone https://github.com/yelayou/pronto.git
cd pronto
npm install
```

### 2. Environment variables

```bash
cp .env.example .env.local
# Fill in the values — see the Environment section below
```

### 3. Run locally

```bash
npm run dev
# App runs at http://localhost:3000
```

### 4. Expose the webhook to Twilio (local dev)

```bash
npx ngrok http 3000
# Twilio console → WhatsApp Sandbox → Webhook URL
# Set to: https://YOUR_NGROK_URL/api/webhook
```

If `QSTASH_TOKEN` is unset, the webhook processes synchronously — no QStash setup is required for local development.

---

## Environment

```
# Twilio — WhatsApp gateway
TWILIO_ACCOUNT_SID
TWILIO_AUTH_TOKEN
TWILIO_WHATSAPP_NUMBER          # e.g. whatsapp:+14155238886

# Supabase — service role key bypasses RLS (server-side only, never expose to browser)
SUPABASE_URL
SUPABASE_ANON_KEY
SUPABASE_SERVICE_ROLE_KEY

# Google Maps — geocoding, distance matrix, geofence
GOOGLE_MAPS_API_KEY

# Intent parser — "provider:model"; default anthropic:claude-haiku-4-5-20251001
# e.g. google:gemini-3.5-flash-lite. Only the chosen provider's key is required;
# a missing key or malformed value fails at startup (checked at runtime, not
# during `next build`, so it may be stored as a Sensitive variable in Vercel).
INTENT_MODEL
ANTHROPIC_API_KEY
GOOGLE_GENERATIVE_AI_API_KEY

# Dispatcher — E.164 phone of the human operator
DISPATCHER_PHONE

# Payment — Interac autodeposit email or link
ETRANSFER_LINK

# Card payments (optional; set both or neither — setting one fails at startup)
STRIPE_SECRET_KEY               # Card is offered to customers once both are set
STRIPE_WEBHOOK_SECRET           # Signing secret of the /api/stripe webhook endpoint

# Upstash Redis — per-phone rate limiting (optional locally; falls back to in-memory)
UPSTASH_REDIS_REST_URL
UPSTASH_REDIS_REST_TOKEN

# Optional tuning
CONVERSATION_TTL_HOURS          # Expire idle conversations after N hours (default 2)
CUSTOMER_MODE                   # "on": "c: …" from the duty phone is a customer message (sandbox only, PRO-114)
DISPATCHER_CACHE_TTL_SECONDS    # In-memory dispatcher state cache TTL (default 30)

# QStash — async webhook processing (optional locally; required in staging/prod)
QSTASH_TOKEN                    # Upstash publish token
QSTASH_CURRENT_SIGNING_KEY      # /api/worker verifies delivery signatures
QSTASH_NEXT_SIGNING_KEY         # Rotated signing key
APP_BASE_URL                    # Worker callback base URL — set to the stable domain in staging/prod
                                # (falls back to VERCEL_PROJECT_PRODUCTION_URL, then VERCEL_URL)

# App
NEXT_PUBLIC_APP_URL             # e.g. http://localhost:3000

# Test-only
STAGING_URL                     # Used by E2E + smoke tests
```

Both the Twilio and Supabase clients throw at module load time if required vars are missing — misconfiguration surfaces on startup, not on first request.

---

## API endpoints

| Endpoint           | Purpose |
|--------------------|---------|
| `POST /api/webhook` | Twilio inbound handler. Validates `X-Twilio-Signature`, then enqueues to QStash or processes inline. Always returns empty TwiML + HTTP 200 in <200 ms so Twilio never retries. |
| `POST /api/worker`  | QStash job processor. Validates `upstash-signature` with `QSTASH_CURRENT_SIGNING_KEY` / `QSTASH_NEXT_SIGNING_KEY`, then calls the shared processor. Returns 503 (QStash retries, up to 3 times) only for temporary failures that are safe to retry; otherwise 200. See `docs/failure-modes.md`. |
| `POST /api/stripe`  | Stripe webhook (`checkout.session.completed`). Verifies `stripe-signature`, marks the booking paid and messages the customer and dispatcher. 404 when card payments are off. |
| `POST /api/fare`    | Accepts a `FareInput` JSON body, returns a `FareResult`. Handy for manual testing. Requires `distanceKm`, `durationMin`, `serviceType`, `timeOfDay`, `heavyTraffic`. |
| `GET /api/health`   | `{ status: "ok", service: "pronto", timestamp }` — smoke-test target. |

---

## Dispatcher commands (WhatsApp)

| Command              | Action                                           |
|----------------------|--------------------------------------------------|
| `ON DUTY [zone]`     | Activate bot; the zone is optional (`ON DUTY`, `ON DUTY Islington`). Also: `onduty`, `on-duty`, `online`, `start` |
| `OFF DUTY`           | Deactivate bot and clear the location pin. Also: `offduty`, `off-duty`, `offline` |
| `CONFIRM [#]`        | Accept booking, notify customer. Also: `ACCEPT 3`, `OK 3`, `YES 3` |
| `DECLINE [#]`        | Decline booking, notify customer. Also: `REJECT 3`, `NO 3` |
| `ARRIVED`            | Send payment instructions (or the card link) to customer. Also: `reached`, `here`, `at pickup`, `I'm here`, `outside` |
| `COMPLETE`           | Close the booking. Also: `done`, `finished`, `dropped off`, `completed`, `delivered` |
| `NOSHOW`             | Log no-show, send $5 fee notice. Also: `no show`, `no-show`, `not here`, `didn't show` |
| `QUEUE`              | List pending bookings. Also: `list`, `pending`, `bookings` |
| 📍 location pin      | Store the dispatcher's location, on or off duty  |

**Matching (PRO-109).** Commands ignore capitals, extra spaces and trailing punctuation (`Reached!` works). `CONFIRM`/`ACCEPT` and `DECLINE`/`REJECT` also work without a number: with one booking pending they act on it and name it, with several they list them and ask for the number. `YES`, `OK` and `NO` only work with a number. `STOP` is deliberately not a command: Twilio and WhatsApp treat it as opting out. A near miss (`arived`, `confrim 3`) gets *"Did you mean ARRIVED?"*; the full command list only shows when nothing is close. No AI reads dispatcher messages.

**Location pins (PRO-108).** A pin shared from the duty phone is stored with the time it was sent. For the next 60 minutes, new booking alerts show *"📏 ~4.2 km from you (location 25 min ago)"*. After that they fall back to the zone, or show no distance. WhatsApp pins are one-off (there's no live location), so share a new pin when you move.

**Card payments (PRO-90).** `ARRIVED` sends a Stripe Checkout link for the exact fare, valid for 24 hours. Only the Stripe webhook marks a booking paid. If Stripe is down, the customer is asked for an e-transfer instead. `COMPLETE` warns if the card payment hasn't arrived, and `NOSHOW` closes the link. Refunds are made in the Stripe dashboard.

To turn it on: apply the `20270102000001_card_payments.sql` migration, add a webhook endpoint in Stripe for `https://<domain>/api/stripe` with the event `checkout.session.completed`, then set both `STRIPE_*` variables and redeploy.

---

## Customer conversation flow

```
idle
  → awaiting_name          first-time customers: what's your name?
  → awaiting_service       ride or package?
  → awaiting_pickup        pickup address
  → awaiting_dropoff       drop-off address
  → awaiting_landmark      ambiguous landmark (e.g. Pearson): which terminal/entrance?
  → awaiting_pax           rides: how many passengers?
  → awaiting_pkg_size      packages: small or large?
  → awaiting_recipient     packages: recipient name
  → awaiting_payment       cash, e-transfer or card (if Stripe is set up)?
  → awaiting_confirm       show fare estimate, confirm booking
  → confirmed              booking created, dispatcher notified
```

The first message is read like any other (PRO-107): "Hello I need a ride to Terminal 1" skips the service question and asks for the pickup. A plain greeting ("hi", "good morning") gets the menu without a model call. New customers are asked their name first; anything the first message said is kept for after it.

Conversation state is persisted in Supabase keyed on the customer's phone number. Transitions are enforced by an explicit transition map (PRT-44), writes use optimistic locking (PRT-46), and idle conversations expire after 2 hours (PRT-34).

---

## Fare engine

Pure function in `src/lib/fare/calculator.ts`. No side effects. All monetary values are CAD. HST (13%) is baked into the final total.

```
time_cost = minutes × $0.74
dist_cost = (km × $0.60) + max(0, (km − 35) × $0.30)    # dead-mileage tier at 35 km
trip_base = max(time_cost, dist_cost)                    # whichever is higher wins
subtotal  = trip_base + surcharges
pre_hst   = max(min_fare, subtotal × multiplier)
total     = pre_hst × 1.13
```

**Surcharges.** Heavy traffic +$3.00 · Small package +$2.00 · Large package +$5.00 · Fragile (packages only) +$3.00.

**Multipliers.** Peak (7–9 am, 4–7 pm) ×1.5 · Late night (after 10 pm) ×1.3.

**Minimum fares (pre-HST).** Ride $7.00 · Package $8.00.

**Benchmark.** 25 km / 30 min, normal hours, no surcharges → **$25.09** (HST included). This is the canonical test case and must always pass.

Customer-facing quotes show a ±5% range (`rangeL` / `rangeH`) — e.g. *"$23.80 – $26.40 (HST included)"*.

---

## Project structure

```
src/
├── app/
│   ├── api/
│   │   ├── fare/          ← Fare calculation endpoint (POST)
│   │   ├── health/        ← Health check / smoke-test target (GET)
│   │   ├── webhook/       ← Twilio inbound messages (main entry point)
│   │   └── worker/        ← QStash job processor
│   └── page.tsx
├── lib/
│   ├── customer/          ← Conversation turn (turn.ts), shell (handler.ts), intent extraction, state machine
│   ├── dispatcher/        ← Dispatcher commands + handler
│   ├── fare/              ← Pure fare calculator (no side effects)
│   ├── geofence/          ← GTA geofence validator (ray-casting)
│   ├── landmarks/         ← GTA landmark lookup (Pearson, Union, Billy Bishop…)
│   ├── maps/              ← Google Maps (geocoding, distance matrix)
│   ├── qstash/            ← QStash publish client + signature verification
│   ├── ratelimit/         ← Per-phone rate limiting (Upstash Redis)
│   ├── supabase/          ← Supabase service-role client + data access (server-side only)
│   ├── twilio/            ← Twilio client + sendWhatsApp + signature validation
│   ├── validation/        ← Zod schemas for webhook + fare API input
│   ├── webhook/           ← Shared processor used by /api/webhook + /api/worker
│   ├── config.ts          ← Required env var validation (throws at load)
│   ├── logger.ts          ← Structured JSON logger with phone masking
│   └── retry.ts           ← withRetry() exponential backoff wrapper
└── types/
    └── index.ts           ← All shared TypeScript types (single source of truth)

__tests__/
└── unit/                  ← Pure function tests (Vitest)

scripts/
├── chat.ts                ← Local chat with the customer flow (npm run chat)
└── smoke.ts               ← Post-deploy smoke tests

supabase/
└── migrations/            ← Supabase SQL migrations
```

Key types in `src/types/index.ts`: `BookingRecord`, `CustomerRecord`, `DispatcherState`, `ConversationState`, `FareInput`, `FareResult`, `RouteResult`, `TwilioWebhookPayload`, `BookingStatus`.

---

## Scripts

```bash
npm run dev            # local dev server
npm run build          # production build
npm run lint           # ESLint
npm run typecheck      # TypeScript check
npm run test           # unit tests (Vitest) — fast, no network
npm run test:watch     # watch mode
npm run test:coverage  # coverage report
npm run test:e2e       # E2E tests (Playwright, needs STAGING_URL)
npm run smoke          # post-deploy smoke against /api/health (needs STAGING_URL)
npm run chat           # chat with the customer flow in your terminal (see below)
```

Do not mock Supabase or Twilio in unit tests — use MSW in integration tests instead.

### Trying the customer flow locally (`npm run chat`)

Type messages as a customer and see Pronto's replies, without WhatsApp, Supabase or a deploy. It runs the real conversation turn (`decideTurn`) with real model extraction (whatever `INTENT_MODEL` picks) and real Google Maps, and keeps the conversation in memory.

- Needs the key for `INTENT_MODEL` in `.env.local`: `ANTHROPIC_API_KEY` by default, or `GOOGLE_GENERATIVE_AI_API_KEY` with `INTENT_MODEL=google:<model>`. `GOOGLE_MAPS_API_KEY` is optional: without it (or with `--fake-maps`), every address resolves and every route is 25 km / 30 min.
- Commands: `/pin [lat,lng]`, `/state`, `/reset`, `/name [name]`, `/offduty`, `/help`, `/quit`.
- `npm run chat -- --logs` also shows the app's info logs. Warnings and errors (e.g. a failed model call) always show.
- Piped input works for quick repeatable checks: `printf 'hi\nSam\na ride\n' | npm run chat`.

### Testing on staging with one phone (customer mode)

Set `CUSTOMER_MODE=on` in Vercel (the Production environment, which staging uses) and rerun the staging workflow. From the duty phone, start a message with `c:` to send it as a customer from that same number:

```
c: Hello I need a ride to Terminal 1     ← customer; the reply is marked 🧪 Customer view
c: 100 King St W                         ← customer
CONFIRM 1                                ← dispatcher, as usual
```

Dispatcher commands and 📍 pins from the duty phone work as usual. Customer mode only works while `TWILIO_WHATSAPP_NUMBER` is the Twilio sandbox number (+1 415 523 8886), so it switches itself off on a real WhatsApp Business number even if the variable is left set. Test bookings are saved under the duty phone's number.

Fastest to slowest: unit tests and the scripted conversations (`npx vitest run conversation-scripts`, no network) → `npm run chat` (real model and Maps) → WhatsApp against staging (everything real).

---

## CI/CD

| Trigger         | Workflow          | What runs                                                |
|-----------------|-------------------|----------------------------------------------------------|
| PR to `main`    | `pr.yml`          | lint + typecheck + unit tests                            |
| PR / push to `main` | `ci.yml`      | lint + typecheck + unit tests + production build         |
| PR to `main`    | `branch-name.yml` | enforces `feature/`, `fix/`, `docs/`, … branch prefixes  |
| Merge to `main` | `staging.yml`     | full test suite + staging deploy + smoke tests           |
| Manual trigger  | `preview.yml`     | Vercel preview deploy                                    |
| Manual trigger  | `production.yml`  | type `DEPLOY` to confirm + prod deploy + smoke tests     |

Production deploys are manual by design and require an explicit confirmation step.

---

## Current status

Core customer and dispatcher flows are complete, along with production hardening: async webhook via QStash, idempotency, conversation TTL, rate limiting, Zod validation, optimistic locking, retries, structured logging, and an enforced state machine.

- **Recently shipped:** `PRT-76` — QStash reliability fixes (stable worker URL, inline fallback on enqueue failure, per-customer ordering)
- **Before go-live:** QStash project setup in Upstash, E2E + smoke coverage, verified WhatsApp Business number

Full roadmap lives in the [Pronto App Notion hub](https://www.notion.so/342b747b9e0d80efa1baed37900e324e).
