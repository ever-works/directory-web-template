import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { describe, it } from 'node:test';

/**
 * The item page shows the item's relations as sidebar cards (spec 070): the page loads them on
 * the server, the detail view renders them, outside websites are linked without ranking credit,
 * and every heading the cards use exists in all 21 locales.
 *
 * Run with: `pnpm --filter @ever-works/web test:unit`
 */

const WEB_ROOT = path.resolve(__dirname, '../..');

function read(relativePath: string): string {
	return fs.readFileSync(path.join(WEB_ROOT, relativePath), 'utf8');
}

function messages(locale: string): Record<string, Record<string, string>> {
	return JSON.parse(read(`messages/${locale}.json`));
}

describe('item page relation cards', () => {
	it('streams the relation sections to the detail view without delaying the first paint', () => {
		const page = read('app/[locale]/items/[slug]/page.tsx');
		assert.match(page, /const relationSectionsPromise = getItemRelationSections\(slug, locale\);/);
		assert.match(page, /relationSectionsPromise=\{relationSectionsPromise\}/);
		const awaited = page.slice(page.indexOf('await Promise.all(['), page.indexOf('if (!item)'));
		assert.doesNotMatch(awaited, /getItemRelationSections/, 'the item read does not wait for the relations');
	});

	it('renders the cards in the sidebar behind Suspense and retitles the similar rail when alternatives are listed', () => {
		const detail = read('components/item-detail/item-detail.tsx');
		assert.match(detail, /<Suspense fallback=\{null\}>\s*<StreamedItemRelations/);
		assert.match(detail, /const sections = use\(promise\);\s*return <ItemRelations sections=\{sections\}/);
		assert.match(detail, /section\.kind === 'ALTERNATIVES'/);
		assert.match(detail, /itemName=\{similarRailItemName\(itemName, sections\)\}/);
	});

	it('keys each chip by the same identity the index de-duplicates with', () => {
		const cards = read('components/item-detail/item-relations.tsx');
		assert.match(cards, /<li key=\{relationLinkKey\(link\)\}>/);
		const index = read('lib/item-relation-index.ts');
		assert.match(index, /const identity = relationLinkKey\(link\);/);
	});

	it('links outside websites with nofollow, noopener and noreferrer', () => {
		const cards = read('components/item-detail/item-relations.tsx');
		assert.match(cards, /OUTSIDE_LINK_REL = 'nofollow noopener noreferrer'/);
		const outsideAnchors = cards.match(/rel=\{OUTSIDE_LINK_REL\}/g) ?? [];
		assert.equal(outsideAnchors.length, 2);
	});
});

describe('alternatives pages', () => {
	it('answers 404 for a key that names nothing and for a directory without alternatives', () => {
		const page = read('app/[locale]/alternatives/[slug]/page.tsx');
		assert.match(page, /if \(!isAlternativesKey\(slug\)\) return null;/);
		assert.match(page, /if \(!page \|\| page\.items\.length === 0\) notFound\(\);/);
		const index = read('app/[locale]/alternatives/page.tsx');
		assert.match(index, /if \(targets\.length === 0\) notFound\(\);/);
	});

	it('never prerenders an alternatives page at build, so a build-time 404 cannot outlive the data', () => {
		// The locale layout prerenders every route below it that has no dynamic segment of its own
		// (here for `en`); a page whose generateStaticParams() returns [] passes that locale through.
		const layout = read('app/[locale]/layout.tsx').replace(/\s+/g, ' ');
		assert.match(layout, /export async function generateStaticParams\(\) \{ return \[\{ locale: 'en' \}\]; \}/);

		// So the index is dynamic: rendered per request, with no build-time copy for the page cache
		// to fall back to once its entry is evicted (timetrack.ever.works, 2026-12-10).
		const index = read('app/[locale]/alternatives/page.tsx');
		assert.match(index, /^export const dynamic = 'force-dynamic';/m);
		assert.doesNotMatch(index, /^export const revalidate\b/m, 'revalidate has no effect on a dynamic page');
		assert.doesNotMatch(
			index,
			/export async function generateStaticParams/,
			'the index cannot opt out of the locale layout this way'
		);

		// `/alternatives/<key>` has a segment of its own with no value at build, so it is rendered on
		// demand only, then cached: an evicted entry renders again instead of reading a stale copy.
		const page = read('app/[locale]/alternatives/[slug]/page.tsx').replace(/\s+/g, ' ');
		assert.ok(page.includes('export async function generateStaticParams() { return []; }'));
		assert.ok(page.includes('export const dynamicParams = true;'));
		assert.doesNotMatch(page, /export const dynamic = /);
	});

	it('reads the public item list and checks the key before reading it', () => {
		const server = read('lib/item-relations-server.ts');
		// getCachedItems() is the listing read, which keeps public items only (spec 070 R11).
		assert.match(server, /getCachedItems\(\{ lang: locale \}\)/);
		assert.match(server, /return isItemSlug\(key\);/);
		const page = read('app/[locale]/alternatives/[slug]/page.tsx');
		const loadPage = page.slice(page.indexOf('async function loadPage'), page.indexOf('export async function generateMetadata'));
		const keyCheck = loadPage.indexOf('if (!isAlternativesKey(slug)) return null;');
		const contentRead = loadPage.indexOf('getAlternativesPage(slug, locale)');
		assert.ok(keyCheck > 0, 'the key is checked');
		assert.ok(contentRead > keyCheck, 'the content is read after the key check');
	});

	it('publishes CollectionPage and BreadcrumbList JSON-LD and links an outside website with nofollow', () => {
		const page = read('app/[locale]/alternatives/[slug]/page.tsx');
		assert.match(page, /generateCollectionSchema\(/);
		assert.match(page, /generateBreadcrumbSchema\(/);
		assert.match(page, /rel="nofollow noopener noreferrer"/);
	});
});

describe('sitemap', () => {
	it('lists each alternatives page and the index only when there is one', () => {
		const sitemap = read('app/sitemap.ts');
		assert.match(sitemap, /getRelationIndex\(items\)\.alternativeTargets\(\)/);
		assert.match(sitemap, /if \(alternativeTargets\.length > 0\) \{\s*alternativesIndex\.push/);
		assert.match(sitemap, /recordEntries\(\s*alternativeTargets,\s*'\/alternatives'/);
	});
});

describe('itemRelations strings', () => {
	const english = messages('en').itemRelations;

	it('has every heading key the cards use', () => {
		const cards = read('components/item-detail/item-relations.tsx');
		const block = cards.slice(cards.indexOf('const SECTION_HEADINGS'), cards.indexOf('const CHIP_CLASS'));
		const keys = [...block.matchAll(/: '([A-Z_]+)'/g)].map((match) => match[1]);
		assert.ok(keys.length >= 12);
		for (const key of [...keys, 'OPEN_SOURCE', 'SEE_ALL_ALTERNATIVES', 'VISIT_WEBSITE_OF']) {
			assert.ok(english[key], key);
		}
	});

	it('translates every key in each of the 21 locales', () => {
		const locales = fs.readdirSync(path.join(WEB_ROOT, 'messages')).filter((file) => file.endsWith('.json'));
		assert.equal(locales.length, 21);
		for (const file of locales) {
			const locale = path.basename(file, '.json');
			const strings = messages(locale).itemRelations ?? {};
			for (const key of Object.keys(english)) {
				assert.ok(typeof strings[key] === 'string' && strings[key].trim(), `${locale}: ${key}`);
				const placeholders = (english[key].match(/\{(name|names|count)\b/g) ?? []).sort();
				const translated = (strings[key].match(/\{(name|names|count)\b/g) ?? []).sort();
				assert.deepEqual(translated, placeholders, `${locale}: ${key} placeholders`);
			}
		}
	});
});
