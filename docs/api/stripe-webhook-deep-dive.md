---
id: stripe-webhook-deep-dive
title: Stripe Webhook Deep Dive
sidebar_label: Stripe Webhooks
sidebar_position: 4
---

# Stripe Webhook Deep Dive

This page covers webhook event handling, signature verification, supported event types, email notifications, and error handling patterns.

## Overview

The Stripe webhook endpoint processes incoming events from Stripe, verifies their authenticity via signature verification, maps them to internal event types, and dispatches them to specialized handlers. Each handler updates the database via `WebhookSubscriptionService` and sends transactional emails.

## Route Table

| Method | Path | Auth | Description |
|--------|------|------|-------------|
| `POST` | `/api/stripe/webhook` | Stripe signature | Process incoming Stripe webhook events |

## Signature Verification

Every incoming webhook must include a `stripe-signature` header. The provider verifies it using Stripe's `constructEvent` method:

```typescript
const event = this.stripe.webhooks.constructEvent(
  payload,
  signature,
  this.webhookSecret
);
```

If the signature is missing, the endpoint returns `400`:

```json
{ "error": "No signature provided" }
```

If the signature is invalid, the `constructEvent` call throws and the endpoint returns:

```json
{ "error": "Webhook processing failed" }
```

## Event Type Mapping

Stripe event types are mapped to internal `WebhookEventType` values:

| Stripe Event | Internal Type | Handler |
|-------------|---------------|---------|
| `customer.subscription.created` | `SUBSCRIPTION_CREATED` | `handleSubscriptionCreated` |
| `customer.subscription.updated` | `SUBSCRIPTION_UPDATED` | `handleSubscriptionUpdated` |
| `customer.subscription.deleted` | `SUBSCRIPTION_CANCELLED` | `handleSubscriptionCancelled` |
| `invoice.payment_succeeded` | `SUBSCRIPTION_PAYMENT_SUCCEEDED` | `handleSubscriptionPaymentSucceeded` |
| `invoice.payment_failed` | `SUBSCRIPTION_PAYMENT_FAILED` | `handleSubscriptionPaymentFailed` |
| `payment_intent.succeeded` | `PAYMENT_SUCCEEDED` | `handlePaymentSucceeded` |
| `payment_intent.payment_failed` | `PAYMENT_FAILED` | `handlePaymentFailed` |
| `customer.subscription.trial_will_end` | `SUBSCRIPTION_TRIAL_ENDING` | `handleSubscriptionTrialEnding` |
| `billing_portal.session.updated` | `BILLING_PORTAL_SESSION_UPDATED` | Logged only |

## Webhook Processing Flow

```
Stripe sends POST -> Read raw body -> Extract stripe-signature header
  -> stripeProvider.handleWebhook(body, signature)
    -> stripe.webhooks.constructEvent() (signature verification)
    -> Map event type to internal type
    -> Return { received: true, type, id, data }
  -> dispatchWebhookEvent(webhookResult) (lib/payment/webhook-dispatch.ts)
    -> Switch on webhookResult.type
    -> Call appropriate handler
    -> Handler updates DB + sends email
  -> stripeWebhookResponse(fulfilled)
    -> 200 { received: true } when every handler succeeded
    -> 502 { received: false, retry: true } when a handler failed (Stripe redelivers)
```

## Event Handlers

### Subscription Created

Handles new subscription creation:

1. Checks if the subscription is a sponsor ad (special handling)
2. Calls `webhookSubscriptionService.handleSubscriptionCreated(data)` to update the database
3. Extracts plan information (name, amount, billing period)
4. Sends a welcome email with subscription details and features

### Subscription Updated

Handles subscription changes (plan upgrades, downgrades, etc.):

1. Updates the database via `webhookSubscriptionService.handleSubscriptionUpdated(data)`
2. Extracts updated plan information
3. Sends an update notification email

### Subscription Cancelled

Handles subscription cancellations:

1. Checks for sponsor ad subscriptions
2. Updates the database via `webhookSubscriptionService.handleSubscriptionCancelled(data)`
3. Sends a cancellation email with the cancellation reason and reactivation URL

### Payment Succeeded (One-time)

Handles successful one-time payments:

1. Extracts customer info and payment details
2. Formats the amount and payment method
3. Sends a payment confirmation email with receipt URL

### Payment Failed

Handles failed one-time payments:

1. Extracts error information from `last_payment_error`
2. Constructs retry and payment method update URLs
3. Sends a payment failure notification email

### Subscription Payment Succeeded

Handles successful recurring subscription payments:

1. Updates the database via `webhookSubscriptionService.handleSubscriptionPaymentSucceeded(data)`. The plan row is found by the invoice's subscription (`parent.subscription_details.subscription`, or `subscription` on API versions before 2025-03-31) and given the invoice's top-level `period_end` as its period end (`endDate` and `periodEnd`), with the invoice's amounts and id. The row becomes `ACTIVE` unless it is `CANCELLED` or `EXPIRED`, which it keeps; the status is written by compare-and-set on the status read, so a cancellation stored in between is kept ([spec 071](../spec/071-failed-payment-subscription-row/spec.md) R8, R9). When the subscription has no row yet, the invoice creates one only if its own `metadata.userId` names a user; an invoice of this site's checkout carries the user id only in its subscription details (`parent.subscription_details.metadata`, or `subscription_details.metadata` before 2025-03-31). When that names an existing user, the invoice is answered `502` and redelivered until `customer.subscription.created` has stored the row; otherwise (a subscription made in the dashboard, or another product on the account) it is acknowledged (R10, #1294)
2. Extracts invoice and subscription details
3. Sends a subscription payment receipt email

### Subscription Payment Failed

Handles failed recurring subscription payments:

1. Updates the database via `webhookSubscriptionService.handleSubscriptionPaymentFailed(data)`. The plan row is found by the invoice's subscription (`parent.subscription_details.subscription`, or `subscription` on API versions before 2025-03-31), not by the invoice id. A row that is not `ACTIVE` keeps its status; an `ACTIVE` one stays `ACTIVE` while Stripe retries, and the `customer.subscription.updated` (`past_due`) or `.deleted` event that follows carries the outcome ([spec 071](../spec/071-failed-payment-subscription-row/spec.md))
2. Opens a billing issue for a stored subscription (spec 051)
3. Sends a failure notification with retry and payment update URLs

### Trial Ending

Handles 3-day trial ending notifications from Stripe:

1. Updates the database via `webhookSubscriptionService.handleSubscriptionTrialEnding(data)`
2. Sends a trial ending reminder email

## Email Notifications

Each handler uses the `paymentEmailService` to send transactional emails. Email configuration is loaded securely via `getEmailConfig()`:

```typescript
function createEmailData(baseData: any, emailConfig: ReturnType<typeof getEmailConfig>) {
  return {
    ...baseData,
    companyName: emailConfig.companyName,
    companyUrl: emailConfig.companyUrl,
    supportEmail: emailConfig.supportEmail
  };
}
```

| Event | Email Template |
|-------|---------------|
| Subscription created | `sendNewSubscriptionEmail` |
| Subscription updated | `sendUpdatedSubscriptionEmail` |
| Subscription cancelled | `sendCancelledSubscriptionEmail` |
| Payment succeeded | `sendPaymentSuccessEmail` |
| Payment failed | `sendPaymentFailedEmail` |
| Subscription payment success | `sendSubscriptionPaymentSuccessEmail` |
| Subscription payment failed | `sendSubscriptionPaymentFailedEmail` |
| Trial ending | `sendUpdatedSubscriptionEmail` |

## Sponsor Ad Handling

The webhook includes special handling for sponsor ad subscriptions. These are identified by checking metadata:

```typescript
function isSponsorAdSubscription(data: Record<string, unknown>): boolean {
  const metadata = data.metadata as Record<string, string> | undefined;
  return metadata?.type === 'sponsor_ad';
}
```

Sponsor ad events trigger (handlers in `lib/payment/sponsor-ad-webhook.ts`, called by `lib/payment/webhook-dispatch.ts`):
- **Activation**: Confirms payment and sets the ad to pending admin review. When an admin approved the ad without payment before the owner paid, the ad is already active and stores no subscription: the subscription, its customer and `stripe` as the ad's `paymentProvider` are stored on it, in one conditional write that changes the ad only while it is active and stores no subscription; its status and dates stay (T-2970). An active ad that stores another subscription keeps it, also when a concurrent delivery stored it after this one read the ad, and both ids are logged.
- **Cancellation**: Deactivates the sponsor ad, but only when the deleted subscription is the ad's current one (or the ad stores none). A deleted subscription that a renewal replaced is logged with both ids and acknowledged. The cancel is written only while the ad still stores the subscription the handler read when it decided; when a first-purchase attach or a renewal stored another one in between, nothing is written and the handler fails. Both Stripe routes then answer `502` (the direct `/api/stripe/webhook` route since T-3031), so Stripe redelivers and the redelivery compares the deleted subscription with the new one (T-2972).
- **Renewal**: Extends the sponsor ad end date. A renewal subscription's paid invoice (`type: 'sponsor_ad_renewal'`) also stores that subscription and its customer on the ad, and `stripe` as the ad's `paymentProvider` (the ad may have been bought through another provider), so the in-app cancel asks Stripe to stop the subscription that bills now. A first purchase's cycle invoice changes none of these. The replaced subscription is logged with its own provider (the ad's provider before the renewal) and left as it is: if it still bills, cancel it in that provider, which is not Stripe when the ad was first bought through another one. The ad stores the id of the last renewal invoice it applied (`lastRenewalPaymentId`): that same invoice delivered again is logged and acknowledged without extending the ad, but an older invoice redelivered after a newer one renewed the ad extends it again. The write is conditional on the status, end date and subscription that were read, so two invoices processed at once both count, a cancel in between is not undone, and a subscription attached in between is logged as replaced. After 3 attempts that each met a changed ad, both Stripe routes answer `502` so Stripe redelivers (T-2972; the direct route since T-3031).

## Plan Features

The `getSubscriptionFeatures` function maps plan names to feature lists used in welcome emails:

```typescript
const features: Record<string, string[]> = {
  'Free Plan': ['Access to basic features', 'Email support', 'Limited storage'],
  'Standard Plan': ['All advanced features', 'Priority support', 'Unlimited storage', ...],
  'Premium Plan': ['All Pro features', 'Dedicated support', 'Custom features', ...]
};
```

## Error Handling

The webhook endpoint follows a resilient pattern:

- Each individual handler is wrapped in its own try/catch block
- `dispatchWebhookEvent` never throws: it returns `false` when a handler failed, and the route then answers `502` with `{ received: false, retry: true }` (T-3031, `lib/payment/stripe-webhook-response.ts`), as the relay route does. Stripe redelivers an event when the endpoint answers non-2xx or does not answer in time; in live mode it keeps trying for up to three days, and a sandbox retries fewer times over a few hours. Before T-3031 a failed handler was only logged and the event was answered `200`, so Stripe never sent it again
- A plan subscription write that fails (`WebhookSubscriptionService` returns `{ success: false }`) is read through `assertPlanWrite`: a database error, or a failure that omits `retryable`, fails the event, so it is answered `502` and redelivered, and its email is not sent; a write whose subscription row or user does not exist (`retryable: false`) is logged, the handler sends no email, and the event is answered `200`, because a redelivery would meet the same answer. A failed payment whose write answers "not found" (`retryable: false`) is the one exception: the customer's payment did fail whether or not this app stored the subscription (the invoice names none, or its subscription event was not stored yet), so the handler still opens the billing issue (only for a stored subscription) and sends the email. Since #1285 that write looks the row up by the invoice's subscription, not by the invoice id. A database error on that write fails the event like any other
- A failed email does not fail the event (`reportNotificationFailure`): it is logged and the event is answered `200`
- The outer try/catch catches signature verification and parsing errors
- Returns `400` for a missing or invalid signature

```typescript
try {
  // ... signature verification
  const fulfilled = await dispatchWebhookEvent(webhookResult);
  const answer = stripeWebhookResponse(fulfilled); // 200 { received: true } or 502 { received: false, retry: true }
  return NextResponse.json(answer.body, { status: answer.status });
} catch (error) {
  console.error('Webhook error:', error);
  return NextResponse.json({ error: 'Webhook processing failed' }, { status: 400 });
}
```

## Configuration Requirements

| Variable | Required | Description |
|----------|----------|-------------|
| `STRIPE_SECRET_KEY` | Yes | Stripe secret API key |
| `STRIPE_WEBHOOK_SECRET` | Yes | Webhook signing secret (from Stripe Dashboard) |

To configure the webhook in Stripe Dashboard:

1. Navigate to Developers > Webhooks
2. Add endpoint URL: `https://yourdomain.com/api/stripe/webhook`
3. Select the events listed in the event mapping table above
4. Copy the signing secret to `STRIPE_WEBHOOK_SECRET`

## Security Considerations

- Signature verification is mandatory; requests without valid signatures are rejected
- The raw request body is used for signature verification (not parsed JSON)
- Webhook secrets should never be committed to version control
- The endpoint does not require session authentication (Stripe calls it directly)
- Sensitive data in error messages is sanitized for production environments

## Related Pages

- [Stripe Checkout Deep Dive](./stripe-checkout-deep-dive.md)
- [Stripe Subscription Deep Dive](./stripe-subscription-deep-dive.md)
- [Stripe Payment Methods Deep Dive](./stripe-payment-methods-deep-dive.md)
- [Payment Provider Architecture](./payment-provider-architecture.md)
