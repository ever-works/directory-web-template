import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, it } from 'node:test';

/**
 * T-2972: `sponsor_ads.last_renewal_payment_id` holds the payment (Stripe invoice, Polar order,
 * LemonSqueezy subscription invoice) whose renewal the ad last applied, so a redelivered payment
 * does not extend the ad again. Startup and build run migrations on every deployment, so the file
 * must be safe to run again. The schema is read as text, like the other migration specs.
 * Run with: `pnpm --filter @ever-works/web test:unit`
 */

const MIGRATIONS = join(__dirname, '../migrations');
const TAG = '0047_sponsor_ad_last_renewal_payment';
const SCHEMA = readFileSync(join(__dirname, '../schema.ts'), 'utf8');

const journal = () =>
	(JSON.parse(readFileSync(join(MIGRATIONS, 'meta/_journal.json'), 'utf8')) as { entries: { tag: string }[] })
		.entries;

describe('sponsor_ads.last_renewal_payment_id migration', () => {
	it('is journaled, so drizzle runs it', () => {
		assert.ok(
			journal().some((entry) => entry.tag === TAG),
			`${TAG} is not in the drizzle journal`
		);
		assert.ok(existsSync(join(MIGRATIONS, `${TAG}.sql`)), `${TAG}.sql is missing`);
	});

	it('adds the nullable column the schema declares, and can run again', () => {
		const migration = readFileSync(join(MIGRATIONS, `${TAG}.sql`), 'utf8');
		assert.match(migration, /ALTER TABLE "sponsor_ads" ADD COLUMN IF NOT EXISTS "last_renewal_payment_id" text;/);
		assert.doesNotMatch(migration, /NOT NULL/, 'existing ads have no renewal payment');
		assert.match(SCHEMA, /lastRenewalPaymentId: text\('last_renewal_payment_id'\),/);
	});
});
