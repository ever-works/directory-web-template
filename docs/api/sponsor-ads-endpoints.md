---
id: sponsor-ads-endpoints
title: "Sponsor Ads API Endpoints"
sidebar_label: "Sponsor Ads"
sidebar_position: 16
---

# Sponsor Ads API Endpoints

The Sponsor Ads API manages the full lifecycle of sponsored advertisements: creation, payment checkout, renewal, cancellation, and statistics. It integrates with multiple payment providers (Stripe, LemonSqueezy, Polar) for billing.

**Source files:**
- `template/app/api/sponsor-ads/route.ts`
- `template/app/api/sponsor-ads/checkout/route.ts`
- `template/app/api/sponsor-ads/user/route.ts`
- `template/app/api/sponsor-ads/user/[id]/route.ts`
- `template/app/api/sponsor-ads/user/[id]/cancel/route.ts`
- `template/app/api/sponsor-ads/user/[id]/renew/route.ts`
- `template/app/api/sponsor-ads/user/stats/route.ts`

## Endpoint Summary

| Method | Path | Auth | Description |
|--------|------|------|-------------|
| GET | `/api/sponsor-ads` | None | Get active sponsor ads (public) |
| POST | `/api/sponsor-ads/checkout` | Session | Create checkout session |
| GET | `/api/sponsor-ads/user` | Session | List user's sponsor ads |
| POST | `/api/sponsor-ads/user` | Session | Submit new sponsor ad |
| GET | `/api/sponsor-ads/user/{id}` | Session | Get single sponsor ad |
| POST | `/api/sponsor-ads/user/{id}/cancel` | Session | Cancel a sponsor ad |
| POST | `/api/sponsor-ads/user/{id}/renew` | Session | Renew a sponsor ad |
| GET | `/api/sponsor-ads/user/stats` | Session | Get user's ad statistics |

---

## GET `/api/sponsor-ads`

Returns active sponsor ads with associated item data for public display. **No authentication required.**

An ad is returned only inside its paid period: `status` is `active` and `endDate` is missing or still ahead. At its `endDate` instant it leaves this list (and every public sponsor slot), even before the daily expiration job sets the row to `expired` (spec 004 AC-9); the admin list keeps showing it. A renewal moves `endDate` forward (spec 004 AC-8).

### Query Parameters

| Parameter | Type | Required | Default | Description |
|-----------|------|----------|---------|-------------|
| `limit` | integer | No | 10 | Max ads to return (1-50) |

### Response: 200

```json
{
  "success": true,
  "data": [
    {
      "sponsor": {
        "id": "sp_123",
        "itemSlug": "featured-tool",
        "status": "active",
        "interval": "monthly",
        "startDate": "2026-11-01T00:00:00.000Z",
        "endDate": "2026-12-01T00:00:00.000Z"
      },
      "item": {
        "name": "Featured Tool",
        "slug": "featured-tool",
        "description": "A great tool",
        "icon_url": "https://example.com/icon.png",
        "category": "productivity"
      }
    }
  ]
}
```

`sponsor` carries only these public fields (`PublicSponsorAd`, built by `toPublicSponsorAd` in `apps/web/lib/sponsor-ads/public-sponsor-ad.ts`). The sponsor's user id, the payment provider, customer and subscription ids, the amount and currency, and the review and cancellation details stay on the server.

---

## POST `/api/sponsor-ads/checkout`

Creates a payment checkout session for an approved sponsor ad. Supports Stripe, LemonSqueezy, and Polar providers.

### Request Body

| Field | Type | Required | Description |
|-------|------|----------|-------------|
| `sponsorAdId` | string | **Yes** | ID of the approved sponsor ad |
| `successUrl` | string | No | Redirect URL after successful payment |
| `cancelUrl` | string | No | Redirect URL after cancelled payment |

### Security: Open Redirect Prevention

Redirect URLs are validated against the application's origin to prevent open redirect attacks:

```ts
function validateRedirectUrl(url, allowedOrigin) {
  const urlObj = new URL(url, allowedOrigin);
  const allowedUrlObj = new URL(allowedOrigin);
  // Only allow same protocol, hostname, and port
  return urlObj.protocol === allowedUrlObj.protocol &&
    urlObj.hostname === allowedUrlObj.hostname &&
    urlObj.port === allowedUrlObj.port;
}
```

Invalid URLs are silently replaced with safe defaults.

### Response: 200

```json
{
  "success": true,
  "data": {
    "checkoutId": "cs_live_abc123",
    "checkoutUrl": "https://checkout.stripe.com/pay/cs_live_abc123",
    "provider": "stripe"
  },
  "message": "Checkout session created successfully"
}
```

### Error Responses

| Status | Description |
|--------|-------------|
| 400 | Missing sponsor ad ID, ad not in `pending_payment` status, or missing price config |
| 401 | Not authenticated |
| 403 | User does not own this sponsor ad |
| 404 | Sponsor ad not found |

---

## GET `/api/sponsor-ads/user`

Returns a paginated list of sponsor ads belonging to the authenticated user.

### Query Parameters

| Parameter | Type | Required | Default | Description |
|-----------|------|----------|---------|-------------|
| `page` | integer | No | 1 | Page number |
| `limit` | integer | No | 10 | Items per page |
| `status` | string | No | -- | Filter: `"pending"`, `"approved"`, `"rejected"`, `"active"`, `"expired"`, `"cancelled"` |
| `interval` | string | No | -- | Filter by billing interval |
| `search` | string | No | -- | Text search filter |

Query parameters are validated using the `querySponsorAdsSchema` Zod schema.

### Response: 200

```json
{
  "success": true,
  "data": [
    {
      "id": "sp_123",
      "itemSlug": "my-tool",
      "status": "active",
      "interval": "monthly"
    }
  ],
  "pagination": {
    "page": 1,
    "limit": 10,
    "total": 5,
    "totalPages": 1,
    "hasNext": false,
    "hasPrev": false
  }
}
```

---

## POST `/api/sponsor-ads/user`

Creates a new sponsor ad submission. The ad starts in a pending state awaiting admin approval.

### Request Body

| Field | Type | Required | Description |
|-------|------|----------|-------------|
| `itemSlug` | string | **Yes** | Slug of the item to sponsor |
| `itemName` | string | **Yes** | Display name of the item |
| `itemIconUrl` | string | No | Icon URL |
| `itemCategory` | string | No | Item category |
| `itemDescription` | string | No | Description (max 500 chars) |
| `interval` | `"weekly"` or `"monthly"` | **Yes** | Subscription interval |

### Response: 201 Created

```json
{
  "success": true,
  "data": {
    "id": "sp_new123",
    "status": "pending",
    "interval": "monthly"
  },
  "message": "Sponsor ad submission created successfully. Pending admin approval."
}
```

### 400 -- Duplicate Submission

```json
{
  "success": false,
  "error": "You already have an active sponsor ad"
}
```

Returned while the user has a pending ad for the item, or an `active` ad still inside its paid window. An ad whose `endDate` has passed does not block a new sponsorship, even before the daily expiration job sets it to `expired` (spec 004 AC-9).

---

## GET `/api/sponsor-ads/user/{id}`

Retrieves a single sponsor ad owned by the authenticated user. Returns 404 if the ad does not exist or belongs to another user (to prevent information leakage).

---

## POST `/api/sponsor-ads/user/{id}/cancel`

Cancels a sponsor ad. Only ads with status `pending_payment`, `pending`, or `active` can be cancelled.

If the ad stores a provider subscription, it is stopped first; then the ad is marked cancelled, only while it still stores the subscription that was read. An ad that stores no subscription is marked cancelled without stopping anything. For LemonSqueezy this is the case when an admin force-approved the ad before its checkout was paid: a normal LemonSqueezy purchase stores its subscription when the payment is confirmed, but a checkout paid for an ad that is already active is left unbound (T-2970). Cancelling such an ad in the app does not stop that billing; the owner cancels the subscription in LemonSqueezy. When a paid checkout (T-2970) or a renewal stores another subscription on the ad in between, the ad is read again and that subscription is stopped too (up to 3 attempts; after that the route answers `500`). T-2972.

### Request Body

| Field | Type | Required | Description |
|-------|------|----------|-------------|
| `cancelReason` | string | No | Reason for cancellation (max 500 chars) |

### Response: 200

```json
{
  "success": true,
  "data": { "id": "sp_123", "status": "cancelled" },
  "message": "Sponsor ad cancelled successfully"
}
```

### Error Responses

| Status | Description |
|--------|-------------|
| 400 | Cannot cancel ad with current status |
| 403 | User does not own this sponsor ad |
| 404 | Sponsor ad not found |
| 500 | The ad was not cancelled (for example its subscription changed on each of 3 attempts); retry |

---

## POST `/api/sponsor-ads/user/{id}/renew`

Creates a checkout session to renew an expired sponsor ad, or an active one that stores no `subscriptionId` (an ad an admin approved without payment, and whose owner has not paid a checkout opened before that: on Stripe and Polar such a payment stores its subscription on the ad, T-2970). On LemonSqueezy that payment is not stored, because the buyer can write the checkout's custom data: the subscription is only logged with the ad, so an active ad without `subscriptionId` may still have a paid LemonSqueezy subscription. It does not renew the ad, `POST /api/sponsor-ads/user/{id}/cancel` does not stop it (cancel it in LemonSqueezy), and the ad stays eligible for Renew. An active ad that stores a subscription already renews through it every cycle, so it is refused with `409`: a renewal would start a second subscription while the first keeps billing (T-2960). Ads in any other status get `400`. Rule: `sponsorAdRenewalCheckoutDecision` in `apps/web/lib/payment/sponsor-ad-lifecycle.ts`; the client sponsorships list shows Renew only when it answers `allow` (`canStartSponsorAdRenewal`).

The renewal is a new subscription (metadata `type: 'sponsor_ad_renewal'`). With Stripe or Polar, its paid payment renews the ad and makes that subscription the ad's `subscriptionId` (and its customer the ad's `customerId`), so `POST /api/sponsor-ads/user/{id}/cancel` stops the subscription that bills now. When the subscription it replaced is deleted or cancelled later, the ad is not cancelled. On Polar, the renewal subscription is never booked as a plan subscription (T-2961). On LemonSqueezy its paid first invoice does the same, but only when the custom data carries this route's signature (`renewal_signature`, an HMAC of the renewal marker, the ad, the owner and the ad's interval keyed from the auth secret, T-3035) for the ad and the user it names and the paid variant's interval, the custom data names the ad's owner, the subscription's variant has the ad's interval, the checkout email is a verified address of the owner, and the ad does not keep another subscription while active, because the buyer can write LemonSqueezy custom data (a buy link accepts `checkout[custom][...]`) but cannot sign it. The LemonSqueezy checkout expires 24 hours after this route opens it, and without an auth secret (`AUTH_SECRET` or `COOKIE_SECRET`) the route opens none and answers `500`. A renewal checkout opened before the signature shipped carries none and never expires: when it is paid the renewal is refused and logged like any other refusal below, so the owner cancels that subscription in LemonSqueezy. This route and `POST /api/sponsor-ads/checkout` write the LemonSqueezy custom-data keys with no capital letters (`user_id`, `sponsor_ad_id`, `item_slug`, `is_renewal`), because the LemonSqueezy SDK sends every camelCase key in snake_case and the webhook reads them as they arrive (T-3037, spec 060 R19); before T-3037 a renewal opened from the app was refused as naming no ad and a paid first purchase left the ad pending payment. A renewal whose variant LemonSqueezy cannot be asked about answers `503`, whatever its signature, because the variant's interval is needed to check the signature; once the signature verifies, a renewal of an ad still pending payment or review also answers `503`, so LemonSqueezy retries both (a missing or wrong signature is refused and acknowledged before the ad is read); any other refusal is logged and not applied, and that subscription has to be cancelled in LemonSqueezy ([spec 060](../spec/060-lemonsqueezy-webhook-integrity/spec.md) R18, T-2991).

### Request Body

| Field | Type | Required | Description |
|-------|------|----------|-------------|
| `successUrl` | string | No | Redirect URL after payment |
| `cancelUrl` | string | No | Redirect URL on cancellation |

### Response: 200

```json
{
  "success": true,
  "data": {
    "checkoutId": "cs_renewal_abc",
    "checkoutUrl": "https://checkout.stripe.com/pay/cs_renewal_abc",
    "provider": "stripe"
  },
  "message": "Renewal checkout session created successfully"
}
```

### Response: 409

The ad is `active` and stores a subscription, which renews it. No checkout is created.

```json
{
  "success": false,
  "error": "This sponsor ad is active and already renews through its subscription every cycle. It can be renewed here once it has expired."
}
```

---

## GET `/api/sponsor-ads/user/stats`

Returns statistics for the authenticated user's sponsor ads including status breakdown, interval distribution, and revenue metrics.

### Response: 200

```json
{
  "success": true,
  "stats": {
    "overview": {
      "total": 15,
      "pendingPayment": 2,
      "pending": 3,
      "active": 5,
      "rejected": 1,
      "expired": 3,
      "cancelled": 1
    },
    "byInterval": {
      "weekly": 8,
      "monthly": 7
    },
    "revenue": {
      "totalRevenue": 45000,
      "weeklyRevenue": 20000,
      "monthlyRevenue": 25000
    }
  }
}
```

Revenue values are in **minor currency units** (for example, cents for USD).

---

## Payment Provider Configuration

The active payment provider is determined by `NEXT_PUBLIC_PAYMENT_PROVIDER` (defaults to `"stripe"`). Each provider requires its own set of price/variant ID environment variables:

| Provider | Weekly Price Env Var | Monthly Price Env Var |
|----------|---------------------|-----------------------|
| Stripe | `STRIPE_SPONSOR_WEEKLY_PRICE_ID` | `STRIPE_SPONSOR_MONTHLY_PRICE_ID` |
| LemonSqueezy | `LEMONSQUEEZY_SPONSOR_WEEKLY_VARIANT_ID` | `LEMONSQUEEZY_SPONSOR_MONTHLY_VARIANT_ID` |
| Polar | `POLAR_SPONSOR_WEEKLY_PRICE_ID` | `POLAR_SPONSOR_MONTHLY_PRICE_ID` |

---

## Related Source Files

| File | Purpose |
|------|---------|
| `template/app/api/sponsor-ads/route.ts` | Public active ads endpoint |
| `template/app/api/sponsor-ads/checkout/route.ts` | Checkout session creation |
| `template/app/api/sponsor-ads/user/route.ts` | User ads list and creation |
| `template/app/api/sponsor-ads/user/[id]/route.ts` | Single ad retrieval |
| `template/app/api/sponsor-ads/user/[id]/cancel/route.ts` | Ad cancellation |
| `template/app/api/sponsor-ads/user/[id]/renew/route.ts` | Ad renewal |
| `template/app/api/sponsor-ads/user/stats/route.ts` | User statistics |
| `template/lib/services/sponsor-ad.service.ts` | Business logic layer |
| `template/lib/validations/sponsor-ad.ts` | Zod validation schemas |
| `template/lib/payment/config/payment-provider-manager.ts` | Payment provider factory |
