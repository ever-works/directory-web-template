---
id: spec-064-submission-payment-timing
title: 'Spec 064 — Submission payment timing'
sidebar_label: '064 Submission payment timing'
---

# Feature spec — `064-submission-payment-timing`

> **Status:** in-progress · **Plan:** [`plan.md`](./plan.md) · **Tasks:** [`tasks.md`](./tasks.md)

## 1. Summary

A visitor who picks Standard or Premium on step 2 of `/submit` chooses when to pay for it:
**Pay now** (before the review) or **Pay later** (once the submission is approved). The
choice is kept with the submission, the submitter sees when payment is due and pays through
the plan checkout `/pricing` already runs, and admins see the same state in the items list.

## 2. Motivation

The plan cards of the wizard set `selectedPlan`, but nothing sent it: every submission was a
free one and no payment was ever asked for. The "Pay Now" / "Pay Later" toggle and its
translated wording ("Payment processed immediately. Priority review queue." / "Charged only
after your submission is approved.") existed only on `/pricing`, where "Pay Later" simply
opened `/submit`.

## 3. Requirements

- **R1.** On the wizard's plan step, the Standard and Premium cards show the Pay now / Pay
  later toggle. The choice is kept in the wizard form and shown on the review step with the
  plan. Free shows no toggle.
- **R2.** `POST /api/client/items` accepts two optional fields: `plan`
  (`free` | `standard` | `premium`) and `payment_flow` (`pay_at_start` | `pay_at_end`, default
  `pay_at_end`). A request without them is a free submission and behaves exactly as before.
- **R3.** A paid plan and its timing are stored in the `item_submission_plans` table, one row
  per tenant and item slug, never in the item YAML (whose writer drops unknown fields and
  whose read path is public).
- **R4.** Paying is buying the plan's subscription through the existing `/pricing` checkout.
  A submission counts as **paid** when the submitter's effective plan (`getUserPlan`) is the
  plan picked or a higher one. Nothing the browser sends can mark a submission paid.
- **R5.** Payment state per submission:
    - `due`: pay now and not paid; or pay later, approved and not paid.
    - `after_approval`: pay later, not approved yet, not paid.
    - `paid`: covered by the submitter's current plan.
    - `none` (not shown): a free submission, or a rejected one that was never paid.
- **R6.** Pay now does not skip the review: the submission waits in the review queue like any
  other. After a pay-now submission whose state is `due`, the wizard opens
  `/pricing?plan=<plan>&flow=pay_at_start`, where the plan card starts the checkout.
- **R7.** `/pricing` reads `?flow=pay_at_start|pay_at_end` and starts on that flow; the
  stored flow is neither restored over it nor replaced on that visit.
- **R11.** "Next Step" on the plan step opens the review step and never submits the form;
  only "Submit Product" does.
- **R8.** `GET /api/client/items` and `GET /api/admin/items` add `payment: { plan, flow,
status }` to items submitted with a paid plan. The submissions list shows the state and a
  "Pay Now" link to the checkout while it is `due`; the admin list shows the state without the
  link.
- **R9.** With `pricing.provider: manual` (spec 046) the wizard shows no toggle and sends
  `pay_at_end`: this site runs no checkout of its own.
- **R10.** Without a database, or when it fails, the submission is created as before and no
  payment state is recorded or shown.

## 4. Out of scope

- A one-time charge per submission. There is no one-time price, fulfilment or payment record
  in the codebase; payment is the plan subscription.
- Hiding an approved pay-later submission until it is paid. Approval publishes it as today;
  the plan's extras follow the subscription.
- An email or notification when payment becomes due after approval.
- Ordering the admin review queue by payment.
- The existing weaknesses of the plan checkouts (client-supplied price and plan on Stripe and
  Polar, unchecked return URLs), which this feature inherits and does not change.

## 5. Acceptance criteria

- **AC-1.** A signed-in visitor picks Standard, chooses Pay now and submits: the item is
  `pending`, a row is stored, the response has `payment.status: "due"`, and the browser opens
  `/pricing?plan=standard&flow=pay_at_start`.
- **AC-2.** The same with Pay later: `payment.status: "after_approval"`, the browser opens
  `/client/submissions`, and the row shows "Pay after approval". Once an admin approves it,
  the row shows "Awaiting payment" with "Pay Now".
- **AC-3.** A submitter whose active plan is Premium submits with Standard: `paid`.
- **AC-4.** A free submission, and a request without the new fields, store nothing and
  return no `payment`.
- **AC-5.** The toggle never submits the wizard form, and shows in every language.

## 6. Test plan

- Unit: `lib/submit/__tests__/submission-payment*.spec.ts`,
  `lib/payment/__tests__/payment-flow-param.spec.ts`,
  `lib/payment/__tests__/plan-card-flow-toggle.spec.ts`,
  `lib/db/__tests__/item-submission-plans-migration.spec.ts`.
- Playwright: `apps/web-e2e/tests/client/submission-payment-timing.spec.ts` (API level, plus
  the wizard when the site shows paid plans).
