---
id: spec-073-one-time-checkout-invoice
title: Spec 073 — A one-time checkout gets a Stripe invoice
sidebar_label: 073 One-time checkout invoice
---

# Feature spec — `073-one-time-checkout-invoice`

> **Status:** in-progress · **Plan:** none (one route, one helper, the event map) · **Tasks:** none

## 1. Summary

`POST /api/stripe/checkout` asks Stripe for a post-payment invoice whenever it creates a Checkout Session
in `mode: 'payment'` (a `one_time` plan, the route's default mode). The invoice carries the plan in its
metadata and the directory's `work_id`, so the platform relay can route its events. Subscription sessions
are unchanged. A Stripe invoice that names no subscription is not treated as a subscription payment.

## 2. Motivation

Stripe creates an invoice on its own only for subscriptions. A payment-mode Checkout Session creates no
invoice unless it sends `invoice_creation`, so a buyer of a one-time plan got a bare receipt and the
seller had no invoice to account for the sale. Three ever.co lifetime sales went through that way and had
to be invoiced by hand; the ever.co checkout was fixed in
[ever-co/website#882](https://github.com/ever-co/website/pull/882), and this is the same fix for the
directory checkout.

Once a one-time payment has an invoice, Stripe also sends `invoice.payment_succeeded` for it. The event map
turned every `invoice.payment_succeeded` into `subscription_payment_succeeded`, whose handler looks the plan
row up by the invoice's subscription. An invoice that names none was looked up with `undefined`, failed as
retryable, and was answered 502 and redelivered by Stripe for up to three days (Q-071d); it would also
have sent the "subscription payment" email for a one-time purchase.

## 3. Requirements

- **R1. Invoice in payment mode.** When the route creates a session in `mode: 'payment'`, the params carry
  `invoice_creation: { enabled: true, invoice_data: { metadata: { userId, planId, planName } } }`
  (`applyPaymentInvoiceConfig`, `apps/web/app/api/stripe/checkout/helpers.ts`).
- **R2. Never in subscription mode.** A `mode: 'subscription'` session carries no `invoice_creation`:
  Stripe invoices a subscription every period and rejects the parameter outside payment mode. The
  sponsor-ad checkouts are subscriptions and do not change.
- **R3. Seller details from the account.** No tax ID, footer or custom fields are set in code. The Stripe
  account's invoice settings (default tax ID, seller address, email domain, footer) supply them, so they
  change without a deploy.
- **R4. Routing key.** `stampWorkId` (`apps/web/lib/payment/work-metadata.ts`) also stamps `work_id` into
  `invoice_creation.invoice_data.metadata` when the caller built that bag (and never adds one it did not):
  an invoice's events carry only the invoice's own metadata, and `extractRelayWorkId` reads it there.
- **R5. A subscription-less invoice is not a subscription payment.** `mapStripeEventToWebhookResult`
  (`apps/web/lib/payment/lib/providers/stripe-event-map.ts`) maps `invoice.payment_succeeded` /
  `invoice.payment_failed` to `subscription_payment_succeeded` / `subscription_payment_failed` only when
  the invoice names a subscription (`extractProviderSubscriptionId`: top-level `subscription` before API
  2025-03-31, `parent.subscription_details.subscription` after). Otherwise the result keeps the Stripe
  event type, which `dispatchWebhookEvent` acknowledges without a write or an email. The one-time
  payment itself is still handled by `payment_intent.succeeded` / `payment_intent.payment_failed`, as
  before.

## 4. Out of scope

- **The bare PaymentIntent route.** `POST /api/stripe/payment-intent` (`StripeProvider.createPaymentIntent`,
  `paymentIntents.create`) can never produce an invoice. Nothing in the app calls it (only API e2e guards
  and the sample code on the help page), so it is left as it is; see Q-073a.
- Invoices for purchases made before this change (issue them by hand in Stripe if needed).
- Polar, LemonSqueezy and Solidgate checkouts.

## 5. Acceptance criteria

- **AC-1.** A `one_time` checkout sends `invoice_creation.enabled === true` with the plan metadata and,
  on a platform-provisioned site, `work_id`; no `account_tax_ids` or `footer`
  (`apps/web/lib/payment/__tests__/stripe-checkout-invoice.spec.ts`).
- **AC-2.** A `subscription` checkout sends no `invoice_creation` (same spec).
- **AC-3.** `stampWorkId` stamps `invoice_creation.invoice_data.metadata` and adds no `invoice_creation`
  of its own (`work-metadata.spec.ts`).
- **AC-4.** `invoice.payment_succeeded` / `invoice.payment_failed` without a subscription keep their own
  type; with a subscription in either Stripe shape they map to the subscription types as before
  (`stripe-checkout-invoice.spec.ts`).
- **AC-5.** Each new test fails on the code before this change.

## 6. Related

- Spec 045 (shared Stripe webhook relay) and `work-metadata.ts`.
- Spec 071, Q-071d (a payment-success payload that names no subscription).
- Spec 065 (the server decides the plan from the price).
