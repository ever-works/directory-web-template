import assert from 'node:assert/strict';
import Module from 'node:module';
import { beforeEach, describe, it } from 'node:test';
import { PgDialect } from 'drizzle-orm/pg-core';

/**
 * Run with: `pnpm --filter @ever-works/web test:unit`
 *
 * `setVote` stores a vote with one upsert on the `(user, item)` unique index. That index has no
 * tenant column, so an unconditional conflict update would rewrite a vote the same user left in
 * another tenant (it can happen when the request tenant comes from the host and the client profile
 * from another tenant). The update must carry a `tenantId = <current tenant>` condition, and when no
 * row comes back (the conflicting vote belongs to another tenant) the call must throw rather than
 * report a vote that was never stored.
 *
 * The real query module is loaded with the database, the tenant lookup and the item query stubbed.
 */
type Conflict = { target: unknown[]; set: Record<string, unknown>; setWhere?: unknown };

const TENANT = 'tenant-a';
let conflict: Conflict | undefined;
let inserted: Record<string, unknown> | undefined;
let returned: unknown[] = [];

const db = {
	insert: () => ({
		values: (row: Record<string, unknown>) => {
			inserted = row;
			return {
				onConflictDoUpdate: (config: Conflict) => {
					conflict = config;
					return { returning: async () => returned };
				}
			};
		}
	})
};

const stubs: Record<string, unknown> = {
	'../drizzle': { db },
	'./item.queries': { getItemIdFromSlug: (slug: string) => slug },
	'@/lib/auth/tenant': { getTenantId: async () => TENANT }
};

const loader = Module as unknown as { _load: (request: string, ...rest: unknown[]) => unknown };
const originalLoad = loader._load;
loader._load = function (this: unknown, request: string, ...rest: unknown[]) {
	if (Object.prototype.hasOwnProperty.call(stubs, request)) return stubs[request];
	return originalLoad.call(this, request, ...rest);
};
const voteQueries = require('../vote.queries') as { setVote: (vote: Record<string, unknown>) => Promise<unknown> };
loader._load = originalLoad;

const VOTE = { userId: 'client-1', itemId: 'some-item', voteType: 'downvote' };

beforeEach(() => {
	conflict = undefined;
	inserted = undefined;
	returned = [{ id: 'vote-1', ...VOTE, tenantId: TENANT }];
});

describe('setVote', () => {
	it('inserts the vote under the current tenant', async () => {
		await voteQueries.setVote(VOTE);
		assert.equal(inserted?.tenantId, TENANT);
		assert.equal(inserted?.voteType, 'downvote');
	});

	it('updates only the vote type on conflict, and only for a row of the current tenant', async () => {
		await voteQueries.setVote(VOTE);
		assert.ok(conflict, 'no conflict update was configured');
		assert.equal(conflict.target.length, 2);
		assert.equal(conflict.set.voteType, 'downvote');
		assert.ok(!('tenantId' in conflict.set), 'the conflict update rewrites the tenant');
		assert.ok(conflict.setWhere, 'the conflict update has no tenant condition');
		const { sql, params } = new PgDialect().sqlToQuery(conflict.setWhere as never);
		assert.match(sql, /tenant_id/);
		assert.deepEqual(params, [TENANT]);
	});

	it('gives a replaced vote the fresh created_at and updated_at of the insert, as the old delete-then-insert did', async () => {
		// The dashboard and engagement charts bucket votes by created_at
		await voteQueries.setVote(VOTE);
		assert.ok(conflict, 'no conflict update was configured');
		const dialect = new PgDialect();
		assert.equal(dialect.sqlToQuery(conflict.set.createdAt as never).sql, 'excluded.created_at');
		assert.equal(dialect.sqlToQuery(conflict.set.updatedAt as never).sql, 'excluded.updated_at');
	});

	it('returns the stored vote', async () => {
		assert.deepEqual(await voteQueries.setVote(VOTE), { id: 'vote-1', ...VOTE, tenantId: TENANT });
	});

	it('throws when the conflicting vote belongs to another tenant and nothing was stored', async () => {
		returned = [];
		await assert.rejects(() => voteQueries.setVote(VOTE), /another tenant/);
	});
});
