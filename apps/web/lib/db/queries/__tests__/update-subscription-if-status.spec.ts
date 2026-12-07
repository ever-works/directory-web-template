import assert from 'node:assert/strict';
import Module from 'node:module';
import { beforeEach, describe, it } from 'node:test';
import { PgDialect } from 'drizzle-orm/pg-core';

/**
 * Run with: `pnpm --filter @ever-works/web test:unit`
 *
 * Spec 071 (#1285, review of #1291): a failed payment decides the row's new status from the row it
 * read. `updateSubscription` matches on id and tenant only, so a cancellation stored between that
 * read and the write was overwritten (CANCELLED became PAUSED). `updateSubscriptionIfStatus` adds the
 * status the caller read to the condition, so a row whose status changed in between is not matched
 * and keeps its status.
 *
 * The real query module is loaded with the database and the tenant lookup stubbed; the condition is
 * rendered with drizzle's Postgres dialect.
 */
type Update = { set: Record<string, unknown>; where: unknown };

const TENANT = 'tenant-a';
let updates: Update[] = [];
let returned: unknown[] = [];

const db = {
	update: () => ({
		set: (set: Record<string, unknown>) => ({
			where: (where: unknown) => {
				updates.push({ set, where });
				return { returning: async () => returned };
			}
		})
	})
};

const stubs: Record<string, unknown> = {
	'../drizzle': { db },
	'@/lib/auth/tenant': { getTenantId: async () => TENANT }
};

const loader = Module as unknown as { _load: (request: string, ...rest: unknown[]) => unknown };
const originalLoad = loader._load;
loader._load = function (this: unknown, request: string, ...rest: unknown[]) {
	if (Object.prototype.hasOwnProperty.call(stubs, request)) return stubs[request];
	return originalLoad.call(this, request, ...rest);
};
type Write = (id: string, ...rest: unknown[]) => Promise<unknown>;
const subscriptionQueries = require('../subscription.queries') as {
	updateSubscription: Write;
	updateSubscriptionIfStatus: Write;
};
loader._load = originalLoad;

function rendered(where: unknown) {
	return new PgDialect().sqlToQuery(where as never);
}

beforeEach(() => {
	updates = [];
	returned = [];
});

describe('updateSubscriptionIfStatus', () => {
	it('matches the row by id, tenant and the status the caller read', async () => {
		returned = [{ id: 'row_1', status: 'paused' }];
		const row = await subscriptionQueries.updateSubscriptionIfStatus('row_1', 'active', { status: 'paused' });

		assert.deepEqual(row, { id: 'row_1', status: 'paused' });
		assert.equal(updates.length, 1);
		assert.equal(updates[0].set.status, 'paused');
		assert.ok(updates[0].set.updatedAt instanceof Date);
		const { sql, params } = rendered(updates[0].where);
		assert.match(sql, /"subscriptions"\."id" = \$1/);
		assert.match(sql, /"subscriptions"\."tenant_id" = \$2/);
		assert.match(sql, /"subscriptions"\."status" = \$3/);
		assert.deepEqual(params, ['row_1', TENANT, 'active']);
	});

	it('answers null when no row still holds that status, so the caller keeps the stored one', async () => {
		returned = [];
		assert.equal(
			await subscriptionQueries.updateSubscriptionIfStatus('row_1', 'active', { status: 'paused' }),
			null
		);
	});

	it('leaves updateSubscription matching on id and tenant only, for the other handlers', async () => {
		returned = [{ id: 'row_1' }];
		await subscriptionQueries.updateSubscription('row_1', { status: 'cancelled' });
		const { sql, params } = rendered(updates[0].where);
		assert.doesNotMatch(sql, /"status"/);
		assert.deepEqual(params, ['row_1', TENANT]);
	});
});
