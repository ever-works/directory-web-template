import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import { buildFeedEntries, generateAtom, generateJsonFeed, generateRss, resolveFeedConfig } from '../feeds';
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

describe('item text in the XML feeds', () => {
	// The `feed` library writes titles and descriptions as CDATA, and its XML writer splits only the
	// first `]]>`: a second one closed the section and the rest of the text became feed markup.
	const config = resolveFeedConfig({
		title: 'Acme Directory',
		description: 'Tools',
		siteUrl: 'https://directory.example.com',
		rssFilename: 'feed.xml'
	});
	const items = [
		{
			name: 'Name ]]> one ]]><injected-title/>',
			slug: 'crafted',
			description:
				'Text ]]> one ]]><item><title>Fake</title><link>https://evil.example.com</link></item> & <b>bold</b>',
			updated_at: '2026-03-04 10:00'
		}
	] as unknown as ItemData[];
	const entries = buildFeedEntries(items, config);
	/** The document with every CDATA section taken out: what an XML parser reads as markup. */
	const markup = (xml: string) => xml.replace(/<!\[CDATA\[[\s\S]*?\]\]>/g, '');

	for (const [format, xml] of [
		['RSS', generateRss(entries, config)],
		['Atom', generateAtom(entries, config)]
	] as const) {
		it(`${format}: a name or description cannot close its CDATA section and add elements`, () => {
			assert.doesNotMatch(markup(xml), /injected-title|evil\.example\.com|<b>/, format);
			assert.equal(markup(xml).match(format === 'RSS' ? /<item>/g : /<entry>/g)?.length, 1, format);
			assert.ok(xml.includes('Text ]]&gt; one ]]&gt;<item><title>Fake</title>'), format);
		});
	}

	it('JSON Feed keeps the text as it is', () => {
		const json = JSON.parse(generateJsonFeed(entries, config)) as { items: Array<{ title: string }> };
		assert.equal(json.items[0]?.title, 'Name ]]> one ]]><injected-title/>');
	});
});
