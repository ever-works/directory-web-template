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
the invoice's own `status`. A failed payment never moves a row to ACTIVE. `handleSubscriptionPaymentSucceeded`
reads a paid invoice's subscription the same way, from either Stripe invoice shape (R8, Q-071a), and never
gives a CANCELLED or EXPIRED row access back (R9, Q-071c). A created row's owner is only ever the user the
metadata names, and a paid invoice whose subscription has no row is redelivered only when its subscription's
metadata names an existing user of this site, whose subscription event will store the row (R10).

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
  each a bare id or an expanded object. When the payload names no subscription, its own `id` is used, as
  before. That covers two cases:
  - A Polar or Solidgate subscription event: the payload is the subscription, its `id` is the
    subscription id, and the row is found as before.
  - A Stripe invoice that names no subscription (a one-off invoice): its `id` is the invoice id, which
    normally matches no row, so the write takes the not-found path (R6).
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
  invoice's. On any other payload (not an invoice and naming no subscription: a Polar or Solidgate
  subscription event), the payload's `status` is the state. Stripe never
  expands the subscription in a webhook, so a Stripe failure changes no status by itself unless the
  invoice metadata marks the final failure.
- **R4. `failed` does not pause.** `mapProviderStatusToInternal` maps Solidgate's `failed` to PAUSED, but on
  a payment-failure event a `failed` status may be the payment's own; reading it as the subscription's
  would pause the row on the first failed attempt (Q-071b).
- **R5. Status write.** An unchanged status is not written, so a failed payment cannot put back a status
  that a subscription event stored after the row was read. A status change is a compare-and-set on the
  status the handler read: `updateSubscriptionIfStatus` (`apps/web/lib/db/queries/subscription.queries.ts`)
  updates `WHERE id = … AND tenant_id = … AND status = <status read>`. When no row matches (a cancellation
  stored CANCELLED in between), the change is skipped and logged, the row keeps the stored status, and the
  handler still succeeds; the history row then records no status change. `updateSubscription` (id and
  tenant only) is unchanged for the other handlers. `updatedAt` is written every time.
- **R6. A missing row** is handled as before: with `createIfMissing: false` (LemonSqueezy) the event is a
  success that changes nothing (spec 060 R15); otherwise `WebhookTargetMissingError` (`retryable: false`).
  The Stripe dispatcher goes on after that acknowledged "not found": it opens the billing issue only for a
  stored subscription and sends the failure email, because the customer's payment did fail (#1278). A
  retryable failure of the write (a database error) makes `assertPlanWrite` throw before either, and the
  event is answered 502. A failed payment never creates a row.
- **R7. History.** The `payment_failed` history row records the provider, the provider subscription id it
  looked up, and the attempt: `metadata.retry_attempt`, else the invoice's `attempt_count`, else 1.
- **R8. Payment success lookup (Q-071a).** `handleSubscriptionPaymentSucceeded` reads the subscription
  with `extractProviderSubscriptionId` too, so the `invoice.payment_succeeded` of a webhook endpoint pinned
  to an API version before 2025-03-31 (top-level `subscription`, no `parent`) finds its row as a 2025 one
  does; before, it read only `parent.subscription_details.subscription` and looked the row up with no
  subscription id. When the payload names no subscription, the lookup gets what it got before,
  `formatData(...).subscription` (normally `undefined`), so the paths that name none are unchanged
  (Q-071d). Its `payment_succeeded` history row records the subscription id it looked up, not the
  invoice id. A missing row takes the not-found path as before: with `createIfMissing: false`
  (LemonSqueezy) a success that changes nothing, otherwise `handleSubscriptionCreated`. That method now
  takes an optional `providerSubscriptionId`, and the success handler passes the subscription the invoice
  names, so the row is checked and stored under `sub_…`, not under the invoice id `in_…` (review of
  #1292): the events that follow for the subscription find it, and its next invoice does not create
  another row. Subscription events call it without that argument and are keyed on their own `id`, as
  before.

  When an invoice actually creates a row (R10): only when the invoice's own `metadata.userId` names a user
  that exists. A Stripe invoice of this site's checkout never does: the checkout writes the user id on the
  subscription (`subscription_data.metadata`), and Stripe copies it to the invoice's
  `parent.subscription_details.metadata` (`subscription_details.metadata` before 2025-03-31), which the
  service reads only to decide whether to wait for the subscription event, never as a row's owner
  (Q-071e); the invoice's own `metadata` is empty. Such an invoice, delivered before
  `customer.subscription.created` has stored its row, is answered 502 and redelivered until that event has
  stored it; the redelivery then finds the row and stores the invoice (R9). An invoice of a subscription
  this site will never store is acknowledged (R10). An invoice that does create a
  row (one an integration made with `metadata.userId`) takes the invoice's metadata `planId` (else
  STANDARD), and a `customer.subscription.created` delivered after it finds the row and leaves it as
  stored ("Subscription already exists"); `customer.subscription.updated` then writes the plan
  (out-of-order events, #1279). The #1292 text said an invoice creates its row on this path, and its test
  put the user id on the invoice's own metadata, which the checkout never does (corrected in #1294).
- **R9. Payment success status (Q-071c).**
  - A CANCELLED or EXPIRED row keeps its status: an invoice paid after the subscription ended (a final or
    proration invoice, or a late delivery) does not give access back. Before, every paid invoice wrote
    ACTIVE whatever the row held.
  - Any other row (PENDING, PAUSED, ACTIVE) becomes ACTIVE.
  - As in R5, an unchanged status is not written, and a status change is a compare-and-set on the status
    the handler read (`updateSubscriptionIfStatus`). When no row matches (a cancellation stored CANCELLED
    in between), a warning is logged, the stored status stays, and the handler still succeeds.
  - The invoice's details (`endDate` and `periodEnd` from the invoice's top-level `period_end`,
    `periodStart`, currency, amounts, invoice id and URLs, `updatedAt`) are written whatever happens to the
    status: in the same statement as a status change, else with `updateSubscription`. The history row
    records the status change this event made, none when it left the status as stored.
- **R10. Owner of a created row (#1294).** `handleSubscriptionCreated` creates a row only for the user
  the payload's metadata `userId` names, when that user exists, and stores that id as the row's owner
  (`userId: response.userId`). It never looks the customer email up: the buyer sets that address, and a
  match by email is the LemonSqueezy webhook's alone, for a verified address, which it passes as
  `metadata.userId` (spec 060 R14). When the metadata names no user, or names one that does not exist,
  nothing is inserted, and the failure is acknowledged (`WebhookTargetMissingError`, `retryable: false`),
  as spec 045 AC-8 says, with one exception:
  - A paid invoice (the success handler passes `providerSubscriptionId`) whose subscription's metadata
    names an existing user of this site fails as retryable (`SubscriptionRowPendingError`): Stripe gets
    502 and redelivers the invoice, because that subscription's event will store the row (R8). The
    subscription's metadata is the user id this site's checkout wrote (`subscription_data.metadata`), as
    the invoice carries it (`extractSubscriptionMetadataUserId`, `lib/payment/stripe-payload-refs.ts`):
    `parent.subscription_details.metadata.userId` on API versions from 2025-03-31,
    `subscription_details.metadata.userId` before (filled for invoices created on or after 2023-06-29), or
    the `metadata` of an expanded subscription object. The user is looked up by id
    (`getUserByIdStrict`). Its message names that user and says the subscription event stores the row.
  - Any other paid invoice (its subscription's metadata names no user, or one that does not exist: a
    subscription made in the Stripe dashboard, or another product on the same Stripe account, which the
    direct route also receives) is acknowledged, as before, so a subscription this site will never store
    causes no redelivery.

  Before, the shared service looked the customer email up too, but only to decide whether to attempt the
  insert of a row with no `userId` (or with a `userId` that names no user), which the database refused as
  a retryable error (NOT NULL, or the foreign key to `users`). So a Stripe invoice of this site's checkout
  was redelivered only when its `customer_email` happened to match a user, and acknowledged otherwise,
  losing its period and invoice details, while an invoice of a subscription made elsewhere was redelivered
  whenever its email matched. A subscription event with a stale metadata `userId` and a matching email was retried
  until the provider gave up; it is now acknowledged. Only the Stripe dispatcher reads `retryable`: the
  LemonSqueezy webhook redelivers every failure, and Polar and Solidgate do not read the result.

## 4. Providers

| Provider | Payload | Lookup before | Lookup now | Status before | Status now |
| --- | --- | --- | --- | --- | --- |
| Stripe | the invoice | invoice id, never found | the invoice's subscription (R1) | not reached | R2 |
| LemonSqueezy | adapter invoice: `id` and `parent` are the subscription | subscription | subscription | ACTIVE from any status, PAUSED on `final_failure` | R2; its invoice `status` is never read as the state |
| Polar | a subscription, or an object with `subscription` | `data.id` | `data.subscription.id` when present, else `data.id` | ACTIVE from any status, PAUSED on `past_due` | R2 |
| Solidgate | passed through (`subscription_payment_failed`) | `data.id` | `data.id` unless the payload names a subscription | as Polar | R2, `failed` excluded (R4) |

Polar and Solidgate do not read the write's result, so a missing row stays a logged no-op for them.

The payment-success lookup (R8):

| Provider | Payload | Lookup before | Lookup now |
| --- | --- | --- | --- |
| Stripe, API 2025 and later | the invoice, `parent.subscription_details.subscription` | the subscription | the subscription |
| Stripe, before 2025-03-31 | the invoice, top-level `subscription` | `undefined` | the subscription |
| Stripe, either version | an invoice that names no subscription | `undefined` | `undefined` (Q-071d) |
| LemonSqueezy | adapter invoice: `parent` is the subscription | subscription | subscription |
| Polar | a subscription, or an object with `subscription` | `undefined` | `data.subscription.id` when present (as on a failure), else `undefined` |
| Solidgate | passed through (`subscription_payment_succeeded`) | `undefined` | `undefined` unless the payload names a subscription |

A lookup with `undefined` never finds a row: drizzle passes it to postgres.js as a parameter, which
rejects it (`UNDEFINED_VALUE`), so the write fails as retryable (Q-071d). The status rule (R9) applies
to every provider. No Polar event reaches this
handler today: the provider map's `subscription.payment_succeeded` and `invoice.paid` are not events
Polar sends (`docs/api/polar-deep-dive.md`).

## 5. Tests

- Unit (`test:unit`): `apps/web/lib/payment/__tests__/stripe-invoice-payment-failed.spec.ts` runs the real
  Stripe dispatcher and service over in-memory stubs with `invoice.payment_failed` payloads in the shape of
  API version `2025-07-30.basil` (the version `stripe-provider.ts` pins) and the pre-2025 shape: lookup by
  either subscription reference, every non-active status kept, the final-failure and expanded-subscription
  rules, the invoice `status` ignored, the acknowledged "not found" that still emails (#1278), a database
  error answered 502, and LemonSqueezy, Polar and Solidgate payloads through the shared service. 12 of its
  first 18 tests fail on the code before #1291. Three more (review of #1291) run a cancellation (the real
  cancel handler) between the failure handler's read and its write: the row stays CANCELLED and the
  webhook still answers 200; they fail on the unconditional write.
- Unit: `apps/web/lib/db/queries/__tests__/update-subscription-if-status.spec.ts` renders the real drizzle
  condition of `updateSubscriptionIfStatus` (id, tenant and status) and checks that `updateSubscription`
  still matches on id and tenant only.
- `stripe-plan-write-dispatch.spec.ts` now asserts the stored row is updated for a failed payment, and
  `lemonsqueezy-webhook-followups.spec.ts` checks the new "not found" message.
- Unit (R8, R9): `apps/web/lib/payment/__tests__/stripe-invoice-payment-succeeded.spec.ts` runs the real
  Stripe dispatcher and service over in-memory stubs (the lookup stub rejects an `undefined` id as
  postgres.js does) with `invoice.payment_succeeded` payloads in both shapes: the row found by either
  subscription reference (a bare id or an expanded object), set ACTIVE by compare-and-set with the
  invoice's `period_end` and id, the history row naming the subscription, the same not-found path for both
  shapes, a row created for a paid invoice keyed on `sub_…` and found by the next invoice, a subscription
  event still keyed on its own id, a CANCELLED and an EXPIRED row kept on a pre-2025 paid invoice, no
  status write for an ACTIVE row, PENDING to ACTIVE, a cancellation stored between the read and the write
  (the real cancel handler; the compare-and-set matches nothing and the row stays CANCELLED), an invoice
  that names no subscription and Polar and Solidgate subscription payloads looked up as before, and
  LemonSqueezy and Polar payloads that name their subscription. 17 tests: 11 fail on the code before
  #1292, 9 on its first head (`531efd09b`).
- Unit (R8, R10; #1294, same file): the invoices now carry the checkout's user id where Stripe puts it
  (`parent.subscription_details.metadata`, or `subscription_details.metadata` before 2025) and keep their
  own `metadata` empty. The not-found test now expects 502 and a lookup of the checkout's user by id
  only. New: in either shape, an invoice delivered before `customer.subscription.created` is answered 502,
  the subscription event stores the row under the checkout's user, and the redelivered invoice finds it
  and stores its period; the retryable failure names that user and the subscription event; in either
  shape, a paid invoice whose subscription's metadata names no user, and one whose subscription's metadata
  names a user that does not exist, are acknowledged (200, `retryable: false`) with nothing inserted and
  no email lookup; a subscription event whose metadata names no user, or one that does not exist, is still
  acknowledged without a row and without an email lookup. The test of a row an invoice creates now says
  when that can happen (the invoice's own metadata names the user). 25 tests: 9 fail on the code before
  #1294, 8 on its first head (`033b0ea4`, which answered 502 to every such invoice). The spec 060 R14
  guard in `lemonsqueezy-webhook-followups.spec.ts` (the insert's owner stays `response.userId`) is
  unchanged.

## 6. Out of scope

- A payment-success payload that names no subscription (Q-071d).
- Taking the user id from a Stripe invoice's subscription details as a row's owner, so an invoice could
  create its row before the subscription event (Q-071e); it only decides whether the invoice waits.
- The plan of a row created from a paid invoice, and the `customer.subscription.created` that finds it
  already stored (R8, #1279).
- Out-of-order events (#1279, #1280).
- Stripe's `next_payment_attempt: null` (no retry left) as a final-failure signal: the subscription event
  Stripe sends after the last retry already carries the outcome.
