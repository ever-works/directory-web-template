import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import Module from 'node:module';
import { join } from 'node:path';
import { beforeEach, describe, it, mock } from 'node:test';

/**
 * Run with: `pnpm --filter @ever-works/web test:unit`
 *
 * Where the listings get the activity the "Popularity" order follows (Spec 020): the listing API
 * behind infinite scroll, with the content layer and the database query replaced, then the guards
 * around the database, then that every page loads it.
 */
type Listing = { items: { slug: string }[]; total: number };
type Signals = { views: number; votes: number; favorites: number; comments: number };

const DAY = 24 * 60 * 60 * 1000;
const CATALOGUE = Array.from({ length: 40 }, (_, i) => ({
	slug: `item-${i}`,
	name: `Item ${i}`,
	description: '',
	featured: false,
	category: [],
	tags: [],
	updatedAt: new Date(Date.UTC(2026, 11, 20) - i * DAY).toISOString()
}));

let signals: () => Promise<Map<string, Signals>>;
let tenant: string | null;
const asked: string[] = [];
const cacheOptions: { revalidate?: number }[] = [];

class StubNextResponse extends Response {
	static json(body: unknown, init?: ResponseInit) {
		return new StubNextResponse(JSON.stringify(body), init);
	}
}

const stubs: Record<string, unknown> = {
	'server-only': {},
	'next/server': { NextResponse: StubNextResponse, NextRequest: Request },
	'next/cache': {
		unstable_cache: (read: () => unknown, _key: string[], options: object) => {
			cacheOptions.push(options);
			return read;
		}
	},
	'@/lib/content': { getCachedItems: async () => ({ items: CATALOGUE }) },
	'@/lib/utils/settings': { getListingDefaultSort: () => 'popularity', getLocationEnabled: () => false },
	'@/lib/auth/tenant': { getTenantIdForRanking: async () => tenant },
	'@/lib/db/queries/engagement.queries': {
		getItemSignals: (tenantId: string) => {
			asked.push(tenantId);
			return signals();
		}
	}
};

const loader = Module as unknown as { _load: (request: string, ...rest: unknown[]) => unknown };
const originalLoad = loader._load;

/** The listing route with its modules loaded afresh: the last answer is module state. */
function loadRoute(): { GET: (request: unknown) => Promise<Response> } {
	for (const file of ['../popularity.server', '../../app/api/items/listing/route']) {
		try {
			delete require.cache[require.resolve(file)];
		} catch {
			// Not there: the route below then fails on its own.
		}
	}
	loader._load = function (this: unknown, request: string, ...rest: unknown[]) {
		if (Object.prototype.hasOwnProperty.call(stubs, request)) return stubs[request];
		return originalLoad.call(this, request, ...rest);
	};
	try {
		return require('../../app/api/items/listing/route');
	} finally {
		loader._load = originalLoad;
	}
}

async function slugsOf(route: ReturnType<typeof loadRoute>, query: string): Promise<string[]> {
	const nextUrl = new URL(`http://localhost/api/items/listing?${query}`);
	const response = await route.GET({ url: nextUrl.toString(), nextUrl });
	assert.equal(response.status, 200, query);
	return ((await response.json()) as Listing).items.map((item) => item.slug);
}

const byDate = (from: number, to: number) => CATALOGUE.slice(from, to).map((item) => item.slug);
const liked = async () => new Map([['item-39', { views: 300, votes: 25, favorites: 10, comments: 4 }]]);

beforeEach(() => {
	process.env.DATABASE_URL = 'postgres://unused';
	signals = liked;
	tenant = 'site';
	asked.length = 0;
	cacheOptions.length = 0;
	mock.method(console, 'warn', () => undefined);
});

describe('GET /api/items/listing sorted by popularity', () => {
	it('lists the oldest item on page 1 when people like it, and each item once over the pages', async () => {
		const route = loadRoute();
		for (const query of ['', 'sort=popularity&']) {
			const pages = await Promise.all([1, 2, 3, 4].map((page) => slugsOf(route, `${query}page=${page}`)));
			assert.deepEqual(pages[0].slice(0, 2).sort(), ['item-0', 'item-39'], query);
			assert.equal(new Set(pages.flat()).size, CATALOGUE.length, query);
		}
	});

	it('the other orders do not follow it, nor wait for it', async () => {
		assert.deepEqual(await slugsOf(loadRoute(), 'sort=date-desc&page=1'), byDate(0, 12));
		assert.deepEqual(asked, []);
	});

	it("reads the deployment's tenant once for the requests of a minute, through a cache of one hour", async () => {
		const route = loadRoute();
		await Promise.all([1, 2, 3].map((page) => slugsOf(route, `page=${page}`)));
		await slugsOf(route, 'page=1');
		assert.deepEqual(asked, ['site']);
		assert.deepEqual(cacheOptions, [{ revalidate: 3600 }]);
	});
});

describe('without usable counts the listing is in date order', () => {
	it('no database', async () => {
		delete process.env.DATABASE_URL;
		assert.deepEqual(await slugsOf(loadRoute(), 'page=1'), byDate(0, 12));
		assert.deepEqual(asked, []);
	});

	it('several tenants, none of them the site', async () => {
		tenant = null;
		assert.deepEqual(await slugsOf(loadRoute(), 'page=1'), byDate(0, 12));
		assert.deepEqual(asked, []);
	});

	it('a failing database is left alone for a minute, then asked again', async (t) => {
		t.mock.timers.enable({ apis: ['Date'], now: Date.UTC(2026, 11, 20) });
		const route = loadRoute();
		signals = async () => {
			throw new Error('connection refused');
		};
		assert.deepEqual(await slugsOf(route, 'page=1'), byDate(0, 12));
		signals = liked;
		assert.deepEqual(await slugsOf(route, 'page=1'), byDate(0, 12));
		assert.equal(asked.length, 1);
		t.mock.timers.tick(60_001);
		assert.ok((await slugsOf(route, 'page=1')).includes('item-39'));
		assert.equal(asked.length, 2);
	});

	it('a database that does not answer holds a listing up for two seconds at most', async () => {
		signals = () => new Promise(() => undefined);
		const start = performance.now();
		assert.deepEqual(await slugsOf(loadRoute(), 'page=1'), byDate(0, 12));
		const waited = performance.now() - start;
		assert.ok(waited > 1500 && waited < 5000, `${Math.round(waited)} ms`);
	});
});

describe('wiring', () => {
	const web = (file: string) => readFileSync(join(__dirname, '..', '..', file), 'utf8').replace(/\s+/g, ' ');

	it('every page that sorts on the server loads the activity before it sorts', () => {
		for (const [file, call] of [
			['app/api/items/listing/route.ts', "sortItems(await withActivity(filtered, sp.get('sort'))"],
			['app/[locale]/(listing)/discover/[page]/page.tsx', 'sortItems(await withActivity(filtered, sp.sort)'],
			[
				'app/[locale]/categories/[category]/page.tsx',
				'categoryListingPage( await withActivity(allItems, sp.sort)'
			],
			['app/[locale]/(listing)/tags/[...tag]/page.tsx', 'tagListingPage( await withActivity(allItems, sp.sort)'],
			['app/[locale]/tags/[tag]/page.tsx', 'tagListingPage( await withActivity(tagItems, sp.sort)']
		]) {
			assert.ok(web(file).includes(call), file);
		}
	});
});
