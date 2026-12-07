---
id: webhook-subscription-service
title: "Webhook Subscription Service Deep Dive"
sidebar_label: "Webhook Subscription Service"
sidebar_position: 49
---

# Webhook Subscription Service

## Overview

The Webhook Subscription Service processes inbound payment provider webhook events related to subscriptions. It handles the complete set of subscription lifecycle events -- creation, updates, cancellations, payment successes, payment failures, and trial endings -- translating provider-specific data formats into the application's internal subscription model. The service supports multiple payment providers (Stripe, LemonSqueezy, SolidGate) through a configurable provider abstraction and status mapping system.

## Architecture

The Webhook Subscription Service is the entry point for all subscription-related webhook events from payment providers. It receives raw event data, transforms it using the `formatData` utility, and orchestrates database operations through the shared query layer. Each webhook handler follows a consistent pattern: find-or-create the subscription, update its state, log the change, and return a structured result.

```
Payment Provider (Stripe/LemonSqueezy/SolidGate)
        |
   Webhook API Route (/api/webhooks/stripe)
        |
   webhook-subscription.service.ts  (event handlers)
        |
   +----------------+------------------+
   | lib/db/queries  | formatData()    |
   | (DB operations) | (data transform)|
   +----------------+------------------+
        |
   Database (subscriptions, subscription_history)
```

## API Reference

### Types

#### `WebhookSubscriptionData`

Normalized subscription data format used internally after transforming raw webhook payloads.

```typescript
interface WebhookSubscriptionData {
  id: string;
  userId: string;
  planId: string;
  status: string;
  startDate: Date;
  endDate: Date;
  subscriptionId: string;
  subscription?: string;       // Parent subscription ID (for invoice events)
  invoiceId?: string;
  priceId: string;
  customerId: string;
  currency: string;
  amount: number;
  amountDue?: number;
  amountPaid?: number;
  interval: string;
  intervalCount: number;
  trialStart: number;
  trialEnd: number;
  cancelledAt?: Date;
  cancelAtPeriodEnd: boolean;
  cancelReason: string;
  metadata: Record<string, any>;
  createdAt: Date;
  updatedAt: Date;
  paymentProvider?: string;
  customer_email?: string;
  customer_name?: string;
  periodEnd?: number;
  periodStart?: number;
  hostedInvoiceUrl?: string;
  invoicePdf?: string;
}
```

#### `WebhookProcessingResult`

Standard result type for all webhook handlers.

```typescript
interface WebhookProcessingResult {
  success: boolean;
  message: string;
  subscriptionId?: string;
  customer?: { customer_email?: string; customer_name?: string };
  error?: string;
  /**
   * Set on a failure of a plan write (the handleSubscription* handlers): false when a redelivery
   * cannot fix it (the subscription row or user does not exist), true otherwise. Other failure
   * results omit it; assertPlanWrite treats an omitted value as retryable.
   */
  retryable?: boolean;
  data?: any;
}
```

### Utility Functions

#### `formatData(data: any, paymentProvider?: PaymentProvider): WebhookSubscriptionData`

Standalone utility function that transforms raw Stripe webhook payloads into the normalized `WebhookSubscriptionData` format. Extracts nested fields from Stripe's data structure (e.g., `items.data[0].price.unit_amount`). LemonSqueezy events are adapted to the same layout by `toSubscriptionServiceData` (`lib/payment/lemonsqueezy-webhook.ts`); their price and period come from the LemonSqueezy Prices API (spec 060 R17).

**Parameters:**
| Parameter | Type | Description |
|-----------|------|-------------|
| `data` | `any` | Raw webhook event data from the payment provider |
| `paymentProvider` | `PaymentProvider` | Provider identifier (default: `STRIPE`) |

### Class: WebhookSubscriptionService

#### `constructor(paymentProvider?: PaymentProvider)`

Creates a new instance for a specific payment provider. Defaults to `PaymentProvider.STRIPE`.

### Event Handlers

#### `handleSubscriptionCreated(data: any, providerSubscriptionId?: string): Promise<WebhookProcessingResult>`

Processes subscription creation webhooks. Checks for existing subscriptions (idempotency), resolves the user from customer data, creates a new subscription record, and logs the event.

The row is keyed on the payload's own `id`, the subscription id of a subscription event. `providerSubscriptionId` overrides it for a caller that holds another object: `handleSubscriptionPaymentSucceeded` passes the subscription a paid invoice names, so a row it creates is stored under `sub_…`, not the invoice id ([spec 071](../spec/071-failed-payment-subscription-row/spec.md) R8).

**Behavior:**
1. Formats raw data using `formatData`
2. Checks for existing subscription (prevents duplicates)
3. Checks that the metadata `userId` names a user that exists (`userExists`); the customer email is never looked up ([spec 060](../spec/060-lemonsqueezy-webhook-integrity/spec.md) R14). Otherwise nothing is inserted and the event is acknowledged (`WebhookTargetMissingError`, `retryable: false`), except a paid invoice (a caller that passes `providerSubscriptionId`) whose subscription's metadata (`extractSubscriptionMetadataUserId`) names an existing user: it fails as retryable (`SubscriptionRowPendingError`), so it is redelivered until its subscription event stores the row ([spec 071](../spec/071-failed-payment-subscription-row/spec.md) R10, #1294)
4. Creates subscription with `PENDING` status mapped from provider status
5. Logs to subscription history
6. Returns created subscription

---

#### `handleSubscriptionUpdated(data: any): Promise<WebhookProcessingResult>`

Processes subscription update webhooks. If the subscription does not exist, it falls back to creating one. Tracks field-level changes between the old and new state.

**Updated fields:** status, planId, endDate, amount, priceId, currency, interval, intervalCount, trialStart, trialEnd, cancelAtPeriodEnd, metadata.

`amount` follows `updatedSubscriptionAmount` (`lib/payment/stored-amount.ts`): the price's `unit_amount` when the event carries one (a zero price stores 0), `null` when the price has no flat amount (`unit_amount: null`: tiered or usage-based), and the stored amount only when the event carries no price amount. The free plan is always 0.

---

#### `handleSubscriptionCancelled(data: any): Promise<WebhookProcessingResult>`

Processes cancellation webhooks. Sets status to `CANCELLED`, records the cancellation timestamp and reason, and logs the event.

---

#### `handleSubscriptionPaymentSucceeded(data: any): Promise<WebhookProcessingResult>`

Processes successful payment webhooks (typically invoice.paid events). Activates the subscription, extends the billing period, and stores invoice data (PDF URL, hosted invoice URL). Returns customer email and name for potential follow-up actions.

**Key fields updated:** status (ACTIVE, see below), endDate, amountDue, amountPaid, periodEnd, periodStart, invoicePdf, hostedInvoiceUrl, invoiceId. `endDate` and `periodEnd` come from the invoice's top-level `period_end`.

**Lookup:** the subscription the event names, read with `extractProviderSubscriptionId` as for a failed payment ([spec 071](../spec/071-failed-payment-subscription-row/spec.md) R8, Q-071a): a Stripe invoice's top-level `subscription` (API versions before 2025-03-31) or `parent.subscription_details.subscription` (2025 and later), which the LemonSqueezy adapter sets too. Until Q-071a only the second was read, so a paid invoice on an endpoint pinned to an older API version looked the row up with no subscription id and never found it. When the payload names no subscription, the lookup gets what it got before, `formatData(...).subscription` (normally `undefined`, which postgres.js rejects, so the write fails as retryable; Q-071d). A missing row goes to `handleSubscriptionCreated` with the subscription the invoice names, so it is stored under `sub_…`; with `createIfMissing: false` (LemonSqueezy) it is a success that changes nothing. The `payment_succeeded` history row records the subscription id it looked up.

**Status logic** (spec 071 R9, Q-071c):
- A `CANCELLED` or `EXPIRED` row keeps its status: an invoice paid after the subscription ended does not give access back.
- Any other row (`PENDING`, `PAUSED`, `ACTIVE`) becomes `ACTIVE`.
- The status is written only when it changes, and then only while the row still holds the status the handler read: `queries.updateSubscriptionIfStatus`. When no row matches (a cancellation stored in between), a warning is logged, the stored status stays, and the handler still succeeds.
- The invoice's details (period, amounts, invoice id and URLs, `updatedAt`) are written whatever happens to the status.

---

#### `handleSubscriptionPaymentFailed(data: any): Promise<WebhookProcessingResult>`

Processes failed payment webhooks ([spec 071](../spec/071-failed-payment-subscription-row/spec.md)). Never creates a row and never moves one to `ACTIVE`.

**Lookup:** the subscription the event names, read with `extractProviderSubscriptionId` (`lib/payment/stripe-payload-refs.ts`): a Stripe invoice's top-level `subscription` (API versions before 2025-03-31) or `parent.subscription_details.subscription` (2025 and later), which the LemonSqueezy adapter sets too. When the payload names no subscription, its own `id` is used, as before. For a Polar or Solidgate subscription event that `id` is the subscription id, so the row is found as before. For a Stripe invoice that names no subscription (a one-off invoice) it is the invoice id, which normally matches no row, so the write takes the not-found path. Until #1285 the row was looked up by the payload's `id`, which on a Stripe invoice is the invoice id, so a Stripe payment failure never found its row.

**Status logic:**
- A row that is not `ACTIVE` keeps its status.
- An `ACTIVE` row is set to `PAUSED` when `metadata.final_failure` is set, or when the subscription's own state is `past_due`, `unpaid` or `paused`: the `status` of an expanded subscription on the invoice, or the payload's `status` when the payload is the subscription. An invoice's own `status` (`open`, ...) is never read as that state, and Solidgate's `failed` does not pause (it may be the payment's own status).
- Otherwise the row stays `ACTIVE` while the provider retries; the subscription events that follow (Stripe's `customer.subscription.updated` to `past_due`, `.deleted`) carry the outcome.
- The status is written only when it changes, and then only while the row still holds the status the handler read: `queries.updateSubscriptionIfStatus` updates `WHERE id = … AND tenant_id = … AND status = <status read>`. When no row matches (another event, such as a cancellation, changed the status in between), the change is skipped and logged, the stored status stays, and the handler still succeeds.

---

#### `handlePaymentSucceeded(data: any): Promise<WebhookProcessingResult>`

Handles generic (non-subscription) payment success events. Currently logs and returns the formatted data for future extension.

---

#### `handlePaymentFailed(data: any): Promise<WebhookProcessingResult>`

Handles generic (non-subscription) payment failure events. Currently logs and returns the formatted data.

---

#### `handleSubscriptionTrialEnding(data: WebhookSubscriptionData): Promise<WebhookProcessingResult>`

Processes trial-ending webhooks. Logs the event with the trial end date for notification purposes.

---

#### `processWebhookEvent(eventType: WebhookEventType, data: WebhookSubscriptionData): Promise<WebhookProcessingResult>`

Main entry point that routes webhook events to the appropriate handler based on event type. Validates data before processing.

**Supported event types:**
- `SUBSCRIPTION_CREATED`
- `SUBSCRIPTION_UPDATED`
- `SUBSCRIPTION_CANCELLED`
- `SUBSCRIPTION_PAYMENT_SUCCEEDED`
- `SUBSCRIPTION_PAYMENT_FAILED`
- `SUBSCRIPTION_TRIAL_ENDING`

### Private Methods

#### `userExists(userId: unknown): Promise<boolean>`

Whether a user id taken from webhook metadata names a user that exists (`getUserByIdStrict`). A created row's owner is only ever the user the payload's metadata `userId` names; a paid invoice's subscription metadata user decides only whether the invoice waits for the subscription event. The customer email is never looked up: the buyer sets it, and a match by email is the LemonSqueezy webhook's alone, for a verified address, which passes the user it found as `metadata.userId` (spec 060 R14). It replaced `findUserByCustomerData` (#1294), which also looked the email up, only to decide whether to attempt an insert the NOT NULL `userId` column then refused.

---

#### `mapProviderStatusToInternal(providerStatus: string): SubscriptionStatusValues`

Maps payment provider-specific statuses to internal status enum values.

| Provider Status | Internal Status |
|----------------|-----------------|
| `active`, `trialing`, `on_trial` | `ACTIVE` |
| `canceled`, `cancelled` | `CANCELLED` |
| `incomplete`, `pending` | `PENDING` |
| `incomplete_expired`, `expired` | `EXPIRED` |
| `past_due`, `unpaid`, `paused`, `failed` | `PAUSED` |

---

#### `getChangedFields(oldData: Subscription, newData: any): Record<string, { old: any; new: any }>`

Computes a diff of changed fields between the existing subscription and the update data. Checks: `status`, `planId`, `amount`, `currency`, `interval`, `endDate`.

---

#### `validateWebhookData(data: any): boolean`

Validates that required fields are present: `subscriptionId`, `customerId`, `paymentProvider`, `status`, `currentPeriodStart`. Also validates the payment provider value and date format.

---

#### `sanitizeMetadata(metadata: any): Record<string, any>`

Sanitizes metadata by stripping non-primitive values. Only allows strings, numbers, booleans, and arrays of primitives.

## Implementation Details

- **Idempotency:** `handleSubscriptionCreated` checks for existing subscriptions before creating new ones, preventing duplicate records from webhook retries.
- **Graceful fallback:** `handleSubscriptionUpdated` falls back to `handleSubscriptionCreated` if the subscription is not found, handling out-of-order webhook delivery.
- **Multi-provider support:** The service accepts a `PaymentProvider` at construction time and uses provider-specific status mapping, making it reusable across Stripe, LemonSqueezy, and SolidGate.
- **Amount conversion:** Amounts from webhooks (typically in cents) are converted to decimal using `convertCentsToDecimal` before storage.
- **Timestamp conversion:** Unix timestamps from payment providers are converted to Date objects using `convertNumberToDate`.
- **Change tracking:** The `getChangedFields` method provides a diff of what changed between subscription states, stored in the history log for audit purposes.

## Database Interactions

| Operation | Query Function | Table |
|-----------|---------------|-------|
| Find by provider ID | `queries.getSubscriptionByProviderSubscriptionId()` | `subscriptions` |
| Create subscription | `queries.createSubscription()` | `subscriptions` |
| Update subscription | `queries.updateSubscription()` | `subscriptions` |
| Change the status a failed payment decided, only while the row holds the status read | `queries.updateSubscriptionIfStatus()` | `subscriptions` |
| Log change | `queries.logSubscriptionChange()` | `subscription_history` |
| Find user by ID | `queries.getUserByIdStrict()` (throws a database error; `getUserById()` answers `null`) | `users` |

## Error Handling

- All handlers return structured `WebhookProcessingResult` objects with `success: boolean` and `error?: string`.
- Errors are caught at the handler level, logged to console with descriptive prefixes, and returned as failure results.
- A failure of a plan write handler (`handleSubscriptionCreated`, `Updated`, `Cancelled`, `PaymentSucceeded`, `PaymentFailed`, `TrialEnding`) carries `retryable`. It is `false` when the event names a subscription row (cancel, payment failed, trial ending) or a user (new subscription) that does not exist, and `true` for any other error, such as a database error, or a paid invoice whose subscription row has not been stored yet while its subscription's metadata names an existing user (`SubscriptionRowPendingError`, spec 071 R10). The other failure results (invalid data, an unhandled event type, `handlePaymentSucceeded`, `handlePaymentFailed`) omit it.
- The Stripe dispatcher reads a plan write's result through `assertPlanWrite` (`lib/payment/relay-fulfilment.ts`): a retryable failure, or one that omits `retryable`, is answered `502` so Stripe redelivers the event; `retryable: false` is logged and acknowledged, and the handler returns before its email, since no plan row was stored. The failed-payment handler goes on: the customer's payment did fail whether or not a row is stored (the invoice names no subscription, or its subscription event was not stored yet), so the email is still sent, and the billing issue opens only for a stored subscription.
- `userExists` returns `false` (with a warning) only when no user matches. It uses `getUserByIdStrict`, which throws a database error (`getUserById` logs it and answers `null`), so a failed lookup is reported as retryable instead of as a missing user.
- Validation failures in `validateWebhookData` log specific missing fields.
- The service never throws uncaught exceptions -- all errors are captured and returned.

## Usage Examples

```typescript
import { WebhookSubscriptionService, formatData } from '@/lib/services/webhook-subscription.service';
import { PaymentProvider } from '@/lib/constants';
import { WebhookEventType } from '@/lib/payment/types/payment-types';

// Create service for Stripe webhooks
const webhookService = new WebhookSubscriptionService(PaymentProvider.STRIPE);

// Process a webhook event via the router
const result = await webhookService.processWebhookEvent(
  WebhookEventType.SUBSCRIPTION_CREATED,
  webhookData
);

// Or call handlers directly
const createResult = await webhookService.handleSubscriptionCreated(stripeEventData);
const paymentResult = await webhookService.handleSubscriptionPaymentSucceeded(invoiceData);

if (paymentResult.success && paymentResult.customer) {
  // Send confirmation email to customer
  await sendEmail(paymentResult.customer.customer_email);
}

// Use the standalone format utility
const normalized = formatData(rawStripeData, PaymentProvider.STRIPE);
```

## Configuration

| Variable | Required | Description |
|----------|----------|-------------|
| `DATABASE_URL` | Yes | Database connection for subscription storage |
| `STRIPE_SECRET_KEY` | Yes | Required for Stripe webhook signature verification (at the route level) |

The payment provider is configured per-instance via the constructor parameter.

## Related Services

- [Subscription Service](./subscription-service-deep-dive.md) -- Core subscription management (non-webhook operations)
- [Stripe Products Service](./stripe-products-service.md) -- Product and pricing data from Stripe
- [Notification Service](./notification-service-deep-dive.md) -- In-app notifications for payment events
- [Webhook Service](./webhook-service.md) -- General webhook handling and routing
