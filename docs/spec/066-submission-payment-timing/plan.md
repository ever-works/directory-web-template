---
id: spec-066-submission-payment-timing-plan
title: 'Spec 066 — Plan'
sidebar_label: '066 Plan'
---

# Plan — `066-submission-payment-timing`

## Approach

Reuse what exists: the plan subscription checkout of `/pricing`, the Pay Now / Pay Later
toggle of `PlanCard`, the `payment.flowSelector` strings (all 21 locales) and the
`getUserPlan` lookup. Add one side table and one pure rule.

## Data

- `item_submission_plans` (migration `0046`): `id`, `item_slug`, `user_id` → `users`,
  `plan`, `payment_flow`, timestamps, `tenant_id`; unique on (`tenant_id`, `item_slug`).
  Additive and idempotent.
- No paid flag is stored. `getSubmissionPaymentStatus` (`lib/submit/submission-payment.ts`)
  derives the state from the plan, the flow, the item status and the submitter's plan.

## Server

- `lib/submit/submission-payment-records.ts`: records the plan of a new submission and adds
  `payment` to listed items, through an injected store (unit-tested in memory).
- `lib/services/submission-payment.service.ts`: wires that store to the database queries
  (`lib/db/queries/item-submission-plan.queries.ts`) and `getUserPlan`.
- `POST /api/client/items` records; `GET /api/client/items` and `GET /api/admin/items` add
  `payment`. `clientCreateItemSchema` declares the two new optional fields.

## Client

- `PricingSection` shows the toggle on paid cards in review mode (not with the `manual`
  provider) and reports the flow through `onSelectFlow`; `DetailsForm` keeps it in
  `formData.paymentFlow`.
- `ReviewStep` shows the plan and timing; `SubmitFormClient` sends them and opens the
  checkout path when the answer is `due`.
- `usePricingSection` applies `?flow=`.
- `SubmissionPaymentStatusLine` / `SubmissionPaymentLabel` in the submissions list, its
  detail modal and the admin items list.
- Fixes needed on the way: `ToggleGroup` buttons get `type="button"` (they submitted the
  wizard form), and `PlanCard` decides "paid plan" from its `plan` prop instead of the
  translated title.

## Risks

- A submitter who already pays for Standard and picks Premium is asked to pay; the checkout
  then changes their plan for all their listings, as on `/pricing`.
- The plan checkouts trust client-supplied price data on Stripe and Polar (found while
  mapping this feature); a submission's `paid` state is exactly as trustworthy as the plan.
