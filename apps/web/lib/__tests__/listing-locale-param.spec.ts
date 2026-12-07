import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import Module from 'node:module';
import * as os from 'node:os';
import * as path from 'node:path';
import { after, before, beforeEach, describe, it } from 'node:test';

import type * as ContentModule from '../content';

/**
 * Run with: `pnpm --filter @ever-works/web test:unit`
 *
 * `GET /api/items/listing?lang=` and `GET /api/items/popularity-scores?locale=` need no session and
 * passed any value to `getCachedItems`, and `lib/content.ts` only checks that a language code is
 * 10 characters of `[a-zA-Z0-9_-]`. So `?lang=a1`, `?lang=a2`, ... each missed every cache: a full
 * item walk, a `directoryCache` entry that stays until the next content sync, an entry in the
 * 16-entry listing LRU that pushed a real locale out, and a Data Cache entry. Pages under
 * `[locale]` are safe (next-intl routes only supported locales); these two routes were not. Both
 * routes now pass a locale only when it is in `LOCALES`, and read `DEFAULT_LOCALE` otherwise;
 * `getCachedItems` maps an unknown `lang` the same way, for every other caller (T-3050).
 *
 * The real route modules are loaded with `next/server`, `@/lib/content` and the engagement query
 * replaced; the `getCachedItems` stub records the options it was called with. The last tests load
 * the real `lib/content.ts` with `next/cache`'s `unstable_cache` replaced by a recorder, over a
 * temporary content folder (process.cwd()/.content), as in public-item-visibility.spec.ts.
 * `server-only` is stubbed. The module graph is CommonJS under `tsx --test`, so intercepting
 * `Module._load` is enough.
 */
type Handler = (request: unknown) => Promise<Response>;
type FetchOptions = { lang?: string; sortTags?: boolean };

const ITEM = {
	slug: 'sample-item',
	name: 'Sample item',
	featured: false,
	tags: [],
	category: [],
	updatedAt: '2026-11-01T10:00:00.000Z'
};

/** The options each `getCachedItems` call received. */
const getCachedItemsCalls: FetchOptions[] = [];

class StubNextResponse extends Response {
	static json(body: unknown, init?: ResponseInit) {
		const headers = new Headers(init?.headers);
		headers.set('content-type', 'application/json');
		return new StubNextResponse(JSON.stringify(body), { ...init, headers });
	}
}

const routeStubs: Record<string, unknown> = {
	'server-only': {},
	'next/server': { NextResponse: StubNextResponse, NextRequest: Request },
	'@/lib/content': {
		getCachedItems: async (options: FetchOptions = {}) => {
			getCachedItemsCalls.push({ ...options });
			return { items: [{ ...ITEM }], categories: [], tags: [], collections: [], total: 1 };
		}
	},
	'@/lib/db/queries/engagement.queries': { getEngagementMetricsPerItem: async () => new Map() }
};

const loader = Module as unknown as { _load: (request: string, ...rest: unknown[]) => unknown };
const originalLoad = loader._load;
loader._load = function (this: unknown, request: string, ...rest: unknown[]) {
	if (Object.prototype.hasOwnProperty.call(routeStubs, request)) return routeStubs[request];
	return originalLoad.call(this, request, ...rest);
};
const listingRoute = require('../../app/api/items/listing/route') as { GET: Handler };
const popularityRoute = require('../../app/api/items/popularity-scores/route') as { GET: Handler };
loader._load = originalLoad;

/** Each `unstable_cache` entry the real `getCachedItems` used: its key parts, tags and call arguments. */
const dataCacheCalls: { keyParts: string[]; tags: string[]; args: unknown[] }[] = [];

const realNextCache = require('next/cache') as Record<string, unknown>;
const contentStubs: Record<string, unknown> = {
	'server-only': {},
	'next/cache': {
		...realNextCache,
		unstable_cache:
			<A extends unknown[], R>(
				fn: (...args: A) => Promise<R>,
				keyParts: string[],
				options?: { tags?: string[] }
			) =>
			(...args: A) => {
				dataCacheCalls.push({ keyParts: [...keyParts], tags: [...(options?.tags ?? [])], args });
				return fn(...args);
			}
	}
};
loader._load = function (this: unknown, request: string, ...rest: unknown[]) {
	if (Object.prototype.hasOwnProperty.call(contentStubs, request)) return contentStubs[request];
	return originalLoad.call(this, request, ...rest);
};
const content = require('../content') as typeof ContentModule;
loader._load = originalLoad;

const request = (url: string) => {
	const nextUrl = new URL(url, 'http://localhost');
	return { url: nextUrl.toString(), nextUrl };
};

/** Unknown or malformed values a caller can put in the query string; none is in `LOCALES`. */
const UNKNOWN = ['zz123', 'a1', 'a2', 'FR', 'en-US', 'fr_FR', 'x', ''];

beforeEach(() => {
	getCachedItemsCalls.length = 0;
	dataCacheCalls.length = 0;
});

describe('GET /api/items/listing ?lang=', () => {
	it('reads the default locale for an unknown lang', async () => {
		const response = await listingRoute.GET(request('/api/items/listing?lang=zz123'));
		assert.equal(response.status, 200);
		assert.deepEqual(getCachedItemsCalls, [{ lang: 'en' }]);
	});

	it('reads the default locale for every unknown or malformed lang, so they share one cache entry', async () => {
		for (const lang of UNKNOWN) {
			const response = await listingRoute.GET(request(`/api/items/listing?lang=${encodeURIComponent(lang)}`));
			assert.equal(response.status, 200, lang);
		}
		assert.deepEqual(
			getCachedItemsCalls.map((options) => options.lang),
			UNKNOWN.map(() => 'en')
		);
	});

	it('passes a supported locale through unchanged', async () => {
		const response = await listingRoute.GET(request('/api/items/listing?lang=fr'));
		assert.equal(response.status, 200);
		assert.deepEqual(getCachedItemsCalls, [{ lang: 'fr' }]);
	});

	it('reads the default locale when lang is missing', async () => {
		const response = await listingRoute.GET(request('/api/items/listing'));
		assert.equal(response.status, 200);
		assert.deepEqual(getCachedItemsCalls, [{ lang: 'en' }]);
		const body = (await response.json()) as { items: { slug: string }[]; total: number };
		assert.equal(body.total, 1);
		assert.equal(body.items[0]?.slug, ITEM.slug);
	});
});

describe('GET /api/items/popularity-scores ?locale=', () => {
	it('reads the default locale for an unknown locale', async () => {
		const response = await popularityRoute.GET(request('/api/items/popularity-scores?locale=zz123'));
		assert.equal(response.status, 200);
		assert.deepEqual(getCachedItemsCalls, [{ lang: 'en' }]);
	});

	it('reads the default locale for every unknown or malformed locale', async () => {
		for (const locale of UNKNOWN) {
			const url = `/api/items/popularity-scores?locale=${encodeURIComponent(locale)}`;
			const response = await popularityRoute.GET(request(url));
			assert.equal(response.status, 200, locale);
		}
		assert.deepEqual(
			getCachedItemsCalls.map((options) => options.lang),
			UNKNOWN.map(() => 'en')
		);
	});

	it('passes a supported locale through unchanged', async () => {
		const response = await popularityRoute.GET(request('/api/items/popularity-scores?locale=fr'));
		assert.equal(response.status, 200);
		assert.deepEqual(getCachedItemsCalls, [{ lang: 'fr' }]);
		const body = (await response.json()) as { totalItems: number; items: { slug: string }[] };
		assert.equal(body.totalItems, 1);
		assert.equal(body.items[0]?.slug, ITEM.slug);
	});
});

describe('getCachedItems (lib/content.ts) lang', () => {
	let root: string;
	let previousCwd: string;
	let previousDataRepository: string | undefined;

	function write(file: string, lines: string[]) {
		const target = path.join(root, '.content', file);
		fs.mkdirSync(path.dirname(target), { recursive: true });
		fs.writeFileSync(target, `${lines.join('\n')}\n`);
	}

	before(() => {
		root = fs.mkdtempSync(path.join(os.tmpdir(), 'listing-locale-param-'));
		write('.works/works.yml', ['company_name: Test', 'item_name: Item', 'items_name: Items']);
		write('categories.yml', ['- id: tools', '  name: Tools']);
		write('tags.yml', ['- id: shared', '  name: Shared']);
		write(`data/${ITEM.slug}/${ITEM.slug}.yml`, [
			`name: ${ITEM.name}`,
			'description: The fixture item',
			`source_url: https://example.com/${ITEM.slug}`,
			'category:',
			'  - tools',
			'tags:',
			'  - shared',
			"updated_at: '2026-11-01 10:00'"
		]);
		write(`data/${ITEM.slug}/${ITEM.slug}.fr.yml`, ['name: Élément exemple']);

		previousCwd = process.cwd();
		previousDataRepository = process.env.DATA_REPOSITORY;
		// No repository to sync: the temporary folder is the whole content
		delete process.env.DATA_REPOSITORY;
		process.chdir(root);
	});

	after(() => {
		process.chdir(previousCwd);
		if (previousDataRepository !== undefined) process.env.DATA_REPOSITORY = previousDataRepository;
		fs.rmSync(root, { recursive: true, force: true });
	});

	it('keys an unknown lang under the default locale, so it adds no cache entry of its own', async () => {
		const { items } = await content.getCachedItems({ lang: 'zz123' });
		assert.deepEqual(
			items.map((item) => item.name),
			[ITEM.name]
		);
		assert.equal(dataCacheCalls.length, 1);
		assert.deepEqual(dataCacheCalls[0]?.keyParts, ['items', 'en']);
		assert.ok(dataCacheCalls[0]?.tags.includes('items:en'), String(dataCacheCalls[0]?.tags));
		assert.ok(!dataCacheCalls[0]?.tags.includes('items:zz123'), String(dataCacheCalls[0]?.tags));
		// The options key `fetchItems` caches under (and the Data Cache argument) is the English one
		assert.equal(dataCacheCalls[0]?.args[1], JSON.stringify({ lang: 'en' }));
	});

	it('keeps the other options when it maps an unknown lang', async () => {
		await content.getCachedItems({ lang: 'a1', sortTags: true });
		assert.deepEqual(dataCacheCalls[0]?.keyParts, ['items', 'en']);
		assert.equal(dataCacheCalls[0]?.args[1], JSON.stringify({ lang: 'en', sortTags: true }));
	});

	it('passes a supported locale through unchanged', async () => {
		const { items } = await content.getCachedItems({ lang: 'fr' });
		assert.deepEqual(
			items.map((item) => item.name),
			['Élément exemple']
		);
		assert.deepEqual(dataCacheCalls[0]?.keyParts, ['items', 'fr']);
		assert.equal(dataCacheCalls[0]?.args[1], JSON.stringify({ lang: 'fr' }));
	});

	it('leaves a call without lang as it was', async () => {
		await content.getCachedItems();
		assert.deepEqual(dataCacheCalls[0]?.keyParts, ['items', 'en']);
		assert.equal(dataCacheCalls[0]?.args[1], JSON.stringify({}));
	});
});
