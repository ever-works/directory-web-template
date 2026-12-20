import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import Module from 'node:module';
import { join } from 'node:path';
import { beforeEach, describe, it, mock } from 'node:test';

/**
 * Run with: `pnpm --filter @ever-works/web test:unit`
 *
 * Where the listings get what the "Popularity" order follows (Spec 020), the activity and the items
 * an admin features: the listing API behind infinite scroll, with the content layer and the database
 * queries replaced, then the guards around the database, then that every page loads it.
 */
type Listing = { items: { slug: string; featured: boolean }[]; total: number };
type Signals = { views: number; votes: number; favorites: number; comments: number };
type Featured = { itemSlug: string; isActive: boolean; featuredOrder: number; featuredUntil?: string };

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
let featured: () => Promise<Featured[]>;
/** What the cache answers for the last change by an admin. */
let changedAt: number;
/** The cache's entries by key, as Next.js makes it. Without it every read goes to the database. */
let entries: Map<string, unknown> | undefined;
let tenant: string | null;
let tenantLookups: number;
const asked: string[] = [];
const askedFeatured: string[] = [];
const cacheOptions = new Map<string, object>();

class StubNextResponse extends Response {
	static json(body: unknown, init?: ResponseInit) {
		return new StubNextResponse(JSON.stringify(body), init);
	}
}

const stubs: Record<string, unknown> = {
	'server-only': {},
	'next/server': { NextResponse: StubNextResponse, NextRequest: Request },
	'next/cache': {
		unstable_cache: (read: () => unknown, key: string[], options: object) => {
			cacheOptions.set(key.join(), options);
			if (key[0] === 'featured-items-changed') return async () => changedAt;
			if (!entries) return read;
			const entry = `${read.toString()}-${key.join()}`;
			if (!entries.has(entry)) entries.set(entry, read());
			return async () => entries?.get(entry);
		}
	},
	'@/lib/content': { getCachedItems: async () => ({ items: CATALOGUE }) },
	'@/lib/utils/settings': { getListingDefaultSort: () => 'popularity', getLocationEnabled: () => false },
	'@/lib/auth/tenant': { getTenantIdForRanking: async () => (tenantLookups++, tenant) },
	'@/lib/db/queries/engagement.queries': {
		getItemSignals: (tenantId: string) => {
			asked.push(tenantId);
			return signals();
		}
	},
	'@/lib/db/queries/featured-item.queries': {
		getFeaturedItemSlugs: (tenantId: string) => {
			askedFeatured.push(tenantId);
			return featured();
		}
	}
};

const loader = Module as unknown as {
	_load: (request: string, ...rest: unknown[]) => unknown;
	prototype: { _compile: (code: string, file: string, ...rest: unknown[]) => unknown };
};
const originalLoad = loader._load;
const originalCompile = loader.prototype._compile;

type Route = { GET: (request: unknown) => Promise<Response> };
const STATE = Symbol.for('ever-works.popularity-state.v1');

/** The listing route in a process that has not answered yet. */
function loadRoute(): Route {
	delete (globalThis as Record<symbol, unknown>)[STATE];
	return loadCopy();
}

/** One more copy of the route and its modules, as the build makes them; `rename` is its minifier. */
function loadCopy(rename: (code: string) => string = (code) => code): Route {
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
	loader.prototype._compile = function (code: string, file: string, ...rest: unknown[]) {
		return originalCompile.call(this, file.includes('popularity.server') ? rename(code) : code, file, ...rest);
	};
	try {
		return require('../../app/api/items/listing/route');
	} finally {
		loader._load = originalLoad;
		loader.prototype._compile = originalCompile;
	}
}

async function itemsOf(route: ReturnType<typeof loadRoute>, query: string): Promise<Listing['items']> {
	const nextUrl = new URL(`http://localhost/api/items/listing?${query}`);
	const response = await route.GET({ url: nextUrl.toString(), nextUrl });
	assert.equal(response.status, 200, query);
	return ((await response.json()) as Listing).items;
}

async function slugsOf(route: ReturnType<typeof loadRoute>, query: string): Promise<string[]> {
	return (await itemsOf(route, query)).map((item) => item.slug);
}

const byDate = (from: number, to: number) => CATALOGUE.slice(from, to).map((item) => item.slug);
const until = (days: number) => new Date(Date.now() + days * DAY).toISOString();
const liked = async () => new Map([['item-39', { views: 300, votes: 25, favorites: 10, comments: 4 }]]);

beforeEach(() => {
	process.env.DATABASE_URL = 'postgres://unused';
	signals = liked;
	featured = async () => [];
	changedAt = 1;
	entries = undefined;
	tenant = 'site';
	tenantLookups = 0;
	asked.length = 0;
	askedFeatured.length = 0;
	cacheOptions.clear();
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
		assert.equal(tenantLookups, 1);
		assert.deepEqual(cacheOptions.get('item-activity,site'), { revalidate: 3600 });
	});

	it('pages and the API follow one answer, though the build names things differently in their code', async (t) => {
		t.mock.timers.enable({ apis: ['Date'], now: Date.UTC(2026, 11, 20, 12) });
		entries = new Map();
		signals = async () => new Map();
		const page = loadRoute();
		let renamed = 0;
		const api = loadCopy((code) => code.replace(/\breadActivity\b/g, () => (renamed++, 'r')));
		assert.ok(renamed > 1, 'the copies have the same code');
		assert.deepEqual(await slugsOf(page, 'page=1'), byDate(0, 12));

		// People like an old item now. The API is asked for the first time.
		signals = liked;
		for (const minutes of [0, 2, 50]) {
			t.mock.timers.tick(minutes * 60_000);
			assert.deepEqual(await slugsOf(api, 'page=1'), byDate(0, 12), `after ${minutes} minutes`);
			assert.deepEqual(await slugsOf(page, 'page=1'), byDate(0, 12), `after ${minutes} minutes`);
		}
		assert.deepEqual(asked, ['site']);

		// The hour is over. Whoever asks first reads for both.
		entries.clear();
		t.mock.timers.tick(10 * 60_000);
		const next = await slugsOf(api, 'page=1');
		assert.ok(next.slice(0, 2).includes('item-39'), next.join());
		assert.deepEqual(await slugsOf(page, 'page=1'), next);
		assert.deepEqual(asked, ['site', 'site']);
	});
});

describe('the items an admin features', () => {
	const feature = (...slugs: string[]) => {
		featured = async () => slugs.map((itemSlug) => ({ itemSlug, isActive: true, featuredOrder: 0 }));
	};

	it('come first, marked as featured, then the rest in its own order', async () => {
		const route = loadRoute();
		const before = (await Promise.all([1, 2, 3, 4].map((page) => slugsOf(route, `page=${page}`)))).flat();
		feature('item-30', 'item-35');
		const items = (await Promise.all([1, 2, 3, 4].map((page) => itemsOf(route, `page=${page}`)))).flat();
		assert.deepEqual(
			items.map((item) => item.slug),
			['item-30', 'item-35', ...before.filter((slug) => slug !== 'item-30' && slug !== 'item-35')]
		);
		assert.deepEqual(
			items.filter((item) => item.featured).map((item) => item.slug),
			['item-30', 'item-35']
		);
		assert.deepEqual(askedFeatured.slice(0, 1), ['site']);
	});

	it('follow the Display Order the admin gave them, the lowest number first', async () => {
		featured = async () => [
			{ itemSlug: 'item-39', isActive: true, featuredOrder: 3 },
			{ itemSlug: 'item-35', isActive: true, featuredOrder: 1 },
			{ itemSlug: 'item-30', isActive: true, featuredOrder: 2 }
		];
		assert.deepEqual((await slugsOf(loadRoute(), 'page=1')).slice(0, 3), ['item-35', 'item-30', 'item-39']);
	});

	it('with one number are ranked by date and activity, before those only the catalogue features', async () => {
		CATALOGUE[33].featured = true;
		try {
			feature('item-39', 'item-36', 'item-30');
			const first = await slugsOf(loadRoute(), 'page=1');
			assert.deepEqual(first.slice(0, 4), ['item-39', 'item-30', 'item-36', 'item-33']);
		} finally {
			CATALOGUE[33].featured = false;
		}
	});

	it('stay there until their end date', async (t) => {
		t.mock.timers.enable({ apis: ['Date'], now: Date.UTC(2026, 11, 20) });
		const ends = until(1);
		featured = async () => [
			{ itemSlug: 'item-30', isActive: true, featuredOrder: 0, featuredUntil: ends },
			{ itemSlug: 'item-31', isActive: true, featuredOrder: 0, featuredUntil: until(-1) }
		];
		const route = loadRoute();
		const first = await itemsOf(route, 'page=1');
		assert.equal(first[0].slug, 'item-30');
		assert.ok(!first.some((item) => item.slug === 'item-31' || (item.featured && item.slug !== 'item-30')));
		t.mock.timers.tick(DAY + 1);
		assert.ok(!(await slugsOf(route, 'page=1')).includes('item-30'));
	});

	it('a change by the admin is not held back by the process: only the cache keeps the list', async () => {
		const route = loadRoute();
		assert.notEqual((await slugsOf(route, 'page=1'))[0], 'item-30');
		feature('item-30');
		assert.equal((await slugsOf(route, 'page=1'))[0], 'item-30');
		assert.deepEqual(cacheOptions.get('featured-items,site'), { revalidate: 600, tags: ['featured-items'] });
	});

	it('a page made without them refreshes as well when an admin features something', async () => {
		const tagged = { tags: ['featured-items'] };
		tenant = null;
		await slugsOf(loadRoute(), 'page=1');
		assert.deepEqual([...cacheOptions], [['featured-items-changed', tagged]]);

		cacheOptions.clear();
		delete process.env.DATABASE_URL;
		await slugsOf(loadRoute(), 'page=1');
		assert.deepEqual([...cacheOptions], [['featured-items-changed', tagged]]);
	});

	it('the other orders neither move nor ask for them', async () => {
		feature('item-30');
		assert.deepEqual(await slugsOf(loadRoute(), 'sort=date-desc&page=1'), byDate(0, 12));
		assert.deepEqual(askedFeatured, []);
		assert.equal(cacheOptions.size, 0);
	});

	it('when they cannot be read the order goes by date and activity, and they are left alone for a minute', async (t) => {
		t.mock.timers.enable({ apis: ['Date'], now: Date.UTC(2026, 11, 20) });
		const route = loadRoute();
		featured = async () => {
			throw new Error('connection refused');
		};
		assert.deepEqual((await slugsOf(route, 'page=1')).slice(0, 2).sort(), ['item-0', 'item-39']);
		feature('item-30');
		assert.notEqual((await slugsOf(route, 'page=1'))[0], 'item-30');
		assert.equal(askedFeatured.length, 1);
		t.mock.timers.tick(60_001);
		assert.equal((await slugsOf(route, 'page=1'))[0], 'item-30');
	});

	it('a change by the admin ends that minute', async () => {
		const route = loadRoute();
		featured = async () => {
			throw new Error('connection refused');
		};
		await slugsOf(route, 'page=1');
		feature('item-30');
		changedAt = 2;
		assert.equal((await slugsOf(route, 'page=1'))[0], 'item-30');
	});

	it('still come first when the activity cannot be read', async () => {
		signals = async () => {
			throw new Error('connection refused');
		};
		feature('item-30');
		assert.deepEqual(await slugsOf(loadRoute(), 'page=1'), ['item-30', ...byDate(0, 11)]);
	});
});

describe('without usable counts the listing is in date order', () => {
	it('no database', async () => {
		delete process.env.DATABASE_URL;
		assert.deepEqual(await slugsOf(loadRoute(), 'page=1'), byDate(0, 12));
		assert.deepEqual([...asked, ...askedFeatured], []);
	});

	it('several tenants, none of them the site', async () => {
		tenant = null;
		assert.deepEqual(await slugsOf(loadRoute(), 'page=1'), byDate(0, 12));
		assert.deepEqual([...asked, ...askedFeatured], []);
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
		featured = () => new Promise(() => undefined);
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

	it('the pages that sort in the browser get the featured items marked', () => {
		const favorites = web('app/[locale]/favorites/page.tsx');
		assert.ok(favorites.includes('await Promise.all([withFeatured(items), getItemActivity()])'));
		assert.ok(favorites.includes('items={markedItems}'));
		const collection = web('app/[locale]/collections/[slug]/page.tsx');
		assert.ok(collection.includes('items={await withFeatured(collectionItems)}'));
	});
});
