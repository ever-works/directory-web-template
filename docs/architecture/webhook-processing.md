---
id: webhook-processing
title: Webhook Processing
sidebar_label: Webhooks
sidebar_position: 67
---

# Webhook Processing

## Overview

The Ever Works Template processes incoming webhooks from three payment providers: **Stripe**, **Lemon Squeezy**, and **Polar**. Each provider has a dedicated API route that verifies signatures, normalizes event types to a common `WebhookEventType` enum, and dispatches to handler functions for subscription management, payment tracking, and email notifications.

## Architecture

```mermaid
flowchart TD
    A[Payment Provider] -->|POST| B{Which Provider?}

    B -->|stripe-signature header| C[/api/stripe/webhook]
    B -->|x-signature header| D[/api/lemonsqueezy/webhook]
    B -->|webhook-signature header| E[/api/polar/webhook]

    C --> F[Stripe Provider]
    D --> G[LemonSqueezy Provider]
    E --> H[Polar Provider]

    F --> I[Verify Signature]
    G --> I
    H --> I

    I -->|Valid| J[Normalize to WebhookEventType]
    I -->|Invalid| K[400 Bad Request]

    J --> L{Event Type Router}

    L -->|SUBSCRIPTION_CREATED| M[handleSubscriptionCreated]
    L -->|SUBSCRIPTION_UPDATED| N[handleSubscriptionUpdated]
    L -->|SUBSCRIPTION_CANCELLED| O[handleSubscriptionCancelled]
    L -->|PAYMENT_SUCCEEDED| P[handlePaymentSucceeded]
    L -->|PAYMENT_FAILED| Q[handlePaymentFailed]
    L -->|TRIAL_ENDING| R[handleTrialEnding]

    M --> S{Is Sponsor Ad?}
    S -->|Yes| T[Sponsor Ad Handlers]
    S -->|No| U[WebhookSubscriptionService]
    U --> V[Database Update]
    U --> W[Email Notification]
```

## Source Files

| File | Purpose |
|------|---------|
| `template/app/api/stripe/webhook/route.ts` | Stripe webhook handler |
| `template/lib/payment/stripe-webhook-response.ts` | Stripe webhook answer: 200, or 502 when fulfilment failed (T-3031) |
| `template/app/api/lemonsqueezy/webhook/route.ts` | LemonSqueezy webhook handler |
| `template/app/api/polar/webhook/route.ts` | Polar webhook entry point |
| `template/app/api/polar/webhook/router.ts` | Polar event routing |
| `template/app/api/polar/webhook/handlers.ts` | Polar event handlers |
| `template/app/api/polar/webhook/types.ts` | Polar webhook type definitions |
| `template/app/api/polar/webhook/utils.ts` | Polar utility functions |

## Common Event Types

All providers normalize their events to the shared `WebhookEventType` enum:

| WebhookEventType | Stripe | LemonSqueezy | Polar |
|------------------|--------|--------------|-------|
| `SUBSCRIPTION_CREATED` | `customer.subscription.created` | `subscription_created` | `subscription.created` |
| `SUBSCRIPTION_UPDATED` | `customer.subscription.updated` | `subscription_updated` | `subscription.updated` |
| `SUBSCRIPTION_CANCELLED` | `customer.subscription.deleted` | `subscription_cancelled` | `subscription.canceled` |
| `PAYMENT_SUCCEEDED` | `payment_intent.succeeded` | `order_created` | `checkout.succeeded` |
| `PAYMENT_FAILED` | `payment_intent.payment_failed` | -- | `checkout.failed` |
| `SUBSCRIPTION_PAYMENT_SUCCEEDED` | `invoice.payment_succeeded` | `subscription_payment_success` | `invoice.paid` |
| `SUBSCRIPTION_PAYMENT_FAILED` | `invoice.payment_failed` | `subscription_payment_failed` | `invoice.payment_failed` |
| `SUBSCRIPTION_TRIAL_ENDING` | `customer.subscription.trial_will_end` | `subscription_trial_will_end` | -- |

## Stripe Webhook Processing

### Signature Verification

```typescript
export async function POST(request: NextRequest) {
    const body = await request.text();
    const headersList = await headers();
    const signature = headersList.get('stripe-signature');

    if (!signature) {
        return NextResponse.json({ error: 'No signature provided' }, { status: 400 });
    }

    const stripeProvider = getOrCreateStripeProvider();
    const webhookResult = await stripeProvider.handleWebhook(body, signature);

    if (!webhookResult.received) {
        return NextResponse.json({ error: 'Webhook not processed' }, { status: 400 });
    }

    // The shared dispatcher (lib/payment/webhook-dispatch.ts) routes the event to its handler
    // and reports whether every handler succeeded.
    const fulfilled = await dispatchWebhookEvent(webhookResult);

    const answer = stripeWebhookResponse(fulfilled);
    return NextResponse.json(answer.body, { status: answer.status });
}
```

### Response and redelivery (Stripe)

Stripe redelivers an event that got a non-2xx answer, or no answer in time, for up to three days in live mode. `dispatchWebhookEvent` (`lib/payment/webhook-dispatch.ts`) never throws: it returns `false` when a handler failed, and the direct route turns that into its answer through `stripeWebhookResponse` (`lib/payment/stripe-webhook-response.ts`, T-3031):

| Dispatch result | Status | Body |
|-----------------|--------|------|
| `true` (every handler succeeded, or the event was acknowledged without changes) | `200` | `{ received: true }` |
| `false` (a handler failed) | `502` | `{ received: false, retry: true }` |

This is the answer the relay route (`/api/stripe/platform-webhook`) already gave, so a failed fulfilment is retried on both delivery paths. Before T-3031 the direct route answered `200` whatever the dispatch reported, so Stripe never redelivered a paid event whose fulfilment failed: a sponsor-ad payment that could not be confirmed, a renewal invoice that arrived while the ad was still pending, or a database error in a sponsor-ad write.

The handlers are safe to run again for an event they already applied: a sponsor-ad activation, cancellation or renewal re-reads the ad and acknowledges an event it already applied (a renewal records only the last invoice it applied, as `lastRenewalPaymentId`: an older invoice redelivered after a newer one extends the ad again, as it already could before T-3031), a plan subscription is looked up by its Stripe id before one is created, the other plan writes set the values the event carries (a redelivery adds one more subscription history row), and a billing issue is upserted per subscription. A failed email never fails the event (`reportNotificationFailure`). The plan writes in `WebhookSubscriptionService` catch their own errors and return `{ success: false }` with `retryable`, and the dispatcher reads it through `assertPlanWrite` (`lib/payment/relay-fulfilment.ts`): a database error fails the dispatch, so the event is answered `502` and redelivered, while a write whose subscription row or user does not exist (`retryable: false`) is logged and acknowledged, because a redelivery would meet the same answer. A failure that omits `retryable` counts as retryable. A failed write, retryable or not, stops the handler before its email; the exception is a failed payment whose write is acknowledged with `retryable: false` (no row is stored for its subscription): its handler still opens the billing issue (only for a stored subscription) and sends the email, because the customer's payment did fail whether or not a row is stored. A retryable failure of that write (a database error) makes `assertPlanWrite` throw before either, so neither runs and the event is answered `502` and redelivered. That write finds the row by the invoice's subscription, not by the invoice id, and never moves a row to `ACTIVE` ([spec 071](../spec/071-failed-payment-subscription-row/spec.md), #1285). The payment-success write reads a paid invoice's subscription the same way, from either Stripe invoice shape (`subscription` before API version 2025-03-31, `parent.subscription_details.subscription` after; spec 071 R8, Q-071a), stores a row it has to create under that subscription rather than the invoice id, and keeps a `CANCELLED` or `EXPIRED` row as it is while moving any other to `ACTIVE` by compare-and-set (R9, Q-071c). A row is created only for the user the payload's own metadata names, and the customer email is never looked up (R10, spec 060 R14). An invoice of this site's checkout names its user only in its subscription details (`extractSubscriptionMetadataUserId`). When its subscription has no row yet and that user exists, it fails as retryable (`SubscriptionRowPendingError`): it is answered `502` and redelivered until `customer.subscription.created` stores the row. Any other invoice whose subscription has no row (its subscription's metadata names no existing user of this site: a subscription made in the Stripe dashboard, or another product on the same account) is acknowledged, as is a subscription event whose metadata names no existing user (#1294). The email is attempted after a successful write, and a send that fails is acknowledged, so that email can still be lost. Until the review of #1277 the dispatcher did not read this result, so a database error in a plan write was only logged and its email still sent.

### Handler Pattern (Stripe)

Each handler follows a consistent pattern:

1. Check if it is a sponsor ad subscription (special handling)
2. Update subscription records via `WebhookSubscriptionService`
3. Extract customer info and prepare email data
4. Send appropriate notification email
5. Log success or failure

```typescript
async function handleSubscriptionCreated(data: any) {
    // Check for sponsor ad
    if (isSponsorAdSubscription(data)) {
        await handleSponsorAdActivation(data);
        return;
    }

    // Update database
    await webhookSubscriptionService.handleSubscriptionCreated(data);

    // Send email notification
    const customerInfo = extractCustomerInfo(data);
    const emailData = {
        customerName: customerInfo.customerName,
        planName: getPlanName(priceId),
        amount: formatAmount(unitAmount, currency),
        // ...
    };
    await paymentEmailService.sendNewSubscriptionEmail(emailData);
}
```

## LemonSqueezy Webhook Processing

### Event Type Mapping

LemonSqueezy uses different event names that are mapped to the common enum:

```typescript
function mapLemonSqueezyEventType(lemonsqueezyEventType: string): string {
    const eventMapping: Record<string, string> = {
        'subscription_created': WebhookEventType.SUBSCRIPTION_CREATED,
        'subscription_updated': WebhookEventType.SUBSCRIPTION_UPDATED,
        'subscription_cancelled': WebhookEventType.SUBSCRIPTION_CANCELLED,
        'subscription_payment_success': WebhookEventType.SUBSCRIPTION_PAYMENT_SUCCEEDED,
        'subscription_payment_failed': WebhookEventType.SUBSCRIPTION_PAYMENT_FAILED,
        'order_created': WebhookEventType.PAYMENT_SUCCEEDED,
        'order_refunded': WebhookEventType.REFUND_SUCCEEDED,
    };
    return eventMapping[lemonsqueezyEventType] || lemonsqueezyEventType;
}
```

### Custom Data Access

LemonSqueezy uses `custom_data` and `meta.custom_data` for metadata (instead of Stripe's `metadata`):

```typescript
function isSponsorAdSubscription(data: Record<string, unknown>): boolean {
    const customData = data.custom_data as Record<string, string> | undefined;
    const meta = data.meta as Record<string, unknown> | undefined;
    const metaCustomData = meta?.custom_data as Record<string, string> | undefined;
    return customData?.type === 'sponsor_ad' || metaCustomData?.type === 'sponsor_ad';
}
```

## Polar Webhook Processing

Polar uses a more structured architecture with separate files for routing, handling, and types.

### Router Pattern

```typescript
// router.ts
function isValidWebhookEventType(eventType: string): eventType is WebhookEventType {
    const allowedEventTypes: Set<WebhookEventType> = new Set([
        WebhookEventType.SUBSCRIPTION_CREATED,
        WebhookEventType.SUBSCRIPTION_UPDATED,
        // ... all handled types
    ]);
    return allowedEventTypes.has(eventType as WebhookEventType);
}

export async function routeWebhookEvent(
    eventType: string,
    data: PolarWebhookData
): Promise<void> {
    if (!isValidWebhookEventType(eventType)) {
        logger.warn('Invalid or unhandled webhook event type', { eventType });
        return;
    }

    const eventHandlers: Partial<Record<WebhookEventType, Handler>> = {
        [WebhookEventType.SUBSCRIPTION_CREATED]: handleSubscriptionCreated,
        [WebhookEventType.SUBSCRIPTION_UPDATED]: handleSubscriptionUpdated,
        // ... handler map
    };

    const handler = eventHandlers[eventType];
    if (handler) await handler(data);
}
```

The router validates event types against an allowlist before dispatching, preventing unvalidated dynamic method calls. Two Polar events the provider does not map arrive under their Polar names and are routed before that check: `order.paid` (`handleOrderPaid`) and `subscription.revoked` (`handleSubscriptionRevoked`, T-2992). Any other unmapped event is still logged and dropped.

### Signature Verification (Polar)

```typescript
const WEBHOOK_SIGNATURE_HEADER = 'webhook-signature';
const WEBHOOK_TIMESTAMP_HEADER = 'webhook-timestamp';
const WEBHOOK_ID_HEADER = 'webhook-id';

export async function POST(request: NextRequest): Promise<NextResponse> {
    const bodyText = await request.text();
    const body = JSON.parse(bodyText);

    // Validate payload structure
    if (!validateWebhookPayload(body)) {
        return NextResponse.json({ error: 'Invalid webhook payload' }, { status: 400 });
    }

    // Verify signature with all three headers
    const polarProvider = getOrCreatePolarProvider();
    const webhookResult = await polarProvider.handleWebhook(
        body,
        signatureHeader,
        bodyText,           // Raw body for signature verification
        timestampHeader,
        webhookIdHeader
    );

    await routeWebhookEvent(webhookResult.type, webhookResult.data);
    return NextResponse.json({ received: true });
}
```

### Resilient Email Handling

Polar handlers wrap email operations in nested try/catch blocks so email failures never fail the webhook:

```typescript
export async function handleSubscriptionCreated(data: PolarWebhookData): Promise<void> {
    try {
        await webhookSubscriptionService.handleSubscriptionCreated(data);

        try {
            // Email sending - isolated failure domain
            const emailResult = await paymentEmailService.sendNewSubscriptionEmail(emailData);
        } catch (emailError) {
            // Log but don't fail the webhook
            logger.warn('Skipping email notification due to configuration error');
        }
    } catch (error) {
        logger.error('Error handling subscription created');
        throw error;  // Re-throw: database failures should fail the webhook
    }
}
```

## Sponsor Ad Handling

All three providers detect sponsor ad subscriptions via metadata and route them to dedicated handlers:

| Action | Function | Description |
|--------|----------|-------------|
| Payment confirmed | `handleSponsorAdActivation()` | Sets ad status to pending review; for an ad an admin already approved without payment, stores the subscription and its provider on the active ad instead (Stripe and Polar; LemonSqueezy logs it, T-2970) |
| Subscription cancelled | `handleSponsorAdCancellation()` | Cancels the sponsor ad (Stripe and Polar: only when the cancelled subscription is the ad's current one; Polar: a cancellation at period end is acknowledged and `subscription.revoked` ends the ad, T-2992) |
| Payment renewed | `handleSponsorAdRenewal()` | Extends the ad end date (Stripe and Polar: a renewal subscription's payment also becomes the ad's subscription) |

The Stripe handlers live in `lib/payment/sponsor-ad-webhook.ts` and take the sponsor-ad service, so they are unit-tested without the database. The Polar ones live in `lib/payment/polar-sponsor-ad-webhook.ts` (T-2961): `app/api/polar/webhook/handlers.ts` asks them first for every subscription event, and a sponsor-ad subscription, first purchase (`type: 'sponsor_ad'`) or renewal (`type: 'sponsor_ad_renewal'`) on a sponsor-ad product, never reaches the plan path. A renewal subscription's creation, any sponsor-ad subscription update and a failed sponsor-ad payment are acknowledged without changes. Polar sends a paid payment as `order.paid` (it has no `invoice.paid`), which the provider does not map: `app/api/polar/webhook/router.ts` routes it to `handleOrderPaid`, which renews the ad for a sponsor-ad order by its `billing_reason` and acknowledges every other order (Q-004b).

Polar sends `subscription.canceled` as soon as a subscription is set to cancel at the end of its period (from the customer portal or the Polar dashboard), while the subscription stays active and paid until then. A sponsor-ad cancellation whose `cancel_at_period_end` is true and whose `status` is still `active` or `trialing` is therefore acknowledged without changes: the ad runs to its end date and the expiry sweep (`expireEndedSponsorAds`) closes it, as on Stripe, which deletes the subscription only at period end (T-2992). A cancellation whose subscription has already ended (any other status, or no period-end flag) still cancels the ad. Polar sends `subscription.revoked` when the subscription ends (at that period end, at once, or unpaid); the provider does not map it, so the router routes it by its Polar name to `handleSubscriptionRevoked`. For a sponsor-ad subscription it cancels the ad under the same rules as a cancellation: only the ad's current subscription (or any one when the ad stores none) ends it, the write applies only while the ad still stores the subscription the handler read (`expectedSubscriptionId`, T-2972), and an ad that is already over is acknowledged. A revoked subscription of anything else is acknowledged without changes.

## Best Practices

1. **Always verify signatures** -- never process unverified webhooks
2. **Use raw body for signature verification** -- parse JSON separately after verification
3. **Return 200 quickly** -- payment providers retry on non-2xx responses
4. **Isolate email failures** -- wrap email sending in nested try/catch
5. **Validate event types** -- check against an allowlist before dispatching
6. **Log with structured data** -- include event IDs and types in all log entries
7. **Use singleton providers** -- `getOrCreateStripeProvider()` prevents multiple instances
