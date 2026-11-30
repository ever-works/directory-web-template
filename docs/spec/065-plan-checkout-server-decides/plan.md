---
id: spec-065-plan-checkout-server-decides-plan
title: 'Spec 065 — Plan'
sidebar_label: '065 Plan'
---

# Plan — `065-plan-checkout-server-decides`

## Approach

Mirror spec 060 (LemonSqueezy): a catalog of plan ids built from the configuration the pricing
page checks out with, and the plan taken from what is paid.

- `lib/payment/plan-price-catalog.ts` (pure): builds the Stripe price and Polar product catalogs
  from the billing configs and the plan cards, keeps sponsor-ad ids apart, drops ids configured for
  two targets, finds a plan card and resolves the Stripe trial from it.
- `lib/payment/stripe-plan-price.ts` (pure, injected lookups): a configured price first, then the
  product's `metadata.plan` through the Stripe API for an unconfigured one.
- `lib/payment/plan-checkout-config.ts`: wires the live configuration (`getCachedConfig`,
  `STRIPE_CONFIG`, `POLAR_CONFIG`, the built-in defaults, the sponsor-ad env ids) and the allowed
  return origins.
- `lib/payment/checkout-redirect.ts`, `lib/payment/checkout-ownership.ts` (pure).
- `lib/payment/stripe-paid-plan.ts`, `lib/payment/polar-paid-product.ts` (pure): the webhook side.

## Routes

- `POST /api/stripe/checkout`, `POST /api/stripe/subscription`: resolve the plan before the customer,
  trial from the card, server metadata, checked return URLs.
- `GET /api/stripe/checkout`, `GET /api/polar/checkout`: ownership.
- `POST /api/polar/checkout`: product catalog, server metadata, checked return URLs.
- Stripe dispatch (`webhook-dispatch.ts`) and Polar handlers: plan from what is paid; Polar sponsor
  detection requires a sponsor-ad product.

## Risks

- A site whose plan price is neither configured nor tagged on Stripe can no longer be checked out
  with it. The pricing page only offers configured or tagged prices, so this concerns hand-made
  requests only.
- Return origins include the host the request reached: a proxy that forwards any host to the app
  would let that host through.
