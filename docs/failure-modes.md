# Pronto — Failure Modes & Graceful Degradation

_PRT-41 — last updated 2027-01-01 (PRO-105: rate limiter fails open)_

`/api/webhook` returns HTTP 200 to Twilio unconditionally. Non-200 responses cause Twilio to retry the webhook, which would duplicate bookings and compound any outage. `/api/worker` returns 503 to QStash only for temporary failures that are safe to retry (see [QStash retries](#qstash-retries-pro-82)).

---

## External dependencies

| Dependency | Used for | Failure mode |
|---|---|---|
| Supabase | Conversation state, bookings, customers, dispatcher state | DB error / connection refused |
| Google Maps | Geocoding, route distance + duration | Timeout (>5 s per attempt), API quota, network error |
| Twilio | Outbound WhatsApp messages | 5xx from Twilio API, network error |
| Upstash QStash | Async webhook delivery | Enqueue failure |
| Upstash Redis | Per-phone rate limiting | Connection error (falls back to in-memory) |

---

## Failure scenarios

### Supabase unavailable

**Trigger:** DB connection refused, network partition, or Supabase outage.

**Behaviour:**
- Any Supabase call throws a JS `Error`.
- The data layer throws a JS `Error` with the Supabase error as its `cause`, so the processor can tell a connection failure from a bad query.
- The customer handler propagates the error up.
- **Via QStash, with attempts left:** if the failure is temporary and nothing was written yet, `processor.ts` releases the `MessageSid` claim and the worker returns 503. QStash delivers the message again (up to 3 retries). The customer hears nothing until the retry replies.
- **Otherwise** (last attempt, inline processing, a permanent error, or a booking submission that may have committed): `processor.ts` sends the customer _"We're experiencing a brief outage — please try again in a few minutes 🙏"_, then re-throws so the worker logs it, and the worker returns 200.

**Recovery:** A short blip recovers on a QStash retry. For a longer outage the customer resends when Supabase recovers. No state corruption: a retry only happens when the failed write never happened.

---

### Two messages race at confirmation (PRO-79)

**Trigger:** the customer's "yes" and another message are processed at the same time, or the "yes" is delivered twice.

**Behaviour:**
- The booking and the conversation's move to `confirmed` are written together by the `submit_booking` SQL function, in one transaction, checked against the conversation `version` the turn loaded.
- If another message changed the conversation first, nothing is written: no booking. The app gets a `ConversationVersionError`, and the processor drops the message as it does for any concurrent write.
- A second "yes" for the same version finds the conversation already `confirmed`, so it can't book again.

**Recovery:** None needed. At most one booking exists per confirmation.

---

### Google Maps timeout or unavailable

**Trigger:** Maps API takes >5 s per attempt, quota exhausted, or network error.

**Behaviour:**
- Each `fetch` in `maps/client.ts` has a 5 s `AbortSignal.timeout`.
- `withRetry` retries up to 3× (exponential backoff). `TimeoutError` and `TypeError` are both retryable.
- After all retries exhausted, the Maps function throws.
- In `buildAndShowConfirmation`, geocoding and `getRoute` calls are wrapped in `try/catch` — any error is treated as a null result.
- When route is null the customer receives: _"Sorry, I couldn't calculate the route right now. Could you confirm your addresses? Reply yes to retry or type a corrected address."_
- No booking is created. Conversation stage stays at `awaiting_confirm`, so the customer can retry.

**Recovery:** Customer replies "yes" to retry fare calculation once Maps recovers.

---

### Twilio outbound send failure

**Trigger:** Twilio 5xx, network error sending a WhatsApp message.

**Behaviour:**
- `sendWhatsApp` is wrapped with `withRetry` (3 attempts, exponential backoff). 4xx errors are not retried.
- If all retries fail, the send throws. A failed **reply** is not retried through QStash: the conversation was already saved, so running the message again would apply it twice.
- **During booking flow:** `submitBooking` treats the dispatcher notification send separately — failure is caught and logged, booking stays in DB with `dispatcher_notified = false`. The customer still gets their confirmation reply (it uses a separate send call).
- **Recovery of un-notified bookings:** When the dispatcher sends `QUEUE` or goes `ON DUTY`, all `pending` bookings with `dispatcher_notified = false` are surfaced and marked as notified.

---

### QStash enqueue failure

**Trigger:** `QSTASH_TOKEN` is set but the Upstash API is unreachable when the webhook arrives.

**Behaviour:**
- `enqueueWebhookJob` throws.
- `/api/webhook` logs the error and processes the message inline instead (PRT-76), then returns HTTP 200 to Twilio.
- Inline processing is a single attempt: a failure there sends the outage message and isn't retried.

---

### Upstash Redis unavailable (rate limiting)

**Trigger:** `UPSTASH_REDIS_REST_URL` / `UPSTASH_REDIS_REST_TOKEN` are set but Redis is unreachable (e.g. the database was deleted, as on staging on 2027-01-01).

**Behaviour:**
- `checkRateLimit` catches the Redis error, logs _"Rate limit check failed — using the in-memory limiter"_ (warn, phone masked) and falls back to the in-process `Map` store (PRO-105). Before PRO-105 this document said so but the code didn't: the error escaped and the customer got no reply.
- Rate limits continue to work per-instance but are not coordinated across serverless instances.
- No customer impact during the outage beyond slightly relaxed per-instance limits.

---

## HTTP 200 guarantee (Twilio)

`/api/webhook` always returns TwiML 200, even on errors: try/catch around `enqueueWebhookJob` and `processWebhookPayload`. This prevents Twilio from retrying webhooks.

## QStash retries (PRO-82)

`/api/worker` returns 503, so QStash retries, only when **all** of these hold:

1. **The failure is temporary.** `isTransient()` in `src/lib/webhook/failures.ts` accepts network errors, timeouts, HTTP 5xx and 429, Supabase connection, pool and restart errors, and deadlocks. Anything it doesn't recognise counts as permanent.
2. **Nothing a second run would repeat has been written.** If submitting a booking fails, the handler throws `CommittedWriteError`, which is never retried: the transaction may have committed before the response was lost. A failed reply send isn't retried either.
3. **QStash has attempts left.** Jobs are published with `retries: 3`, and the worker reads `Upstash-Retried`; 3 means the last attempt.
4. **The `MessageSid` claim was released.** Otherwise the retry would be dropped as a duplicate.

On a retry the message skips rate limiting, since it was already counted on its first delivery. Everything else returns 200, as before.
