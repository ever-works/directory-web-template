---
id: spec-060-lemonsqueezy-webhook-integrity
title: Spec 060 — LemonSqueezy webhook integrity and list access
sidebar_label: 060 LemonSqueezy webhook integrity
---

# Feature spec — `060-lemonsqueezy-webhook-integrity`

> **Status:** in-progress · **Code:** `apps/web/lib/payment/lemonsqueezy-webhook.ts`, `apps/web/lib/payment/lemonsqueezy-subscription-events.ts`, `apps/web/lib/payment/lemonsqueezy-variant-{plan,catalog}.ts`, `apps/web/lib/payment/lemonsqueezy-checkout-params.ts`, `apps/web/lib/payment/lemonsqueezy-list-access.ts`, `apps/web/lib/payment/lemonsqueezy-price.ts`, `apps/web/lib/auth/oauth-link-email.ts`, `apps/web/lib/payment/lib/providers/lemonsqueezy-provider.ts` (`getSubscriptionVariantId`), `apps/web/app/api/lemonsqueezy/{webhook,list,checkout}/route.ts`, `apps/web/lib/payment/sponsor-ad-renewal-signature.ts` and `apps/web/app/api/sponsor-ads/user/[id]/renew/route.ts` (the signed LemonSqueezy renewal custom data, R18), `apps/web/lib/payment/lemonsqueezy-custom-data.ts` and `apps/web/app/api/sponsor-ads/checkout/route.ts` (custom-data keys as the SDK delivers them, R19)

## 1. Summary

`POST /api/lemonsqueezy/webhook` now verifies the signature over the raw request body and stores
subscription data under the `lemonsqueezy` provider. `GET /api/lemonsqueezy/list` no longer lets a
signed-in user list another customer's subscriptions by passing `customerEmail`. The plan a
subscription grants comes from the variant that was paid for, never from the checkout custom data, and
`POST /api/lemonsqueezy/checkout` no longer forwards a client price or client custom data.

## 2. Motivation

- The route passed the body text to the provider as if it were the parsed payload, and the provider
  fell back to `JSON.stringify` of it. The HMAC was computed over text that is not what LemonSqueezy
  signed, so every genuine event failed with `verification_failed` and nothing was ever stored.
- When data did reach the subscription service it read Stripe field names, and the service was built
  with its default provider (`stripe`), so rows would have carried the wrong provider.
- `GET /list` used `customerEmail || session.user.email`: any signed-in user could read another
  customer's subscriptions (the POST handler already refused this).
- Once signatures verified, the webhook wrote the plan named by `meta.custom_data.planId`. That value is
  buyer-controlled: the checkout route spread the client's `metadata` into the custom data and forwarded a
  client `customPrice`, and a LemonSqueezy checkout link accepts `checkout[custom][...]` as well. A signed-in
  user could pay for the cheap variant (or a price of their choosing) and be granted Premium. Sponsor ads
  were recognised the same way (`custom_data.type`), so a plan purchase could activate, renew or cancel a
  sponsor ad named in its custom data.

## 3. Requirements

- **R1.** The body is read once with `request.text()`. `X-Signature` must equal the lowercase hex
  HMAC-SHA256 of those exact bytes keyed with the webhook secret, compared in constant time. A missing,
  malformed, wrong-length or wrong signature, or an empty configured secret, is rejected (400).
- **R2.** The event is parsed (`JSON.parse`) from the same verified text, never from a re-serialised copy.
- **R3.** Subscription events map: subscription id, customer id, user id (from `meta.custom_data`, R19), the
  plan the paid variant stands for (R9), status, `renews_at` / `ends_at` (period end), `trial_ends_at`,
  `cancelled`.
  Invoice events are keyed on their subscription id and carry amounts in cents. Rows use provider
  `lemonsqueezy`. `subscription_resumed`, `_expired`, `_paused` and `_unpaused` are stored through the
  updated handler.
- **R4.** A redelivery of the same event (same name, resource id and body) is acknowledged once per pod,
  within a bounded set (the coordinator clears its keys after 1000 events; a later redelivery runs again).
  Only a successfully handled event is remembered: if the subscription handler fails (or the same event is
  in flight) the route answers 503 so LemonSqueezy redelivers it. Subscription rows are idempotent on
  (provider, subscription id), which is the durable boundary.
- **R6.** A subscription cancelled with paid time left (`ends_at` in the future) stays `active` with
  `cancel_at_period_end` set and its end date at `ends_at`; the expiry event later stores `expired`. Past
  `ends_at` (or with no end date) it is `cancelled` at once. `auto_renewal` is written as the opposite of
  `cancel_at_period_end`, because the table rejects both being true. An unknown period end on create is
  stored as no end date, not "now".
- **R7.** `amount`, `amount_due` and `amount_paid` are integer columns holding major units; webhook writes
  round cents to whole units (never a decimal, never NaN) so the row is saved.
- **R5.** `GET` and `POST /api/lemonsqueezy/list` use the session email. A `customerEmail` equal to it
  (case-insensitive) is accepted; a different one is `403 ACCESS_DENIED` unless the caller is an admin.
  Admin is a live role lookup (`isAdmin(userId)`), not the JWT `isAdmin` claim, and only runs when another
  email is requested. The caller's own email is only listed when it is verified
  (`isEmailVerifiedForOwnership`), else `403 EMAIL_NOT_VERIFIED`, before LemonSqueezy is called; an admin
  listing another email is not subject to their own email's verification (see the
  [subscription owner email verification spec](../../plugins/subscription-owner-email-verification-spec.md)).
- **R8.** A sponsor-ad subscription never creates a plan row: its variant is not a plan variant (R9), so
  `subscription_updated` (and the events routed to it) can only update an existing plan row, and a payment
  failure of a bound sponsor ad (R11) is acknowledged. The first invoice (`billing_reason: 'initial'`) of a
  subscription already bound to the ad is acknowledged, not counted as a renewal; the paid first invoice of a
  renewal subscription, which no ad stores yet, is the renewal payment (R18).
- **R9.** The plan comes from the event's `variant_id`, looked up in a server-side catalog built from the
  configuration the pricing page checks out with: `LEMONSQUEEZY_CONFIG` monthly/yearly variant ids per
  currency (`NEXT_PUBLIC_LEMONSQUEEZY_{STANDARD,PREMIUM}_{MONTHLY,YEARLY}_PRICE_ID_{USD,EUR,GBP,CAD}`), each
  plan card's `lemonVariantId` (`NEXT_PUBLIC_LEMONSQUEEZY_{FREE,STANDARD,PREMIUM}_VARIANT_ID`, the
  `*_WITH_SETUP_VARIANT_ID` variants, and `works.yml` `pricing.plans.*.lemonVariantId` for plan ids
  `free` / `standard` / `premium`), and the sponsor-ad variants (`LEMONSQUEEZY_SPONSOR_{WEEKLY,MONTHLY}_VARIANT_ID`).
  `custom_data.planId` is ignored. Only a plan variant creates a plan row or sets its plan. A variant that is
  missing, not configured, or configured for two different targets is unknown: `subscription_created` is
  logged and acknowledged (2xx) with no row written; an update can only change the status and dates of a row
  that already exists (`createIfMissing: false`), never its plan. An invoice carries no variant, so
  `subscription_payment_success` never creates a plan row either. If `works.yml` cannot be read the event
  answers 503 and is redelivered.
- **R10.** `POST /api/lemonsqueezy/checkout` takes only `variantId` and `dark` from the body. The variant's own
  price is charged (a client `customPrice` is still validated but never forwarded, and is no longer echoed),
  and the checkout custom data is `{ user_id, email, name }` from the session (R19); client `metadata`, `planId`,
  `type` and `sponsorAdId` are dropped. `GET` forwards only `email` and `variantId`. The pricing page still
  sends its `metadata` (with `planId`); the route drops it. Sponsor-ad checkouts keep their own route
  (`/api/sponsor-ads/checkout`), which sets `type` and `sponsor_ad_id` on the server.
- **R11.** A sponsor ad is activated only by a sponsor-ad variant whose interval (`weekly` / `monthly`) matches
  the ad named in the custom data (`type: 'sponsor_ad'`), and only while the ad awaits payment;
  `confirmPayment` binds the ad to that subscription. Renewal, cancellation and payment-failure events act on
  a sponsor ad only when the custom data names an ad already bound to the same subscription id (the one
  exception is a renewal subscription's paid first invoice, which binds it under the R18 checks). A plan
  subscription carrying someone's `sponsor_ad_id` therefore cannot activate, renew or cancel that ad. An ad
  already past the state an event applies to (a redelivered activation, a cancellation of an ended ad, a
  renewal of a cancelled or rejected ad) is acknowledged, not retried, using the Stripe path's
  `sponsor-ad-lifecycle.ts` decisions.
- **R12.** `POST /api/lemonsqueezy/update-plan` (`variantId`) and `POST /api/lemonsqueezy/update` (`priceId`)
  only move a subscription to a plan variant of the R9 catalog; any other variant (a sponsor-ad variant, one
  not configured) answers 400 before LemonSqueezy is called. The webhook keeps the stored plan for a
  non-plan variant (Q-060b), so without this a paying user could keep Premium at another variant's price.
- **R13.** Invoice events store the invoice's own id as the row's `invoice_id` (the subscription id is only
  the lookup key).
- **R14.** When a plan-variant `subscription_created` (or a `subscription_updated` that has to create the row) has
  no user id in its custom data, the handler looks the user up by the customer email and passes the id to the
  subscription service as `metadata.userId`. Only a verified address is matched: the same rule as the LemonSqueezy
  management routes (`isEmailVerifiedForOwnership`: `users.emailVerified`, or a linked OAuth/OIDC account for a
  user without a password). The customer email is looked up as sent and then lower-cased (sign-up and OAuth store
  lower-cased addresses); the first user found decides, so an unverified account holding the exact spelling blocks
  the match instead of letting it fall through. With no verified user the event is handled as before. A
  user id in the custom data is never replaced. The fallback lives in
  `lemonsqueezy-subscription-events.ts`, not in the shared service, which Stripe also uses: a Stripe invoice that
  arrives before its subscription must not create a row from an email match. A failing lookup makes the event retry.
- **R15.** A `subscription_payment_failed` for a subscription with no stored row is acknowledged (2xx, logged):
  the handler passes `createIfMissing: false` to `handleSubscriptionPaymentFailed`, which returns success for a
  missing row. A subscription of a variant that is neither a catalog plan nor a sponsor-ad variant never gets a row
  (R9), and an invoice carries no variant, so the missing row is how it shows up. A failed write on an existing
  row still answers 503. Without the option the service still fails on a missing row (Stripe, Polar, Solidgate).
- **R16.** A linked OAuth / OIDC account proves an address to `isEmailVerifiedForOwnership` (the management
  routes, `list`, and the R14 match) only when its `accounts.email` is that address; a row with no recorded
  address proves nothing. Each link is bound to the address its provider proved: Auth.js's adapter
  `linkAccount` gets no profile, so `events.signIn` (same callback, first sign-in, a link made while signed in,
  and every later sign-in through the provider) writes the profile's address, lower-cased, or `null` when the
  profile says it is not verified; a profile with no address leaves the row as it is
  (`lib/auth/oauth-link-email.ts`). `updateUser` and the admin edit `UserDbService.updateUser` clear
  `emailVerified` on an address change (`lib/auth/email-change.ts`); `updateUser` no longer
  writes the old address into empty OAuth rows; migration `0045_unbind_oauth_link_emails` clears the addresses
  it wrote before, which no provider proved. Before,
  an OAuth-only user could change their address to someone else's, link a second provider of their own (the
  new row had no address and counted), sign in again and list or cancel that person's subscriptions
  (Greptile on #1153). Links made before have no address until the next sign-in through that provider; the
  user can verify the address by email meanwhile (Q-060c). Providers without a verification claim are
  trusted (Q-060d).
- **R17.** A plan subscription row stores the amount and billing period of the subscription's price, which
  subscription payloads do not carry. On `subscription_created` and on a plan-variant `subscription_updated`
  (a plan change moves the subscription to another price) the handler reads
  `first_subscription_item.price_id` from the Prices API (`getPriceAttributes`): `unit_price` in cents
  (stored through `toStoredAmount(..., 'lemonsqueezy')`) for a flat price, and
  `renewal_interval_unit` / `renewal_interval_quantity`. A price read without a flat amount (usage-based, tiered)
  clears the stored amount, and a zero price stores 0: `updatedSubscriptionAmount` (`stored-amount.ts`) keeps the
  stored amount only when the event carries no price amount, so a plan change never keeps the previous price's
  amount (this also applies to Stripe updates, whose prices carry `unit_amount`). Answers are cached per process
  (64 prices, 1 hour).
  When the API cannot be read, a monthly or yearly variant of `LEMONSQUEEZY_CONFIG` still sets the period and
  the event is handled as before (no retry for a missing price). Before, every row got `amount: null`,
  `interval: 'month'`, a yearly plan included (Greptile on #1151 / #1153). Currency and what the amount
  means: Q-060e.
- **R18.** A sponsor-ad renewal (T-2991): `POST /api/sponsor-ads/user/{id}/renew` buys a NEW subscription whose
  custom data says `type: 'sponsor_ad_renewal'`, `sponsor_ad_id`, `user_id` and `renewal_signature` (T-3035): an
  HMAC-SHA256 of the renewal marker, the ad id, the owner's user id and the ad's interval, keyed from the auth
  secret (`getRuntimeAuthSecret`: `AUTH_SECRET`, else the legacy `COOKIE_SECRET`) under a fixed purpose label
  (`lib/payment/sponsor-ad-renewal-signature.ts`; no new env var). The signature key has no capital letters
  because `@lemonsqueezy/lemonsqueezy.js` sends every camelCase key in snake_case, the custom-data keys
  included, so a camelCase key would reach the webhook under another name (R19). A LemonSqueezy buy link accepts
  `checkout[custom][...]`, so anyone can write the rest of the custom data, but only the server can sign it. The
  route opens no checkout it cannot sign (no auth secret: `500`), and the checkout expires 24 hours after it is
  opened (LemonSqueezy `expires_at`), so an old link cannot be paid much later. Its `subscription_created`
  confirms nothing and is acknowledged. Its paid first invoice (`billing_reason: 'initial'`), which no ad stores
  yet, is the renewal payment. An invoice carries no variant, so the webhook reads the subscription's variant from
  LemonSqueezy (`getSubscriptionVariantId`, this store's subscriptions only; a failed read answers 503). On a
  sponsor-ad variant the invoice renews the ad when all of these hold: the custom data carries the server's
  signature for the `sponsor_ad_id` and `user_id` it names and the variant's interval (`verifySponsorAdRenewal`,
  compared with `timingSafeEqual`, checked before the ad is read), the ad named by `sponsor_ad_id` exists, the
  custom `user_id` is its owner, the variant's interval is the ad's, the customer email is a verified address of
  the owner (`findUserIdByVerifiedEmail`, the R14 / management-route rule), the ad is not active with another
  stored subscription (`sponsorAdRenewalCheckoutDecision`, the rule the renew route sells a renewal by: a second
  paid renewal checkout must not replace a subscription that keeps billing), and `sponsorAdRenewalDecision`
  answers `act`. `renewSponsorAd` then gets the subscription id, the customer id and `lemonsqueezy` as its
  renewal billing and the invoice id as its payment (T-2972), so the
  subscription is bound: its later invoices renew the ad, its cancellation ends it, and the in-app cancel
  stops it through LemonSqueezy. Any other case is logged with the subscription and the ad and acknowledged
  (Q-060f); a renewal of an ad still pending payment or review answers 503. Renewal custom data on a plan
  variant, or on a subscription LemonSqueezy does not know, stays on the plan path. Renewal checkouts opened
  before the signature shipped carry no signature and never expire: when one is paid it is refused, logged and
  acknowledged like any other refusal, its subscription bills until it is cancelled in LemonSqueezy, and the
  owner renews again from the app. Rotating the auth secret does the same to renewal checkouts not yet paid.
- **R19.** Custom-data keys (T-3037). `@lemonsqueezy/lemonsqueezy.js` (4.x) sends every camelCase key of a
  checkout in snake_case, the keys of `checkout_data.custom` included, and LemonSqueezy hands that custom data back
  unchanged in each webhook's `meta.custom_data`. So every writer puts the keys the webhook reads with no capital
  letters: the sponsor-ad checkout route (`user_id`, `sponsor_ad_id`, `item_slug`, `type: 'sponsor_ad'`), the renew
  route (the same with `type: 'sponsor_ad_renewal'`, plus `is_renewal` and `renewal_signature`) and the plan checkout
  parameters (`user_id`, `email`, `name`). `successUrl` (the redirect), `name` and `description` in the same
  metadata set the checkout page; the LemonSqueezy provider does not use `cancelUrl`; the webhook reads none of
  them. Every reader of `type`, `sponsor_ad_id` and `user_id` goes through one helper, `lemonSqueezyCustomField`
  (`lemonsqueezy-custom-data.ts`): the snake_case key first, then its camelCase spelling (a buy link's
  `checkout[custom][...]` is not renamed); a missing or `null` value counts as absent. It reads `type`,
  `sponsor_ad_id` and `user_id` in `lemonsqueezy-subscription-events.ts` and `user_id` in
  `toSubscriptionServiceData`, which hands the service `metadata.userId` as before. `renewal_signature` has had one
  key since T-3035 and is read under it alone. No ownership check changes: the owner, verified email, interval and
  signature checks of R11 and R18 read the same values, now under the key that arrives. Before, a paid first
  purchase was acknowledged as not naming an ad and the ad stayed pending payment, a paid renewal opened from the
  app was refused as naming no ad, and a plan row got its owner only through the R14 verified-email match. The
  checkout listing (`transformCheckoutData`) copies `custom_data` into `metadata` as LemonSqueezy stores it and reads
  no key of it; the unused `createCustomCheckout` of `lib/payment/lib/lemonsqueezy.ts` passes its caller's metadata
  through.

## 4. Out of scope / open

- A persisted event-id table for cross-pod de-duplication (needs a migration); see `docs/questions.md`.
- The subscription service remains shaped around Stripe objects; LemonSqueezy data is adapted to it.
- A plan row whose subscription moves to a variant that is not a plan variant keeps its stored plan (R9);
  see `docs/questions.md` Q-060b. Our routes can no longer make that move (R12); a change made in the
  LemonSqueezy dashboard still can. The owner check on `update-plan` and `update` is #1114's.
- `update-plan` still forwards the client's `disableProrations` / `invoiceImmediately`, so an upgrade can be
  billed only from the next renewal.
- A LemonSqueezy sponsor-ad renewal that is not signed for its ad, user and interval, or paid under an address
  that is not the owner's verified one, is not applied (R18, Q-060f); it bills until it is cancelled in
  LemonSqueezy. Before T-3035 the email check was the only proof, and the checkout email is typed by the buyer
  (LemonSqueezy does not verify it): a stranger who knew the owner's user id and address, and paid, could bind
  their subscription to an expired ad or to an active ad that stores none, and end the ad by cancelling it. The
  signature closes that. It does not expire on its own (the checkout does): whoever sees the signed custom data
  of an owner's checkout (the owner, or someone the owner shares the checkout link with) could copy it into a
  buy link for that same ad and interval, and the owner's verified address is still required. A renewal of an
  active ad that already stores another subscription is refused and logged (R18), unlike on Stripe and Polar, so
  a second paid renewal checkout does not replace a subscription that keeps billing. Two first invoices
  processed at the same moment for one expired ad can both pass that check; the second then replaces the first,
  and the service logs the replaced subscription.
- The LemonSqueezy SDK (`@lemonsqueezy/lemonsqueezy.js` 4) sends every camelCase key in snake_case, the keys of
  `checkout_data.custom` included. So the `userId` and `sponsorAdId` the sponsor-ad checkout and renew routes
  wrote reached LemonSqueezy, and came back in `meta.custom_data`, as `user_id` and `sponsor_ad_id`, while the
  webhook read `userId` and `sponsorAdId`: a renewal opened from the app was refused as naming no ad, and a
  first purchase was acknowledged without confirming the ad. Found in the review of #1264; fixed by T-3037 (R19).
  Checkouts opened before that fix already carry the snake_case keys, so their later events are read. Events
  acknowledged before it are not redelivered: a sponsor ad paid then stays pending payment, and a renewal paid then
  stays unapplied while its subscription bills. Those log lines carry the subscription id but not the ad id (the
  old code read none): to reconcile them, an operator takes the ad id from the `sponsor_ad_id` of that event's
  `meta.custom_data` in LemonSqueezy.

## 5. Verification

Unit spec `apps/web/lib/payment/__tests__/lemonsqueezy-webhook.spec.ts`: a body signed over the raw
bytes verifies; a tampered body, a re-serialised body, a wrong secret and an empty secret do not; field
mapping (`custom_data.planId` never reaches the stored plan); list-email decision; the route wires the
variant-checked handlers. `lemonsqueezy-plan-integrity.spec.ts`: the Standard variant with custom data
saying premium stores Standard; an unknown variant writes nothing and is acknowledged; updates on unknown
variants and invoices never create a row; sponsor-ad activation needs a matching sponsor-ad variant;
renewals and cancellations act only on the ad bound to the subscription; the catalog covers the pricing
page's variant sources and treats a doubly configured id as unknown. `lemonsqueezy-checkout-wiring.spec.ts`:
the checkout parameters ignore a client `customPrice`, `planId`, `type`, `sponsorAdId` and `metadata`, and
the route uses them for POST and forwards no query price or metadata on GET.
`lemonsqueezy-webhook-followups.spec.ts` (R14–R15): a plan purchase with no user id is stored for the verified-email
user (create and update-that-creates), an id in the custom data is kept, an unverified or password-user email, a
blank email, invoices, cancellations and unknown variants never match, a failing lookup retries; a payment failure
with no row is acknowledged while a failed write on a row still retries.
R16: `subscription-ownership.spec.ts` (a link with no address, and the change-address-then-link flow, are refused;
a link bound to the address is accepted), `lib/auth/__tests__/oauth-link-email.spec.ts` (provider-proven address,
only `oauth` / `oidc` sign-ins written, the `events.signIn` wiring, `updateUser` writes no `accounts` rows).
R17: `lemonsqueezy-price.spec.ts` (Prices API attributes to amount and period, usage-based and tiered prices keep no
amount, the cached loader, the mapper layout `formatData` reads, created and plan-change events store the price,
an unreadable price falls back to the catalog's monthly / yearly period, events that cannot set a plan read no
price).
R18: `lemonsqueezy-plan-integrity.spec.ts` (a paid renewal of an expired ad, and of an active ad with no
subscription, renews it and stores the subscription, its customer and `lemonsqueezy`, its redelivered first
invoice does not renew again, its next invoice renews and its cancellation ends the ad; a foreign or missing
`userId`, the other interval's variant, an unverified email or another user's verified email write nothing and
are logged; an active ad that keeps another subscription, and a second paid renewal of one ad, are refused and
the ad keeps its subscription; a cancelled or rejected ad is acknowledged and a pending one retried; an
unreadable variant retries; renewal custom data on a plan or unknown subscription stays on the plan path; the route and provider wiring;
T-3035: custom data naming the owner and paid under the owner's verified address binds nothing, for an expired ad
and an active one with no subscription, when it carries no, a blank, a malformed, a guessed or a foreign-secret
signature; a signature made for another ad, another user or another interval, or a server with no auth secret,
binds nothing; a renewal signed as the route signs it renews weekly and monthly ads).
R19: `lemonsqueezy-custom-data-roundtrip.spec.ts` (T-3037) opens each checkout through the real route
(`POST /api/sponsor-ads/checkout`, `POST /api/sponsor-ads/user/{id}/renew`, `POST /api/lemonsqueezy/checkout`), the
real provider and the real SDK, with only `fetch` replaced and every database helper failing when called, and feeds
the `checkout_data.custom` LemonSqueezy receives, as `meta.custom_data`, to the real handlers: the first purchase
confirms the ad, the owner's signed renewal (weekly and monthly) renews it and binds its subscription, the same
custom data naming another ad or user, or paid under an unverified address, is refused for that reason, and a plan
bought by a user whose address is not verified stores that user as the row's owner. `lemonsqueezy-custom-data.spec.ts`:
the helper reads the snake_case key, else the camelCase one, prefers snake_case when both are there, and finds nothing
in data that is not an object; `toSubscriptionServiceData` hands `user_id` (else `userId`) to the service.
`sponsor-ad-renewal-signature.spec.ts` (T-3035): the helper verifies its own signature, case-insensitively, and
refuses another ad, user, interval or secret, fields shifted into each other, missing or malformed signatures,
blank claims and a missing auth secret, and its key is not the raw auth secret; the real renew route on a
LemonSqueezy site (real provider and real SDK, only `fetch` stubbed) signs the custom data for the ad, its owner
and its interval under the key the webhook reads in the body LemonSqueezy receives, gives the checkout a
24-hour `expires_at`, and opens no checkout (`500`) without an auth secret.
