---
id: lemonsqueezy-deep-dive
title: LemonSqueezy Deep Dive
sidebar_label: LemonSqueezy
sidebar_position: 5
---

# LemonSqueezy Deep Dive

This page covers the complete LemonSqueezy integration, including checkout creation, subscription management, webhook processing, and product sync.

## Overview

LemonSqueezy is a merchant-of-record payment provider that handles tax collection, compliance, and payment processing. The integration uses LemonSqueezy's hosted checkout flow, variant-based product model, and webhook system. Unlike Stripe, LemonSqueezy does not support setup intents or direct payment method management -- all payment handling occurs through their hosted UI.

## Route Table

| Method | Path | Auth | Description |
|--------|------|------|-------------|
| `POST` | `/api/lemonsqueezy/checkout` | Session required | Create checkout session from JSON body |
| `GET` | `/api/lemonsqueezy/checkout` | None | Create checkout session from query params |
| `POST` | `/api/lemonsqueezy/webhook` | Signature required | Process incoming webhook events |

## Checkout Creation (POST)

### Request Body

```typescript
interface LemonSqueezyCheckoutRequest {
  variantId: string;                        // LemonSqueezy product variant ID
  dark?: boolean;                           // Enable dark mode checkout
  customPrice?: number;                     // Ignored: the variant's own price is charged (spec 060 R10)
  metadata?: Record<string, string>;        // Ignored: custom data is set from the session
}
```

### Example Request

```bash
curl -X POST /api/lemonsqueezy/checkout \
  -H "Content-Type: application/json" \
  -H "Cookie: session=..." \
  -d '{
    "variantId": "123456",
    "dark": true
  }'
```

### How It Works

1. Authenticates the user via `auth()`
2. Validates the request body using `validateCheckoutRequestBody()`
3. Builds the parameters with `buildLemonSqueezyCheckoutParams()` (variant and dark mode from the body,
   custom data `{ user_id, email, name }` from the session) and calls `lemonsqueezyProvider.createCustomCheckout()`
4. Returns the checkout URL

### Provider Implementation

The `createCustomCheckout` method creates a LemonSqueezy checkout with comprehensive configuration:

```typescript
const { data, error } = await createCheckout(Number(this.storeId), Number(params.variantId), {
  customPrice: params.customPrice,
  productOptions: {
    redirectUrl: `${env.API_BASE_URL}/billing/success`,
    receiptButtonText: 'View Receipt',
    receiptLinkUrl: `${env.API_BASE_URL}/billing/receipt`,
    receiptThankYouNote: 'Thank you for your purchase!',
    enabledVariants: [Number(params.variantId)]
  },
  checkoutOptions: {
    embed: true,
    media: false,
    logo: false,
    dark: params.dark
  },
  checkoutData: {
    email: params.email,
    custom: params.metadata ?? {},
    variantQuantities: [{ variantId: Number(params.variantId), quantity: 1 }]
  },
  testMode: process.env.NODE_ENV === 'development',
  expiresAt: new Date(Date.now() + 1000 * 60 * 60 * 24 * 30).toISOString()
});
```

### Success Response (200)

```json
{
  "success": true,
  "data": {
    "checkoutUrl": "https://checkout.lemonsqueezy.com/checkout/custom/abc123",
    "email": "user@example.com",
    "variantId": "123456",
    "metadata": {
      "user_id": "user_123abc",
      "email": "user@example.com",
      "name": "John Doe"
    }
  },
  "message": "Checkout session created successfully"
}
```

## Checkout via Query Parameters (GET)

The GET endpoint supports creating checkouts via query parameters for direct link scenarios:

| Parameter | Required | Description |
|-----------|----------|-------------|
| `variantId` | Yes | LemonSqueezy variant ID |
| `email` | Yes | Customer email |
| `customPrice` | No | Validated, then ignored: the variant's own price is charged |
| `metadata` | No | Validated, then ignored: no client custom data is forwarded |

## Subscription Management

### Creating Subscriptions

Subscriptions are created through the checkout flow. The `createSubscription` method wraps LemonSqueezy's checkout API:

```typescript
const { data, error } = await createCheckout(Number(this.storeId), finalProductId, {
  checkoutOptions: {
    embed: true,
    subscriptionPreview: true
  },
  checkoutData: {
    email: email || '',
    custom: metadata ?? {}
  }
});
```

### Cancelling Subscriptions

```typescript
async cancelSubscription(subscriptionId: string): Promise<SubscriptionInfo> {
  const { data, error } = await cancelSubscription(Number(subscriptionId));
  return {
    id: subscriptionId,
    status: 'canceled' as SubscriptionStatus,
    // ...
  };
}
```

### Updating Subscriptions

The update method supports plan changes, pausing, resuming, and reactivation:

```typescript
// Plan change via variant ID
if (params.priceId) {
  updatePayload.variantId = Number(params.priceId);
}

// Pause subscription
if (params.metadata?.pauseMode) {
  updatePayload.pause = {
    mode: params.metadata.pauseMode as 'void' | 'free',
    resumesAt: params.metadata.pauseUntil || null
  };
}

// Resume subscription
if (params.metadata?.resumeAction) {
  if (currentSubscription?.status === 'paused') {
    updatePayload.pause = null;
  } else if (currentSubscription?.status === 'cancelled') {
    updatePayload.cancelled = false;
  }
}
```

## Webhook Processing

### Signature Verification

LemonSqueezy uses HMAC SHA-256 for webhook signature verification. The provider verifies signatures using the Web Crypto API:

```typescript
const cryptoKey = await crypto.subtle.importKey(
  'raw', encoder.encode(this.webhookSecret),
  { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']
);
const signatureBuffer = await crypto.subtle.sign('HMAC', cryptoKey, messageData);
const calculatedSignature = hashArray.map(b => b.toString(16).padStart(2, '0')).join('');

if (calculatedSignature !== signature) {
  return { received: false, type: 'verification_failed', ... };
}
```

### Event Mapping

| LemonSqueezy Event | Internal Type |
|-------------------|---------------|
| `subscription_created` | `SUBSCRIPTION_CREATED` |
| `subscription_updated` | `SUBSCRIPTION_UPDATED` |
| `subscription_resumed` | `SUBSCRIPTION_UPDATED` |
| `subscription_expired` | `SUBSCRIPTION_UPDATED` |
| `subscription_paused` | `SUBSCRIPTION_UPDATED` |
| `subscription_unpaused` | `SUBSCRIPTION_UPDATED` |
| `subscription_cancelled` | `SUBSCRIPTION_CANCELLED` |
| `subscription_payment_success` | `SUBSCRIPTION_PAYMENT_SUCCEEDED` |
| `subscription_payment_failed` | `SUBSCRIPTION_PAYMENT_FAILED` |
| `subscription_trial_will_end` | `SUBSCRIPTION_TRIAL_ENDING` |
| `order_created` | `PAYMENT_SUCCEEDED` |
| `order_refunded` | `REFUND_SUCCEEDED` |

### Webhook Handler Structure

Subscription events go through `createLemonSqueezySubscriptionEvents` (`lib/payment/lemonsqueezy-subscription-events.ts`).
Each handler resolves `true` (acknowledge) or `false` (answer 503 so LemonSqueezy redelivers it), and
dispatches on the paid variant, not on `custom_data`:

```typescript
created: guarded('subscription created', async (resource) => {
  const variant = await variantOf(resource); // variant_id → plan / sponsor ad / unknown
  if (variant.kind === 'plan') {
    return runPlan('subscription created', () =>
      plans.handleSubscriptionCreated(toSubscriptionServiceData(resource, now(), variant.planId))
    );
  }
  if (variant.kind === 'sponsor_ad') return activateSponsorAd(resource, variant.interval);
  warnUnknownVariant(resource, 'no subscription row written');
  return true;
}),
```

### Plan and Sponsor Ad Detection

`custom_data` is buyer-controlled (a checkout link accepts `checkout[custom][...]`), so it never decides
what a subscription grants ([spec 060](../spec/060-lemonsqueezy-webhook-integrity/spec.md) R9-R11,
`lib/payment/lemonsqueezy-subscription-events.ts`):

- The plan comes from the event's `variant_id`, looked up in the variant catalog built from the pricing
  configuration (`lib/payment/lemonsqueezy-variant-catalog.ts`). On `subscription_created` an unknown variant
  writes no row; an update on one only changes the status and dates of a row that already exists, never its
  plan. `update-plan` and `update` only move a subscription to a plan variant (R12).
- A sponsor ad is activated only by a `LEMONSQUEEZY_SPONSOR_{WEEKLY,MONTHLY}_VARIANT_ID` subscription whose
  interval matches the ad named in `custom_data.sponsor_ad_id`. Renewals, cancellations and payment failures
  act on the ad only when it is already bound to the same subscription id; the one exception is the paid
  first invoice of a renewal subscription, which may bind an unbound ad (next rule).
- A renewal subscription (`type: 'sponsor_ad_renewal'`) is bound by its paid first invoice, which renews the
  ad, only when the custom data carries the server's `renewal_signature` (signed for the ad, the user it names
  and the paid variant's interval), its variant (read from LemonSqueezy, an invoice carries none) has the ad's interval, the
  custom `user_id` is the owner, the customer email is a verified address of the owner, the ad is expired or
  active and does not keep another subscription while active. A renewal of an ad still pending payment or
  review, or one whose variant LemonSqueezy cannot be asked about, answers 503 and is retried; any other
  refusal (a cancelled or rejected ad included) is logged and acknowledged (R18).
- The signature (T-3035, `lib/payment/sponsor-ad-renewal-signature.ts`) is an HMAC-SHA256 of the renewal
  marker, the ad id, the owner's user id and the ad's interval, keyed from the auth secret (`AUTH_SECRET`, or the
  legacy `COOKIE_SECRET`) under a fixed purpose label, and compared with `timingSafeEqual`. A buy link can write
  `checkout[custom][...]` but cannot sign it, so a stranger who knows the owner's id and address can no longer
  bind their subscription to the owner's ad. The renew route opens no checkout it cannot sign (`500` without an
  auth secret) and gives the checkout a 24-hour `expires_at`. Renewal checkouts opened before this shipped carry
  no signature and never expire: a payment of one is refused, logged and acknowledged like any other refusal,
  and its subscription has to be cancelled in LemonSqueezy. Rotating the auth secret does the same to renewal
  checkouts not yet paid. The key has no capital letters because the LemonSqueezy SDK sends every camelCase key
  in snake_case, custom-data keys included.
- Custom-data keys (T-3037, spec 060 R19): for that same reason the checkout routes write every key the webhook
  reads with no capital letters (`user_id`, `sponsor_ad_id`, `item_slug`, `is_renewal`, `type`,
  `renewal_signature`), so what they write is what comes back in `meta.custom_data`. The webhook reads each field
  through `lemonSqueezyCustomField` (`lib/payment/lemonsqueezy-custom-data.ts`): the snake_case key first, then
  its camelCase spelling, which a buy link's `checkout[custom][...]` may use. Before T-3037 the routes wrote
  `userId` and `sponsorAdId`, which arrived as `user_id` and `sponsor_ad_id` while the webhook read the camelCase
  keys: a paid sponsor ad stayed pending payment, a renewal opened from the app was refused as naming no ad, and a
  plan row got its owner only through the verified-email match.

## Customer Management

The provider follows the same three-step customer resolution pattern as other providers:

1. Check user metadata for `lemonsqueezy_customer_id`
2. Query the `PaymentAccount` database table
3. Create a new customer via the LemonSqueezy API

```typescript
const { data, error } = await createCustomer(Number(this.storeId), {
  email: params.email,
  name: params.name || '',
  city: params.metadata?.city || '',
  region: params.metadata?.region || '',
  country: params.metadata?.country || ''
});
```

## Error Handling

| Status | Error Code | Cause |
|--------|-----------|-------|
| 400 | `VALIDATION_ERROR` | Invalid request body or parameters |
| 401 | `Unauthorized` | No authenticated session |
| 500 | `CONFIGURATION_ERROR` | Missing environment variables |
| 500 | `INTERNAL_ERROR` | Unhandled error |
| 503 | `PAYMENT_SERVICE_ERROR` | LemonSqueezy API unavailable |

## Configuration Requirements

| Variable | Required | Description |
|----------|----------|-------------|
| `LEMONSQUEEZY_API_KEY` | Yes | LemonSqueezy API key |
| `LEMONSQUEEZY_WEBHOOK_SECRET` | Yes | Webhook signing secret |
| `LEMONSQUEEZY_STORE_ID` | Yes | Numeric store ID |

## Limitations

- **No setup intents**: LemonSqueezy does not support saving cards without a purchase. The `createSetupIntent` method throws an error.
- **No direct refund API**: Refunds must be processed through the LemonSqueezy dashboard.
- **Variant-based pricing**: Products use variant IDs instead of price IDs. Plan changes use `variantId`.

## Security Considerations

- Webhook signatures are verified using HMAC SHA-256
- The raw body text is used for signature verification to prevent JSON re-serialization issues
- API keys are never exposed to the client
- Development mode logging sanitizes PII (email addresses are partially redacted)

## Related Pages

- [Stripe Checkout Deep Dive](./stripe-checkout-deep-dive.md)
- [Polar Deep Dive](./polar-deep-dive.md)
- [Solidgate Deep Dive](./solidgate-deep-dive.md)
- [Payment Provider Architecture](./payment-provider-architecture.md)
