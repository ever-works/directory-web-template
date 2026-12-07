import assert from 'node:assert/strict';
import Module from 'node:module';
import { beforeEach, test } from 'node:test';

import type { SQL } from 'drizzle-orm';
import { PgDialect } from 'drizzle-orm/pg-core';

/**
 * Run with: `pnpm --filter @ever-works/web test:unit`
 *
 * T-2972. A renewal read the ad and wrote the next period by id alone, so two renewals that read
 * the same end date both wrote the same next one (a paid period lost), and a cancel that landed in
 * between was undone. The in-app cancel read the ad, stopped its subscription, then wrote by id
 * alone, so a first-purchase subscription stored in between (T-2970) kept billing a cancelled ad.
 *
 * Both writes are now one conditional UPDATE:
 *
 * - `renewSponsorAdIfUnchanged` changes the row only while it still has the status, the end date
 *   and the subscription the renewal read (`end_date IS NULL` / `subscription_id IS NULL` when it
 *   read none), and writes the renewal payment with the period;
 * - `cancelSponsorAdIfSubscriptionUnchanged` changes the row only while it stores the subscription
 *   the cancel read (`subscription_id IS NULL` when it read none).
 *
 * Each answers null when no row changed, and the service reads the ad again. The real repository
 * is loaded with `server-only`, the database, the content loader and the tenant lookup replaced;
 * the stub database records each UPDATE (values and WHERE clause, rendered by Drizzle's Postgres
 * dialect) and answers `RETURNING` with the rows a test sets.
 */

type Repository = typeof import('../sponsor-ad.repository');
type Update = { values: Record<string, unknown>; where: SQL };

const state = {
	updates: [] as Update[],
	/** The rows the next UPDATE changed: empty when its WHERE matched none. */
	changed: [] as Record<string, unknown>[]
};

const db = {
	update() {
		return {
			set(values: Record<string, unknown>) {
				return {
					where(where: SQL) {
						return {
							async returning() {
								state.updates.push({ values, where });
								return state.changed;
							}
						};
					}
				};
			}
		};
	}
};

const stubs: Record<string, unknown> = {
	'server-only': {},
	'@/lib/db/drizzle': { db },
	'@/lib/content': { getCachedItems: async () => [] },
	'@/lib/auth/tenant': { getTenantId: async () => 'tenant_1' }
};

const loader = Module as unknown as { _load: (request: string, ...rest: unknown[]) => unknown };
const originalLoad = loader._load;
loader._load = function (this: unknown, request: string, ...rest: unknown[]) {
	if (Object.prototype.hasOwnProperty.call(stubs, request)) return stubs[request];
	return originalLoad.call(this, request, ...rest);
};
const repo = require('../sponsor-ad.repository') as Repository;
loader._load = originalLoad;

const dialect = new PgDialect();
/** The WHERE clause as Postgres receives it, with every run of whitespace collapsed. */
const rendered = (where: SQL) => {
	const query = dialect.sqlToQuery(where);
	return { sql: query.sql.replace(/\s+/g, ' '), params: query.params };
};

const END = new Date('2026-12-08T10:00:00.000Z');
const NEXT_START = new Date(END);
const NEXT_END = new Date('2026-12-15T10:00:00.000Z');

beforeEach(() => {
	state.updates = [];
	state.changed = [];
});

test('a renewal changes the row only while it has the status, the end date and the subscription that were read', async () => {
	await repo.renewSponsorAdIfUnchanged(
		'ad_1',
		{ status: 'active', endDate: END, subscriptionId: 'sub_first' },
		{ startDate: NEXT_START, endDate: NEXT_END, lastRenewalPaymentId: 'in_1' }
	);

	assert.equal(state.updates.length, 1);
	const { sql, params } = rendered(state.updates[0].where);
	assert.ok(sql.includes('"sponsor_ads"."id" = $1'), sql);
	assert.ok(sql.includes('"sponsor_ads"."status" = $2'), `a cancel between the read and the write is undone: ${sql}`);
	assert.ok(sql.includes('"sponsor_ads"."end_date" = $3'), `two renewals can write the same period: ${sql}`);
	assert.ok(
		sql.includes('"sponsor_ads"."subscription_id" = $4'),
		`a subscription attached between the read and the write is replaced unseen: ${sql}`
	);
	// Bound the way the column writes it, so the value read back compares equal.
	assert.deepEqual(params, ['ad_1', 'active', END.toISOString(), 'sub_first']);
});

test('a renewal of an ad that read no end date and no subscription requires both to be still empty', async () => {
	await repo.renewSponsorAdIfUnchanged(
		'ad_1',
		{ status: 'expired', endDate: null, subscriptionId: null },
		{ startDate: NEXT_START, endDate: NEXT_END }
	);

	const { sql, params } = rendered(state.updates[0].where);
	assert.ok(sql.includes('"sponsor_ads"."end_date" is null'), sql);
	assert.ok(sql.includes('"sponsor_ads"."subscription_id" is null'), sql);
	assert.deepEqual(params, ['ad_1', 'expired']);
});

test('a renewal writes the active status, the period, the billing fields and the payment it applies', async () => {
	await repo.renewSponsorAdIfUnchanged(
		'ad_1',
		{ status: 'expired', endDate: END, subscriptionId: 'sub_first' },
		{
			startDate: NEXT_START,
			endDate: NEXT_END,
			subscriptionId: 'sub_renewal',
			customerId: 'cus_renewal',
			paymentProvider: 'polar',
			lastRenewalPaymentId: 'order_1'
		}
	);

	const { values } = state.updates[0];
	assert.equal(values.status, 'active');
	assert.equal(values.startDate, NEXT_START);
	assert.equal(values.endDate, NEXT_END);
	assert.equal(values.subscriptionId, 'sub_renewal');
	assert.equal(values.customerId, 'cus_renewal');
	assert.equal(values.paymentProvider, 'polar');
	assert.equal(values.lastRenewalPaymentId, 'order_1');
	assert.ok(values.updatedAt instanceof Date);
});

test('a renewal that names no payment leaves the stored payment as it is', async () => {
	await repo.renewSponsorAdIfUnchanged(
		'ad_1',
		{ status: 'active', endDate: END, subscriptionId: 'sub_first' },
		{ startDate: NEXT_START, endDate: NEXT_END }
	);

	assert.ok(!('lastRenewalPaymentId' in state.updates[0].values), 'the stored payment id is overwritten');
});

test('a renewal whose condition matches no row answers null; one that matches answers the row', async () => {
	state.changed = [];
	assert.equal(
		await repo.renewSponsorAdIfUnchanged(
			'ad_1',
			{ status: 'active', endDate: END, subscriptionId: 'sub_first' },
			{ startDate: NEXT_START, endDate: NEXT_END }
		),
		null
	);
	state.changed = [{ id: 'ad_1', status: 'active', endDate: NEXT_END }];
	assert.deepEqual(
		await repo.renewSponsorAdIfUnchanged(
			'ad_1',
			{ status: 'active', endDate: END, subscriptionId: 'sub_first' },
			{ startDate: NEXT_START, endDate: NEXT_END }
		),
		{ id: 'ad_1', status: 'active', endDate: NEXT_END }
	);
});

test('a cancel changes the row only while it stores the subscription that was read', async () => {
	await repo.cancelSponsorAdIfSubscriptionUnchanged('ad_1', 'sub_first', 'No longer needed');

	assert.equal(state.updates.length, 1);
	const { sql, params } = rendered(state.updates[0].where);
	assert.ok(sql.includes('"sponsor_ads"."id" = $1'), sql);
	assert.ok(
		sql.includes('"sponsor_ads"."subscription_id" = $2'),
		`a subscription stored meanwhile is not checked: ${sql}`
	);
	assert.deepEqual(params, ['ad_1', 'sub_first']);

	const { values } = state.updates[0];
	assert.equal(values.status, 'cancelled');
	assert.equal(values.cancelReason, 'No longer needed');
	assert.ok(values.cancelledAt instanceof Date);
	assert.ok(values.updatedAt instanceof Date);
});

test('a cancel that read no subscription requires the ad to store none still', async () => {
	await repo.cancelSponsorAdIfSubscriptionUnchanged('ad_1', null, 'No longer needed');

	const { sql, params } = rendered(state.updates[0].where);
	assert.ok(
		sql.includes('"sponsor_ads"."subscription_id" is null'),
		`an attached subscription is not checked: ${sql}`
	);
	assert.deepEqual(params, ['ad_1']);

	state.changed = [];
	assert.equal(await repo.cancelSponsorAdIfSubscriptionUnchanged('ad_1', null), null);
});
