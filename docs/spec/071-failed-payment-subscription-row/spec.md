---
id: spec-071-failed-payment-subscription-row
title: Spec 071 — A failed subscription payment updates the right plan row
sidebar_label: 071 Failed payment plan row
---

# Feature spec — `071-failed-payment-subscription-row`

> **Status:** in-progress · **Plan:** none (one handler) · **Tasks:** none

## 1. Summary

`WebhookSubscriptionService.handleSubscriptionPaymentFailed`
(`apps/web/lib/services/webhook-subscription.service.ts`) finds the plan row by the subscription a
failed-payment event names, and decides the row's new status from the subscription's state, never from
the invoice's own `status`. A failed payment never moves a row to ACTIVE.

## 2. Motivation

Issue #1285, found in the review of #1278. The handler looked the row up by `formatData(data).subscriptionId`,
which is the payload's `id`. Stripe's `invoice.payment_failed` carries the invoice, so that id is the
invoice id (`in_…`): a Stripe payment failure never found the stored row and never updated it. The billing
issue (spec 051) and the payment-success handler already read the invoice's subscription instead.

Once the row is found, the old rule wrote ACTIVE unless the event had `metadata.final_failure` or
`status === 'past_due'`. On an invoice, `status` is the invoice's own (`draft`, `open`, `paid`,
`uncollectible`, `void`), never `past_due`, so every Stripe failure would have written ACTIVE, and a
PAUSED, CANCELLED, EXPIRED or PENDING row (a first invoice that failed) would have been given access back.

## 3. Requirements

- **R1. Lookup.** The provider subscription id is read with `extractProviderSubscriptionId`
  (`apps/web/lib/payment/stripe-payload-refs.ts`), the reader the billing issue already uses: the
  top-level `subscription` (Stripe API versions before 2025-03-31), then
  `parent.subscription_details.subscription` (2025 and later; the LemonSqueezy adapter sets it too),
  each a bare id or an expanded object. A payload that names no subscription is the subscription itself
  (a Polar or Solidgate subscription event), and its `id` is used, as before.
- **R2. Status.**
  - A row that is not ACTIVE keeps its status.
  - An ACTIVE row becomes PAUSED when the event marks the final attempt (`metadata.final_failure`) or
    when the subscription's own state is `past_due`, `unpaid` or `paused`.
  - Otherwise an ACTIVE row stays ACTIVE: the provider retries the payment, and the subscription events
    that follow (Stripe's `customer.subscription.updated` to `past_due`, `customer.subscription.deleted`)
    carry the outcome, which `handleSubscriptionUpdated` and `handleSubscriptionCancelled` store.
- **R3. The subscription's state** is the `status` of an expanded subscription object on the event
  (top-level `subscription` or `parent.subscription_details.subscription`). On an invoice (`object:
  'invoice'`, or a payload that names its subscription) there is no other source: its `status` is the
  invoice's. On a payload that names no subscription, the payload's `status` is the state. Stripe never
  expands the subscription in a webhook, so a Stripe failure changes no status by itself unless the
  invoice metadata marks the final failure.
- **R4. `failed` does not pause.** `mapProviderStatusToInternal` maps Solidgate's `failed` to PAUSED, but on
  a payment-failure event a `failed` status may be the payment's own; reading it as the subscription's
  would pause the row on the first failed attempt (Q-071b).
- **R5. Status write.** The status is written only when it changes, so a failed payment cannot put back a
  status that a subscription event stored after the row was read. `updatedAt` is written every time.
- **R6. A missing row** is handled as before: with `createIfMissing: false` (LemonSqueezy) the event is a
  success that changes nothing (spec 060 R15); otherwise `WebhookTargetMissingError` (`retryable: false`).
  The Stripe dispatcher still goes on after that acknowledged "not found": it opens the billing issue only
  for a stored subscription and sends the failure email, because the customer's payment did fail (#1278).
  A failed payment never creates a row.
- **R7. History.** The `payment_failed` history row records the provider, the provider subscription id it
  looked up, and the attempt: `metadata.retry_attempt`, else the invoice's `attempt_count`, else 1.

## 4. Providers

| Provider | Payload | Lookup before | Lookup now | Status before | Status now |
| --- | --- | --- | --- | --- | --- |
| Stripe | the invoice | invoice id, never found | the invoice's subscription (R1) | not reached | R2 |
| LemonSqueezy | adapter invoice: `id` and `parent` are the subscription | subscription | subscription | ACTIVE from any status, PAUSED on `final_failure` | R2; its invoice `status` is never read as the state |
| Polar | a subscription, or an object with `subscription` | `data.id` | `data.subscription.id` when present, else `data.id` | ACTIVE from any status, PAUSED on `past_due` | R2 |
| Solidgate | passed through (`subscription_payment_failed`) | `data.id` | `data.id` unless the payload names a subscription | as Polar | R2, `failed` excluded (R4) |

Polar and Solidgate do not read the write's result, so a missing row stays a logged no-op for them.

## 5. Tests

- Unit (`test:unit`): `apps/web/lib/payment/__tests__/stripe-invoice-payment-failed.spec.ts` runs the real
  Stripe dispatcher and service over in-memory stubs with `invoice.payment_failed` payloads in the shape of
  API version `2025-07-30.basil` (the version `stripe-provider.ts` pins) and the pre-2025 shape: lookup by
  either subscription reference, every non-active status kept, the final-failure and expanded-subscription
  rules, the invoice `status` ignored, the acknowledged "not found" that still emails (#1278), a database
  error answered 502, and LemonSqueezy, Polar and Solidgate payloads through the shared service. 12 of its
  18 tests fail on the previous code.
- `stripe-plan-write-dispatch.spec.ts` now asserts the stored row is updated for a failed payment, and
  `lemonsqueezy-webhook-followups.spec.ts` checks the new "not found" message.

## 6. Out of scope

- `handleSubscriptionPaymentSucceeded` reads only `parent.subscription_details.subscription`, so it misses
  the row of a pre-2025 invoice (Q-071a).
- Out-of-order events (#1279, #1280).
- Stripe's `next_payment_attempt: null` (no retry left) as a final-failure signal: the subscription event
  Stripe sends after the last retry already carries the outcome.
