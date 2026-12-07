-- Apply each paid sponsor-ad renewal once (T-2972)
--
-- Adds sponsor_ads.last_renewal_payment_id: the payment (Stripe invoice, Polar
-- order, LemonSqueezy subscription invoice) whose renewal the ad applied last.
-- `renewSponsorAd` (apps/web/lib/services/sponsor-ad.service.ts) skips a payment
-- the ad already applied, so a redelivered webhook no longer extends the ad by a
-- period nobody paid for. Existing ads stay NULL: nothing to compare yet.
--
-- Generated with drizzle-kit and trimmed to this column: the snapshot chain
-- still lacked "item_submission_plans" (hand-written 0046), so the generated
-- file also re-created that table. 0047_snapshot.json now records it.
--
-- Additive and idempotent: safe to re-run.

ALTER TABLE "sponsor_ads" ADD COLUMN IF NOT EXISTS "last_renewal_payment_id" text;
