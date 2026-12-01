---
id: spec-004-payment-providers
title: 'Spec 004 — Payment Providers'
sidebar_label: '004 Payment Providers'
---

# Feature spec — `004-payment-providers`

> **Status:** Shipped (Stripe, LemonSqueezy, Polar). Retroactive spec.
> **Future direction:** migrate to plugin architecture per
> [`002-plugin-architecture`](../002-plugin-architecture/spec.md).

## 1. Summary

Support **Stripe**, **LemonSqueezy**, and **Polar** as payment providers
for directory monetisation features (sponsorships, paid listings,
subscriptions). All three providers can be enabled simultaneously; the
admin chooses which one is the default checkout flow.

## 2. Motivation

- Different geographies / regulatory regimes prefer different payment
  processors.
- Some adopters prefer merchant-of-record (MoR) providers like
  LemonSqueezy or Polar to avoid handling tax themselves.
- A single, abstracted payment surface keeps invoice / receipt / webhook
  handling consistent across providers.

## 3. Goals

- A `PaymentProvider` interface in
  [`apps/web/lib/payment/`](../../apps/web/lib/payment) that all three
  implementations share.
- Provider selection via env / admin UI.
- Webhook endpoints under `apps/web/app/api/webhooks/{stripe,lemon,polar}/`.
- Subscription model unified across providers (active / past_due /
  cancelled / trialing).
- Test mode toggles per provider.

## 4. Non-Goals

- Adding additional providers (Paddle, Mollie, etc.) — future specs.
- Cryptocurrency payments — future spec.

## 5. User Stories

```text
As an admin, I want to choose Stripe vs LemonSqueezy for checkout so I
can pick the one that fits my tax setup.

As a sponsor, I want a clear receipt regardless of which provider
processed my payment.
```

## 6. Acceptance Criteria

- [x] AC-1: Stripe checkout works end-to-end (test mode).
- [x] AC-2: LemonSqueezy checkout works end-to-end (test mode).
- [x] AC-3: Polar checkout works end-to-end (test mode).
- [x] AC-4: Webhook signatures verified for each provider.
- [x] AC-5: Subscription status mapped to a unified `SubscriptionStatus`.
- [x] AC-6: Pricing page (`/pricing`) renders provider-agnostic UI.
- [x] AC-7: Admin sponsorships page lists transactions across providers.
- [x] AC-8: The public sponsor slots (`GET /api/sponsor-ads`) show a sponsorship only
      inside its paid window: status `active` and `endDate` not past (a missing
      `endDate` still shows). A renewal moves `endDate` forward, so a paying sponsor
      stays. Rule: `apps/web/lib/sponsor-ads/live-window.ts`.
- [x] AC-9: The daily subscription-expiration job (`/api/cron/subscription-expiration`,
      and the `subscription-expired-cleanup` job of the local scheduler) sets every
      `active` sponsor ad whose `endDate` has passed to `expired` and reports the count.
      An ad past its `endDate` does not block a new sponsorship for the same item, even
      before that run. Rule: `isSponsorAdDueForExpiry` in the same file.
- [x] AC-10: A new sponsor ad (`POST /api/sponsor-ads/user`) is stored under the
      tenant it was created on, so checkout, the owner's list, the admin review queue
      and the expiry sweep find it at once. A `tenantId` passed by a caller is ignored.
      Rule: `newSponsorAdRow` in `apps/web/lib/sponsor-ads/new-sponsor-ad-row.ts`.
- [x] AC-11: A Stripe renewal (a new subscription, `type: 'sponsor_ad_renewal'`) that
      renews a sponsor ad becomes the ad's subscription (and customer), and its provider
      becomes the ad's `paymentProvider` (a renewal is bought through the site's current
      provider, which may not be the one the ad was first bought through), so the in-app
      cancel stops the subscription that bills now, through the provider that bills it
      (T-2962). A first purchase's cycle invoice changes none of these. A deleted
      subscription cancels the ad only when it is the ad's current one, or when the ad
      stores none; the deletion of a
      subscription a renewal replaced is acknowledged and logged with both ids. Rules:
      `renewalBillingUpdate` and `sponsorAdSubscriptionDeletionDecision` in
      `apps/web/lib/payment/sponsor-ad-lifecycle.ts`.
- [x] AC-12: An owner can buy a sponsor-ad renewal (`POST /api/sponsor-ads/user/{id}/renew`)
      only when no subscription renews the ad: once it has expired, or while it is active
      with no stored subscription (approved by an admin without payment). An active ad that
      stores a subscription already renews through it every cycle, so the route refuses it
      with 409 before any provider call (a renewal would start a second subscription while
      the first keeps billing), and the client sponsorships list and its detail modal show
      Renew only when the route allows it. Renew in either opens the same renew dialog,
      which calls this route; it never sends the owner to the new-sponsor form. A cycle
      invoice still renews an active ad (`sponsorAdRenewalDecision`
      is unchanged). Rules: `sponsorAdRenewalCheckoutDecision` and `canStartSponsorAdRenewal`
      in `apps/web/lib/payment/sponsor-ad-lifecycle.ts`.
- [x] AC-13: On Polar, a renewal subscription (`type: 'sponsor_ad_renewal'` on a sponsor-ad
      product) is a sponsor-ad subscription, never a plan subscription: no plan row and no
      plan email for any of its events. Its creation confirms nothing (the ad is active or
      expired), its paid payment renews the ad and stores that subscription, its customer
      and `polar` as its provider on the ad (as AC-11), and a Polar cancellation cancels
      the ad only when the cancelled subscription is the ad's current one, or the ad
      stores none. An update or a failed
      payment of any sponsor-ad subscription is acknowledged without changes. A renewal
      marker on a plan product stays the plan subscription it pays for (spec 065). Polar's
      paid payment is `order.paid` (Q-004b): the router sends it to the sponsor-ad handlers
      only, a cycle order or a renewal subscription's first order renews the ad, a first
      purchase's first order confirms nothing, and a payment for a cancelled or rejected ad
      is acknowledged, not retried, as is the cancellation of an ad that is already over.
      A cancellation at period end (`subscription.canceled` with `cancel_at_period_end` true
      while the subscription is still `active` or `trialing`) is acknowledged: the ad runs to
      its end date and the expiry sweep closes it. Polar's `subscription.revoked`, sent when the
      subscription ends, is routed by its Polar name and cancels the ad under the same rules as
      a cancellation; a revoked subscription of anything else changes nothing (T-2992). Rules: `polarSponsorAdKind` in
      `apps/web/lib/payment/polar-paid-product.ts` and the handlers in
      `apps/web/lib/payment/polar-sponsor-ad-webhook.ts`.
- [x] AC-14: When an admin approves an ad without payment (`forceApprove`) and the owner
      then pays a checkout opened before that, the first-purchase subscription's creation
      stores that subscription, its customer and the provider that bills it (`stripe` or
      `polar`) on the active ad, on Stripe and Polar, whose checkout metadata the server writes.
      The ad keeps its status and dates. It then renews through that subscription: the renew
      route refuses new checkouts (409, AC-12; a renewal checkout opened before can still
      complete), and the in-app cancel stops it. The write is one conditional UPDATE (the ad
      is active and stores no subscription), so of two concurrent deliveries the second
      changes no row; it re-reads the ad and is acknowledged. On LemonSqueezy the buyer can
      write the custom data that names the ad and the user, so nothing is bound to an active
      ad: the subscription is logged with the ad and acknowledged. An active ad that already
      stores another subscription keeps it, and both ids are logged; a duplicate delivery
      changes nothing and is acknowledged (on Polar too, where `confirmPayment` used to throw
      on every retry). Rules: `sponsorAdFirstPurchaseDecision`, `sponsorAdAttachMissDecision`
      and `sponsorAdConflictingSubscription` in `apps/web/lib/payment/sponsor-ad-lifecycle.ts`,
      `attachFirstPurchaseSubscription` in `apps/web/lib/services/sponsor-ad.service.ts`,
      `attachSubscriptionToActiveSponsorAd` in `apps/web/lib/repositories/sponsor-ad.repository.ts`.
- [x] AC-15: Each paid sponsor-ad renewal extends the ad once. The renewal webhooks pass the
      payment that renews the ad (Stripe invoice id, Polar order id, LemonSqueezy subscription
      invoice id), and the ad stores the last one it applied (`sponsor_ads.last_renewal_payment_id`,
      migration `0047`): the same payment delivered again (a redelivery that reaches another
      instance or comes after a restart, which the in-memory de-duplication misses) is logged
      and acknowledged without extending the ad. The renewal write is one conditional UPDATE on
      the status, end date and subscription that were read, so of two payments processed at once
      the second reads the ad again and extends the new end date (no paid period is lost), a
      cancel that lands in between is not undone, and a first-purchase subscription attached in
      between is read again and logged as replaced. The cancel write is conditional on the
      subscription that was read: when a first-purchase attach (AC-14) or a renewal stores another
      subscription in between, the in-app cancel reads the ad again and stops that one too. A
      webhook cancel writes only while the ad stores the subscription its handler read when it
      decided, so otherwise it writes nothing and the handler fails with a non-2xx answer (502 on the
      Stripe relay route, 400 on `/api/polar/webhook`, 503 on LemonSqueezy; the direct Stripe route
      only logs it), so the provider redelivers the event, and the redelivery compares
      the deleted subscription with the one the ad stores now. The renewal and the in-app cancel
      each retry a bounded number of times (3); a webhook cancel makes one attempt. Only the LAST payment is
      stored: a redelivery of an older payment that arrives after a newer one renewed the ad is
      applied again. Rules: `sponsorAdRenewalPaymentDecision` in
      `apps/web/lib/payment/sponsor-ad-lifecycle.ts`, `renewSponsorAd` and `cancelSponsorAd` in
      `apps/web/lib/services/sponsor-ad.service.ts`, `renewSponsorAdIfUnchanged` and
      `cancelSponsorAdIfSubscriptionUnchanged` in `apps/web/lib/repositories/sponsor-ad.repository.ts`.

## 7. Out-of-Scope Considerations

- Multi-currency display preferences (future spec).
- Tax / VAT handling beyond what each provider offers.

## 8. UX Notes

- Pricing page localised; currency formatting via `Intl.NumberFormat`.
- Receipts / invoices delivered by the provider; the admin gets an event
  log.

## 9. Data & API Surface

- Drizzle tables: `subscriptions`, `payments`, `sponsorships`.
- Webhook routes: `app/api/webhooks/stripe/route.ts`, …
- Server actions for initiating checkout sessions.

## 10. Plugin / Adapter Impact

Currently a hard-wired switch. Migration plan: each provider becomes a
plugin (`packages/plugin-payment-stripe`, …) implementing
`PaymentProvider` from `@ever-works/plugin-sdk`. Tracked in
[`002`](../002-plugin-architecture/spec.md).

## 11. Risks & Open Questions

- **Risk:** webhook secrets must rotate independently of `AUTH_SECRET`.
  Documented.
- **Open:** allow multiple providers to be active at the same checkout?
  Default: **no, single active provider per session**, recorded in
  `docs/questions.md`.

## 12. Acceptance Test Plan

- `apps/web-e2e/tests/public/pricing.spec.ts` (renders)
- `apps/web-e2e/tests/admin/sponsorships.spec.ts` (admin view)
- Manual: end-to-end checkout in each provider’s test mode.

## 13. References

- Stripe API: <https://stripe.com/docs>
- LemonSqueezy: <https://docs.lemonsqueezy.com>
- Polar: <https://polar.sh/docs>
- Constitution articles: I, II, III, IV, VI, VII.
