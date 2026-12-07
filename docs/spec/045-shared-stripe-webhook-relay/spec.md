---
id: spec-045-shared-stripe-webhook-relay
title: Spec 045 — Shared Stripe webhook relay
sidebar_label: 045 Shared Stripe relay
---

# Feature spec — `045-shared-stripe-webhook-relay`

## 1. Summary

Platform-provisioned directories accept Stripe events from the Ever Works shared
relay through an authenticated site-side endpoint and run the same fulfilment
handlers as the legacy direct Stripe webhook.

## 2. Motivation

Stripe's live endpoint quota cannot support one endpoint per directory. A shared
platform endpoint can route by `metadata.work_id`, but each directory still needs
a fail-closed authenticated boundary and exactly one fulfilment implementation.

## 3. Goals

- Reuse the direct Stripe webhook's existing fulfilment handlers.
- Authenticate relay deliveries with the existing platform-to-site HMAC channel.
- Request a relay retry when fulfilment fails, and deduplicate only successes.
- Preserve the direct Stripe route throughout the migration.

## 4. Non-Goals

- Creating or configuring Stripe endpoints; that is a platform operations task.
- Replacing handler-level durable idempotency with the per-pod burst deduplicator.
- Changing payment products, prices, tax configuration, or checkout UX.

## 5. User Stories

As a directory operator, I want purchases fulfilled through one shared relay so
that my directory does not consume its own Stripe webhook slot.

As a buyer, I want transient fulfilment failures retried so that an acknowledged
payment is not left unfulfilled.

## 6. Acceptance Criteria

- [x] AC-1: the direct route and relay route call one shared dispatcher.
- [x] AC-2: missing or invalid platform HMAC never dispatches an event.
- [x] AC-3: failed dispatch returns a retryable response and is not remembered.
- [x] AC-4: successful repeated event ids are treated as duplicates.
- [x] AC-5: payment email amounts are formatted from cents before rendering.
- [x] AC-6: the legacy direct Stripe endpoint remains present.
- [x] AC-7: the direct Stripe endpoint answers 502 when dispatch reports a failed
      handler, so Stripe redelivers the event, as the relay route does (T-3031).
- [x] AC-8: a plan subscription write that fails for a reason a redelivery can fix
      (a database error) fails the dispatch, so both Stripe routes answer 502; a
      write whose subscription row or user does not exist is acknowledged. The one
      exception is a paid invoice whose subscription has no row yet and whose
      subscription's metadata names an existing user of this site: it is retryable,
      because that subscription's event will store the row. Any other such invoice
      is acknowledged (spec 071 R10, #1294).

## 7. Out-of-Scope Considerations

Durable cross-pod event idempotency remains the responsibility of the existing
payment and subscription writes. A persistent event ledger would be a separate
data-model change.

## 8. UX Notes

No visible UI or localisation change.

## 9. Data & API Surface

`POST /api/stripe/platform-webhook` accepts the raw Stripe event JSON and requires
`Authorization: Bearer <HMAC>` plus `x-platform-ts`. The HMAC input includes the
timestamp from `x-platform-ts`, the raw-body SHA-256 digest, and the directory
Work id. Success returns 200; an invalid HMAC returns 401; a missing or mismatched
event Work id returns 409; transient fulfilment failure returns 502 so the
platform retries. Status 503 remains reserved for an unprovisioned platform-sync
channel.

`POST /api/stripe/webhook` (the direct route, signed by Stripe) answers from the
same dispatch result (T-3031): 200 `{ received: true }` when every handler
succeeded, and 502 `{ received: false, retry: true }` when one failed, so Stripe
redelivers the event. Before T-3031 it answered 200 whatever the dispatch
reported. A missing or invalid Stripe signature still answers 400.

A plan write in `WebhookSubscriptionService` catches its own errors and returns
`{ success: false }` with `retryable`. The dispatcher reads that result through
`assertPlanWrite` (`lib/payment/relay-fulfilment.ts`). A failure marked
`retryable: false` is logged and the event acknowledged, as before: the event names
a subscription row (cancel, payment failed, trial ending) or a user (new
subscription) that does not exist, and a redelivery would meet the same answer.
Any other failure, such as a database error, or one that omits `retryable`, fails
the dispatch, so both Stripe routes answer 502 and the relay does not remember the
event. A failed write, retryable or not, stops the handler before its email. The
exception is a failed payment whose write is acknowledged with `retryable: false`
(no row is stored for its subscription): the customer's payment did fail whether or
not a row is stored, so the handler goes on to the billing issue (opened only for a
stored subscription) and the email. A retryable failure of that write (a database
error) makes `assertPlanWrite` throw before either, so neither runs and the event is
answered 502. That write finds the row by the invoice's subscription, not by the
invoice id (spec 071, #1285). The email is attempted after
a successful write; a send that fails is logged and the event still acknowledged
(`reportNotificationFailure`), so that email can still be lost. Until the review of
#1277 the dispatcher did not read this result, so a failed plan write was answered
200, never retried, and its email still sent.

## 10. Plugin / Adapter Impact

No new adapter. Both routes reuse the existing payment-provider event mapping and
fulfilment services.

## 11. Risks & Open Questions

- A handler may partly complete before failing; durable writes must remain
  idempotent, as they already must be for Stripe retries.
- In-memory deduplication is intentionally per pod and bounded; it is not the
  durable correctness boundary.

## 12. Acceptance Test Plan

Node tests cover retry/deduplication and amount formatting;
`lib/payment/__tests__/stripe-plan-write-dispatch.spec.ts` runs the real dispatcher
and plan service over an in-memory database for AC-8. Playwright API tests
prove unauthenticated and fabricated-HMAC relay requests fail closed.

## 13. References

- Related spec: [004 payment providers](../004-payment-providers/spec.md)
- Platform rollout runbook: `EVER_WORKS_STRIPE_WEBHOOK_RELAY.md` in the private
  `ever-works/workspace` repository.
