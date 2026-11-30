---
id: spec-065-plan-checkout-server-decides
title: 'Spec 065 — Plan checkouts decided by the server'
sidebar_label: '065 Plan checkouts decided by the server'
---

# Feature spec — `065-plan-checkout-server-decides`

> **Status:** in-progress · **Plan:** [`plan.md`](./plan.md) · **Tasks:** [`tasks.md`](./tasks.md)

## 1. Summary

The Stripe and Polar plan checkouts decide on the server what is sold, which plan it grants, how
long a trial lasts and where the buyer goes back to. Spec 060 did the same for LemonSqueezy.

## 2. Motivation

The routes took these from the request body:

- **Stripe** (`POST /api/stripe/checkout`, `POST /api/stripe/subscription`): any `priceId` of the
  account with `metadata.planId: 'premium'` was booked as Premium, so a $1 price or a sponsor-ad
  price bought the top plan. `trialPeriodDays` was the buyer's (Stripe accepts up to 730 days),
  and a trialing subscription counts as an active plan. The embedded route granted it without any
  condition.
- **Polar** (`POST /api/polar/checkout`): the product, the plan and every other metadata key of
  the request were forwarded. The webhook took `type: 'sponsor_ad'` and `sponsorAdId` from that
  metadata alone, so buying any plan product could mark a sponsor ad paid, renew it or cancel it.
- **Both:** `successUrl` and `cancelUrl` were used as sent, and `GET /api/stripe/checkout` /
  `GET /api/polar/checkout` returned any checkout by its id, customer details included.

## 3. Requirements

- **R1.** A Stripe plan checkout (hosted or embedded) sells only a price of one of the site's plans:
  a price of `STRIPE_CONFIG` or of a plan card (`works.yml` `pricing.plans`, then the built-in
  defaults), or a price whose product carries `metadata.plan` (dynamic pricing, spec 044). Any other
  price, a configured sponsor-ad price, an id configured for two targets or an archived price is
  refused with `400` before a customer is created.
- **R2.** A Polar plan checkout sells only a product of `POLAR_CONFIG` or of a plan card
  (`polarProductId`); any other product is refused with `400`.
- **R3.** The plan written to the checkout and subscription metadata is the plan of the price or
  product, and its name is the plan card's. The request's `metadata` is not read; Polar metadata
  carries only `userId`, `planId`, `planName`, `billingInterval` and the return URLs.
- **R4.** A Stripe trial is granted only when the request asks for one and the plan card configures
  it. Its length is the card's `trialPeriodDays`. The hosted checkout charges the card's
  `trialAmountId`, and only when the card's `isAuthorizedTrialAmount` is true. The embedded form
  gets the card's length without a trial amount, and `0` days when there is no trial.
- **R5.** `successUrl` and `cancelUrl` are kept, as sent, only when they are on the host the request
  reached, the app URL or the canonical URL; otherwise the default success or cancel page of this
  site is used.
- **R6.** `GET /api/stripe/checkout` and `GET /api/polar/checkout` answer `404` for a checkout whose
  metadata does not name the caller (`userId`, or the `id` older Stripe sessions carry).
- **R7.** The Stripe webhook books a created or updated subscription with the plan of the price it
  pays, when that price resolves to a plan; otherwise, or when the lookup fails, the event is
  processed as before.
- **R8.** The Polar webhook takes a subscription for a sponsor ad only when its metadata says so and
  its product is a configured sponsor-ad product (or the event names no product, as before). A
  sponsor-ad marker on a plan product is the plan subscription it pays for. Created and updated
  plan subscriptions are booked with the plan of their product.
- **R9.** Legitimate checkouts from the pricing page are unchanged: it sends configured prices and
  products and same-origin URLs.

## 4. Out of scope

- `GET /api/lemonsqueezy/checkout` creates a checkout without a session for the email in the query.
  It lets someone pay for another account but never grants a plan without payment, and spec 060
  already takes the plan from the paid variant.
- Enforcing `pricing.provider: manual` on the server.
- The sponsor-ad routes, which already resolve their prices on the server.

## 5. Acceptance criteria

- **AC-1.** A hosted or embedded Stripe checkout with an unknown price, a sponsor-ad price or an
  archived price answers `400`.
- **AC-2.** A Stripe checkout of the Standard price with `metadata.planId: 'premium'` and
  `trialPeriodDays: 730` creates a session for Standard with the card's trial.
- **AC-3.** A Polar checkout with `metadata: { type: 'sponsor_ad', sponsorAdId }` forwards neither key,
  and a webhook event with that marker on a plan product is booked as that plan.
- **AC-4.** A return URL on another host becomes the default page; a same-origin one keeps
  `{CHECKOUT_SESSION_ID}` unencoded.
- **AC-5.** Another user's checkout id gets `404` from both GET routes.

## 6. Test plan

Unit: `apps/web/lib/payment/__tests__/plan-price-catalog.spec.ts`, `stripe-plan-price.spec.ts`,
`checkout-redirect.spec.ts`, `checkout-ownership.spec.ts`, `stripe-paid-plan.spec.ts`,
`polar-paid-product.spec.ts`, `stripe-checkout-wiring.spec.ts`, `polar-checkout-wiring.spec.ts`.
