import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, it } from 'node:test';

/**
 * Spec 064: `0046_item_submission_plans` creates the table `itemSubmissionPlans` in `schema.ts`
 * describes. Startup and build run migrations on every deployment, so the file must be safe to run
 * again. The schema module imports the database client and cannot be loaded under `tsx --test`, so
 * both files are read as text. Run with: `pnpm --filter @ever-works/web test:unit`
 */

const MIGRATION = readFileSync(join(__dirname, '../migrations/0046_item_submission_plans.sql'), 'utf8');
const SCHEMA = readFileSync(join(__dirname, '../schema.ts'), 'utf8');

const COLUMNS = ['id', 'item_slug', 'user_id', 'plan', 'payment_flow', 'created_at', 'updated_at', 'tenant_id'];

describe('item_submission_plans migration', () => {
	it('creates every column the schema declares', () => {
		for (const column of COLUMNS) {
			assert.match(MIGRATION, new RegExp(`"${column}" `), `migration column ${column}`);
			assert.match(SCHEMA, new RegExp(`\\('${column}'`), `schema column ${column}`);
		}
	});

	it('keeps one plan per submission and tenant', () => {
		assert.match(
			MIGRATION,
			/CREATE UNIQUE INDEX IF NOT EXISTS "item_submission_plans_tenant_slug_idx"\s+ON "item_submission_plans" \("tenant_id", "item_slug"\)/
		);
		assert.match(
			SCHEMA,
			/uniqueIndex\('item_submission_plans_tenant_slug_idx'\)\.on\(table\.tenantId, table\.itemSlug\)/
		);
	});

	it('can run again on a database that already has the table', () => {
		assert.match(MIGRATION, /CREATE TABLE IF NOT EXISTS "item_submission_plans"/);
		const constraints = MIGRATION.match(/ADD CONSTRAINT/g) ?? [];
		const guardedConstraints = MIGRATION.match(/WHEN duplicate_object THEN NULL/g) ?? [];
		assert.equal(guardedConstraints.length, constraints.length);
		assert.doesNotMatch(MIGRATION, /CREATE INDEX "|CREATE UNIQUE INDEX "/);
	});

	it('removes the plans of a deleted user', () => {
		assert.match(MIGRATION, /FOREIGN KEY \("user_id"\) REFERENCES "users"\("id"\) ON DELETE cascade/);
	});
});
