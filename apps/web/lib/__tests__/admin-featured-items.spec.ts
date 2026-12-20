import assert from 'node:assert/strict';
import Module from 'node:module';
import { beforeEach, describe, it } from 'node:test';

import { type SQL, sql } from 'drizzle-orm';
import { PgDialect } from 'drizzle-orm/pg-core';

/**
 * Run with: `pnpm --filter @ever-works/web test:unit`
 *
 * What the admin's featured items routes do besides writing the row (Spec 020): the "Popularity"
 * order lists these items first, so a change drops the cached listings, and moving an item up or down
 * keeps the date until which it is featured.
 */
type Handler = (request: Request, context: { params: Promise<{ id: string }> }) => Promise<Response>;

const revalidated: unknown[][] = [];
let written: Record<string, unknown>[] = [];
/** The rows the next write answers with: none for an item that is not there. */
let rows: object[] = [{ id: 'f1' }];

const write = () => {
	const query = {
		set: (values: Record<string, unknown>) => (written.push(values), query),
		values: (values: Record<string, unknown>) => (written.push(values), query),
		where: () => query,
		returning: async () => rows
	};
	return query;
};
/** What the lists are ordered by. */
const orderings: string[] = [];
const none = {
	from: () => none,
	where: () => none,
	orderBy: (...by: SQL[]) => {
		orderings.push(new PgDialect().sqlToQuery(sql.join(by, sql`, `)).sql);
		return none;
	},
	limit: () => Object.assign(Promise.resolve([]), { offset: async () => [] })
};

const stubs: Record<string, unknown> = {
	'server-only': {},
	'next/server': {
		NextRequest: Request,
		NextResponse: class extends Response {
			static json(body: unknown, init?: ResponseInit) {
				return new this(JSON.stringify(body), init);
			}
		}
	},
	'next/cache': {
		revalidateTag: (...args: unknown[]) => revalidated.push(args),
		unstable_cache: (read: () => unknown) => read
	},
	'@/lib/db/drizzle': { db: { select: () => none, insert: write, update: write } },
	'@/lib/auth/tenant': { getTenantId: async () => 'site' },
	'@/lib/auth/admin-guard': {
		checkAdminAuth: async () => null,
		requireAdminSession: async () => ({ session: { user: { id: 'admin' } } })
	}
};

function load(file: string): Record<'GET' | 'POST' | 'PUT' | 'DELETE', Handler> {
	const loader = Module as unknown as { _load: (request: string, ...rest: unknown[]) => unknown };
	const originalLoad = loader._load;
	loader._load = function (this: unknown, request: string, ...rest: unknown[]) {
		if (Object.prototype.hasOwnProperty.call(stubs, request)) return stubs[request];
		return originalLoad.call(this, request, ...rest);
	};
	try {
		return require(file);
	} finally {
		loader._load = originalLoad;
	}
}

const list = load('../../app/api/admin/featured-items/route');
const one = load('../../app/api/admin/featured-items/[id]/route');
const shown = load('../../app/api/featured-items/route');

async function call(handler: Handler, method: string, body?: object): Promise<number> {
	const request = new Request('http://localhost/api/admin/featured-items', {
		method,
		body: body && JSON.stringify(body)
	});
	return (await handler(request, { params: Promise.resolve({ id: 'f1' }) })).status;
}

beforeEach(() => {
	revalidated.length = 0;
	written = [];
	rows = [{ id: 'f1' }];
});

describe("the admin's featured items", () => {
	it('every change drops the cached listings, at once', async () => {
		for (const [handler, method, body] of [
			[list.POST, 'POST', { itemSlug: 'a', itemName: 'A' }],
			[one.PUT, 'PUT', { isActive: false }],
			[one.DELETE, 'DELETE', undefined]
		] as const) {
			revalidated.length = 0;
			assert.equal(await call(handler, method, body), 200, method);
			assert.deepEqual(revalidated, [['featured-items', { expire: 0 }]], method);
		}
	});

	it('the panel and the site list them by Display Order, the lowest number first', async (t) => {
		const url = process.env.DATABASE_URL;
		process.env.DATABASE_URL = 'postgres://unused';
		t.after(() => {
			if (url === undefined) delete process.env.DATABASE_URL;
			else process.env.DATABASE_URL = url;
		});
		assert.equal(await call(list.GET, 'GET'), 200);
		assert.equal(await call(shown.GET, 'GET'), 200);
		const ordering = '"featured_items"."featured_order" asc, "featured_items"."featured_at" desc';
		assert.deepEqual(orderings, [ordering, ordering]);
	});

	it('nothing is dropped when nothing changed', async () => {
		rows = [];
		assert.equal(await call(one.PUT, 'PUT', { isActive: false }), 404);
		assert.equal(await call(one.DELETE, 'DELETE'), 404);
		assert.equal(await call(list.POST, 'POST', { itemSlug: 'a' }), 400);
		assert.deepEqual(revalidated, []);
	});

	it('moving an item up or down keeps its end date, an emptied one removes it', async () => {
		await call(one.PUT, 'PUT', { featuredOrder: 2 });
		assert.equal(written[0].featuredUntil, undefined);
		await call(one.PUT, 'PUT', { featuredUntil: '' });
		assert.equal(written[1].featuredUntil, null);
		await call(one.PUT, 'PUT', { featuredUntil: '2027-01-02T03:04:00.000Z' });
		assert.deepEqual(written[2].featuredUntil, new Date('2027-01-02T03:04:00.000Z'));
	});
});
