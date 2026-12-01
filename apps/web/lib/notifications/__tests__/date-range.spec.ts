import assert from 'node:assert/strict';
import Module from 'node:module';
import { beforeEach, describe, it } from 'node:test';

import type { SQL } from 'drizzle-orm';
import { PgDialect } from 'drizzle-orm/pg-core';

/**
 * Run with: `pnpm --filter @ever-works/web test:unit`
 *
 * T-3049: the notification filter sends `dateFrom` / `dateTo` from an `<input type="date">`, a day
 * such as `2026-11-30`. `GET /api/client/notifications` and `GET /api/admin/notifications` filtered
 * with `createdAt <= new Date(dateTo)`, and `new Date('2026-11-30')` is 2026-11-30T00:00:00Z, so
 * To = today, or From = To = one day, hid every notification created that day after 00:00 UTC and
 * the list looked empty. A bad value such as `?dateFrom=abc` became an Invalid Date, the query threw
 * while it was serialised and the user got 500 instead of 400.
 *
 * `parseNotificationDateRange` (`lib/notifications/date-range.ts`) now turns a date-only `dateTo`
 * into an exclusive bound at the start of the next UTC day and refuses anything that is not a date;
 * both routes filter with `createdAt >= from` and `createdAt < toExclusive` and answer 400 on a bad
 * value. The module is loaded per test, so a missing module fails each test on its own.
 *
 * The route cases load the real route modules with `next/server`, the session guards, the tenant
 * lookup and `@/lib/db/drizzle` replaced. The stub database serialises each query's `where` with
 * the real Postgres dialect when the query is awaited, as the driver does, so an Invalid Date throws
 * there just as it does in production, and the test reads the `created_at` bounds that would be
 * sent. The module graph is CommonJS under `tsx --test`, so intercepting `Module._load` is enough.
 */

type DateRangeModule = typeof import('../date-range');
type Handler = (request: Request) => Promise<Response>;

const loadDateRange = async (): Promise<DateRangeModule> => {
	const mod = (await import('../date-range')) as Partial<DateRangeModule>;
	assert.equal(typeof mod.parseNotificationDateRange, 'function', 'parseNotificationDateRange is not exported');
	return mod as DateRangeModule;
};

const USER_ID = 'user-1';
const ADMIN_ID = 'admin-1';
const TENANT_ID = 'tenant-1';

class StubNextResponse extends Response {
	static json(body: unknown, init?: ResponseInit) {
		const headers = new Headers(init?.headers);
		headers.set('content-type', 'application/json');
		return new StubNextResponse(JSON.stringify(body), { ...init, headers });
	}
}

const dialect = new PgDialect();

/** Each query the route sent, as the driver gets it. */
let sent: { sql: string; params: unknown[] }[] = [];

/** A query builder that resolves to `rows` and, when awaited, serialises its `where` as the driver does. */
function query(rows: unknown[]) {
	let condition: SQL | undefined;
	const chain = {
		from: () => chain,
		where: (where: SQL | undefined) => {
			condition = where;
			return chain;
		},
		orderBy: () => chain,
		limit: () => chain,
		offset: () => chain,
		then<T>(resolve: (value: unknown[]) => T, reject: (reason: unknown) => T) {
			return new Promise<unknown[]>((done) => {
				// Binding an Invalid Date to the timestamp column throws here, as in production.
				sent.push(condition ? dialect.sqlToQuery(condition) : { sql: '', params: [] });
				done(rows);
			}).then(resolve, reject);
		}
	};
	return chain;
}

const db = { select: (fields?: unknown) => query(fields ? [{ count: 0 }] : []) };

const stubs: Record<string, unknown> = {
	'server-only': {},
	'next/server': { NextResponse: StubNextResponse, NextRequest: Request },
	'@/lib/auth': { auth: async () => ({ user: { id: USER_ID } }) },
	'@/lib/auth/admin-guard': {
		requireAdminSession: async () => ({ session: { user: { id: ADMIN_ID, isAdmin: true } } })
	},
	'@/lib/auth/tenant': { getTenantId: async () => TENANT_ID },
	'@/lib/db/drizzle': { db },
	'@/lib/services/notification.service': { rowToListItem: (row: unknown) => row }
};

const loader = Module as unknown as { _load: (request: string, ...rest: unknown[]) => unknown };
const originalLoad = loader._load;
loader._load = function (this: unknown, request: string, ...rest: unknown[]) {
	if (Object.prototype.hasOwnProperty.call(stubs, request)) return stubs[request];
	return originalLoad.call(this, request, ...rest);
};
const clientRoute = require('../../../app/api/client/notifications/route') as { GET: Handler };
const adminRoute = require('../../../app/api/admin/notifications/route') as { GET: Handler };
loader._load = originalLoad;

/** The `created_at` comparisons of a sent query, with the value bound to each. */
function createdAtBounds(q: { sql: string; params: unknown[] }) {
	return [...q.sql.matchAll(/"notifications"\."created_at" (<=|<|>=|>) \$(\d+)/g)].map(([, op, n]) => ({
		op,
		value: q.params[Number(n) - 1]
	}));
}

beforeEach(() => {
	sent = [];
});

describe('parseNotificationDateRange (T-3049)', () => {
	it('turns a date-only dateTo into an exclusive bound at the start of the next UTC day', async () => {
		const { parseNotificationDateRange } = await loadDateRange();
		const range = parseNotificationDateRange(null, '2026-11-30');
		assert.ok(range.ok, 'a valid day was refused');
		assert.equal(range.from, null);
		assert.equal(range.toExclusive?.toISOString(), '2026-12-01T00:00:00.000Z');
	});

	it('keeps a notification created at 15:00 UTC inside From = To = 2026-11-30', async () => {
		const { parseNotificationDateRange } = await loadDateRange();
		const range = parseNotificationDateRange('2026-11-30', '2026-11-30');
		assert.ok(range.ok, 'a valid day was refused');
		assert.equal(range.from?.toISOString(), '2026-11-30T00:00:00.000Z');
		const createdAt = new Date('2026-11-30T15:00:00Z');
		assert.ok(range.from && createdAt >= range.from, 'the notification is before From');
		assert.ok(range.toExclusive && createdAt < range.toExclusive, 'the notification is past To');
		const nextDay = new Date('2026-12-01T00:00:00Z');
		assert.ok(nextDay >= range.toExclusive, 'the next day is still inside To');
	});

	it('takes a full ISO date-time as an instant, with dateTo included to the millisecond', async () => {
		const { parseNotificationDateRange } = await loadDateRange();
		const range = parseNotificationDateRange('2026-11-30T08:00:00Z', '2026-11-30T17:30:00.250+02:00');
		assert.ok(range.ok, 'a valid date-time was refused');
		assert.equal(range.from?.toISOString(), '2026-11-30T08:00:00.000Z');
		assert.equal(range.toExclusive?.toISOString(), '2026-11-30T15:30:00.251Z');
	});

	it('sets no bound for an absent or empty value, or for a To day of 9999-12-31', async () => {
		const { parseNotificationDateRange } = await loadDateRange();
		assert.deepEqual(parseNotificationDateRange(null, undefined), { ok: true, from: null, toExclusive: null });
		assert.deepEqual(parseNotificationDateRange('', '  '), { ok: true, from: null, toExclusive: null });
		// The next day would be in year 10000, which the database does not read; nothing is later anyway.
		const lastDay = parseNotificationDateRange(null, '9999-12-31');
		assert.ok(lastDay.ok, 'the last day of 9999 was refused');
		assert.equal(lastDay.toExclusive, null);
	});

	it('returns an error for a value that is not a date', async () => {
		const { parseNotificationDateRange } = await loadDateRange();
		const bad = [
			'abc',
			'2026-02-30',
			'2026-13-01',
			'0000-01-01',
			'30/11/2026',
			'275760-09-13',
			'2026-11-30T25:00:00Z',
			// No time zone: the server's own zone would decide which instant it is.
			'2026-11-30T15:00:00',
			// The offset moves these into year 0 and year 10000 in UTC, which the database refuses.
			'0001-01-01T00:00:00+01:00',
			'9999-12-31T23:00:00-05:00'
		];
		for (const value of bad) {
			const asFrom = parseNotificationDateRange(value, null);
			assert.equal(asFrom.ok, false, `dateFrom ${value} was accepted`);
			assert.match(asFrom.ok ? '' : asFrom.error, /^Invalid dateFrom/, value);
			const asTo = parseNotificationDateRange('2026-11-01', value);
			assert.equal(asTo.ok, false, `dateTo ${value} was accepted`);
			assert.match(asTo.ok ? '' : asTo.error, /^Invalid dateTo/, value);
		}
	});
});

for (const [name, route, path] of [
	['GET /api/client/notifications', clientRoute, '/api/client/notifications'],
	['GET /api/admin/notifications', adminRoute, '/api/admin/notifications']
] as const) {
	describe(`${name} date filter (T-3049)`, () => {
		const get = (search: string) => route.GET(new Request(`http://localhost${path}${search}`));

		it('answers 400, not 500, to ?dateFrom=abc and sends no query', async () => {
			const response = await get('?dateFrom=abc');
			assert.equal(response.status, 400);
			const body = (await response.json()) as { success: boolean; error: string };
			assert.equal(body.success, false);
			assert.match(body.error, /^Invalid dateFrom/);
			assert.equal(sent.length, 0, 'a query was sent with a bad date');
		});

		it('answers 400 to a day that does not exist (?dateTo=2026-02-30)', async () => {
			const response = await get('?dateTo=2026-02-30');
			assert.equal(response.status, 400);
			assert.match(((await response.json()) as { error: string }).error, /^Invalid dateTo/);
		});

		it('answers 400 to a date-time whose offset leaves years 0001-9999 and sends no query', async () => {
			const response = await get('?dateFrom=9999-12-31T23:00:00-05:00');
			assert.equal(response.status, 400);
			assert.match(((await response.json()) as { error: string }).error, /^Invalid dateFrom/);
			assert.equal(sent.length, 0, 'a year-10000 bound was sent to the database');
		});

		it('keeps the whole To day: From = To = 2026-11-30 filters >= 2026-11-30 and < 2026-12-01', async () => {
			const response = await get('?dateFrom=2026-11-30&dateTo=2026-11-30');
			assert.equal(response.status, 200);
			const filtered = sent.filter((q) => createdAtBounds(q).length > 0);
			assert.ok(filtered.length > 0, 'no query filtered on created_at');
			for (const q of filtered) {
				assert.deepEqual(createdAtBounds(q), [
					{ op: '>=', value: '2026-11-30T00:00:00.000Z' },
					{ op: '<', value: '2026-12-01T00:00:00.000Z' }
				]);
			}
		});
	});
}
