import assert from 'node:assert/strict';
import Module from 'node:module';
import { beforeEach, test } from 'node:test';

import type { SQL } from 'drizzle-orm';
import { PgDialect } from 'drizzle-orm/pg-core';

/**
 * Run with: `pnpm --filter @ever-works/web test:unit`
 *
 * T-2970, review of #1255. A first-purchase subscription paid for an ad an admin approved without
 * payment is stored on the active ad. The service read the ad, checked that it stored no
 * subscription, then wrote by id alone, so two deliveries that both read the ad before either
 * wrote both passed the check, and the second write replaced the first subscription: that one
 * kept billing, and the in-app cancel could no longer stop it. The write is now one conditional
 * UPDATE (`attachSubscriptionToActiveSponsorAd`): it changes the row only while the ad is active
 * and stores no subscription (null or blank, as `sponsorAdFirstPurchaseDecision` reads it), and
 * answers null when no row changed, so the second delivery never overwrites the first.
 *
 * The real repository is loaded with `server-only`, the database, the content loader and the
 * tenant lookup replaced. The stub database records each UPDATE (its values and its WHERE clause,
 * rendered by Drizzle's Postgres dialect) and answers `RETURNING` with the rows a test sets, as
 * Postgres answers it with the rows the UPDATE changed. The module graph is CommonJS under
 * `tsx --test`, so intercepting `Module._load` is enough.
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

const fields = { subscriptionId: 'sub_late', customerId: 'cus_late', paymentProvider: 'stripe' };

beforeEach(() => {
	state.updates = [];
	state.changed = [];
});

test('the attach changes a row only while the ad is active and stores no subscription', async () => {
	await repo.attachSubscriptionToActiveSponsorAd('ad_1', fields);

	assert.equal(state.updates.length, 1);
	const { sql, params } = rendered(state.updates[0].where);
	assert.ok(sql.includes('"sponsor_ads"."id" = $1'), sql);
	assert.ok(sql.includes('"sponsor_ads"."status" = $2'), sql);
	assert.ok(
		sql.includes(`("sponsor_ads"."subscription_id" is null or btrim("sponsor_ads"."subscription_id") = '')`),
		`a stored subscription can be replaced: ${sql}`
	);
	assert.deepEqual(params, ['ad_1', 'active']);
});

test('the attach writes the subscription, its customer and its provider, never the status or the dates', async () => {
	await repo.attachSubscriptionToActiveSponsorAd('ad_1', fields);

	const { values } = state.updates[0];
	assert.equal(values.subscriptionId, 'sub_late');
	assert.equal(values.customerId, 'cus_late');
	assert.equal(values.paymentProvider, 'stripe');
	assert.ok(values.updatedAt instanceof Date);
	for (const field of ['status', 'startDate', 'endDate']) {
		assert.ok(!(field in values), `attaching a subscription writes ${field}`);
	}
});

test('the second of two attaches that read the same ad changes no row and gets null', async () => {
	// The first UPDATE matches the row and stores its subscription.
	state.changed = [{ id: 'ad_1', status: 'active', subscriptionId: 'sub_a' }];
	assert.deepEqual(await repo.attachSubscriptionToActiveSponsorAd('ad_1', { ...fields, subscriptionId: 'sub_a' }), {
		id: 'ad_1',
		status: 'active',
		subscriptionId: 'sub_a'
	});

	// The second carries the same condition, which the stored subscription no longer meets.
	state.changed = [];
	assert.equal(await repo.attachSubscriptionToActiveSponsorAd('ad_1', { ...fields, subscriptionId: 'sub_b' }), null);

	assert.equal(state.updates.length, 2);
	assert.equal(rendered(state.updates[1].where).sql, rendered(state.updates[0].where).sql);
});
