-- Item Submission Plans (Spec 064)
--
-- The paid plan a submitter picked on the submit wizard and when they chose to pay
-- for it: before the review (`pay_at_start`) or once approved (`pay_at_end`). Items
-- live in the content repository, so this side table is keyed by the item slug.
-- Whether a submission is paid is never stored here: it follows the submitter's
-- subscription.
--
-- Additive, idempotent — safe to re-run.

CREATE TABLE IF NOT EXISTS "item_submission_plans" (
  "id" text PRIMARY KEY NOT NULL,
  "item_slug" text NOT NULL,
  "user_id" text NOT NULL,
  "plan" text NOT NULL,
  "payment_flow" text NOT NULL,
  "created_at" timestamp DEFAULT now() NOT NULL,
  "updated_at" timestamp DEFAULT now() NOT NULL,
  "tenant_id" text
);

DO $$ BEGIN
  ALTER TABLE "item_submission_plans"
    ADD CONSTRAINT "item_submission_plans_user_id_users_id_fk"
    FOREIGN KEY ("user_id") REFERENCES "users"("id") ON DELETE cascade ON UPDATE no action;
EXCEPTION
  WHEN duplicate_object THEN NULL;
END $$;

DO $$ BEGIN
  ALTER TABLE "item_submission_plans"
    ADD CONSTRAINT "item_submission_plans_tenant_id_tenant_id_fk"
    FOREIGN KEY ("tenant_id") REFERENCES "tenant"("id") ON DELETE cascade ON UPDATE no action;
EXCEPTION
  WHEN duplicate_object THEN NULL;
END $$;

CREATE UNIQUE INDEX IF NOT EXISTS "item_submission_plans_tenant_slug_idx"
  ON "item_submission_plans" ("tenant_id", "item_slug");
CREATE INDEX IF NOT EXISTS "item_submission_plans_user_id_idx" ON "item_submission_plans" ("user_id");
