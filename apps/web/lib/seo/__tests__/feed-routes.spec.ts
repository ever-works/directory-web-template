import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import { buildFeedEntries, generateRss, resolveFeedConfig } from '../feeds';
import type { ItemData } from '../../content';

/**
 * The item feeds and llms-full.txt are built from the data repository, which a deployed site clones
 * at runtime: the image `next build` makes has no content. A route that `next build` prerenders
 * (`revalidate`) is therefore stored with no items and the template's default name, and that copy
 * was served (x-nextjs-cache: STALE) on the live sites. These routes must render per request, like
 * /llms.txt and the sitemap, and leave the caching to the CDN (`s-maxage`).
 *
 * The routes import Next.js and the content layer, so this reads their source.
 *
 * Run with: `npx tsx --test apps/web/lib/seo/__tests__/feed-routes.spec.ts`
 */
const read = (relative: string) => readFileSync(join(__dirname, '../../..', relative), 'utf8');
/** Source without comments, whitespace collapsed. */
const code = (relative: string) =>
	read(relative)
		.replace(/\/\*[\s\S]*?\*\//g, '')
		.replace(/(^|[^:])\/\/[^\n]*/g, '$1')
		.replace(/\s+/g, ' ');

const CONTENT_FEED_ROUTES = [
	'app/rss.xml/route.ts',
	'app/feed.xml/route.ts',
	'app/atom.xml/route.ts',
	'app/feed.json/route.ts',
	'app/blog/rss.xml/route.ts',
	'app/llms-full.txt/route.ts'
];

describe('content feed routes', () => {
	for (const route of CONTENT_FEED_ROUTES) {
		it(`${route} renders per request and is cached by the CDN`, () => {
			const source = code(route);
			assert.ok(source.includes("export const dynamic = 'force-dynamic';"), route);
			assert.doesNotMatch(source, /export const revalidate\b/, route);
			assert.match(source, /'Cache-Control': 'public, max-age=\d+, s-maxage=\d+'/, route);
		});
	}
});

describe('item feed source', () => {
	it('lets a failed item read reach the routes instead of publishing an empty feed', () => {
		const source = code('lib/seo/item-feed-source.ts');
		assert.ok(source.includes('Promise.all([getCachedConfig(), getCachedItems()])'));
		assert.doesNotMatch(source, /\.catch\(/);
	});
});

describe('/feed.xml', () => {
	it('serves the RSS of the site-wide item feed under its own URL', () => {
		const source = code('app/feed.xml/route.ts');
		assert.ok(source.includes("loadItemFeed({ rssFilename: 'feed.xml' })"));
		assert.ok(source.includes('generateRss(entries, feedConfig)'));
	});

	it('announces /feed.xml as its self link and lists the newest item first', () => {
		const config = resolveFeedConfig({
			title: 'Acme Directory',
			description: 'Tools',
			siteUrl: 'https://directory.example.com/',
			rssFilename: 'feed.xml'
		});
		const items = [
			{ name: 'Older', slug: 'older', description: 'a', updated_at: '2026-01-02 10:00' },
			{ name: 'Newer', slug: 'newer', description: 'b', updated_at: '2026-03-04 10:00' },
			{ name: 'Undated', slug: 'undated', description: 'c' }
		] as unknown as ItemData[];
		const xml = generateRss(buildFeedEntries(items, config), config);
		assert.ok(xml.includes('<atom:link href="https://directory.example.com/feed.xml" rel="self"'));
		assert.ok(xml.includes('/items/newer'));
		assert.ok(xml.includes('/items/older'));
		assert.ok(xml.indexOf('/items/newer') < xml.indexOf('/items/older'));
		assert.ok(!xml.includes('/items/undated'));
	});
});
