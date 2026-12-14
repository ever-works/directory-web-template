import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, it } from 'node:test';

import { paginateMeta, PER_PAGE } from '../paginate';
import { listingPageHref } from '../utils/listing-page-href';

/**
 * Run with: `pnpm --filter @ever-works/web test:unit`
 *
 * The numbered pagination bar of a server-sliced listing (Spec 020) navigates to the page the
 * visitor clicks. It always built `<basePath>/<n>`, which is right for `/discover/<n>` and
 * `/tags/<id>/<n>`, but `/categories/<id>` reads its page from `?page=<n>` and has no page segment:
 * on a production build of develop (2026-12-13), clicking page 2 on `/categories/project-management`
 * (64 items, 6 pages) opened `/categories/project-management/2`, a 404, on HOME_ONE and HOME_TWO.
 * The category route now tells the grid its pages are `?page=<n>` (`pageStyle="query"`), and
 * `listingPageHref` builds that URL: the filters stay, page 1 has no `page`, so it is the plain
 * `/categories/<id>` that the cached twin serves and the canonical names. It navigates with the
 * locale-aware router, as `basePath` has no locale: `/fr/categories/<id>` paged to the default
 * locale's `/categories/<id>?page=2`.
 */

const APP = join(__dirname, '../..');
const read = (relative: string) => readFileSync(join(APP, relative), 'utf8');
/** Source without comments (naive, enough for these files), whitespace collapsed. */
const code = (relative: string) =>
	read(relative)
		.replace(/\/\*[\s\S]*?\*\//g, '')
		.replace(/(^|[^:])\/\/[^\n]*/g, '$1')
		.replace(/\s+/g, ' ');

const ORIGIN = 'https://demo.example.com';

/** The page `/categories/<id>` renders for a URL: `paginateMeta(sp.page ?? 1)`, as the route reads it. */
function categoryRoutePage(href: string): number {
	return paginateMeta(new URL(href, ORIGIN).searchParams.get('page') ?? 1).page;
}

/**
 * Whether `next.config.ts` sends the URL to the cached twin `categories/<id>/cached/<n>`: none of
 * `q`, `sort`, `tags`, and no `page` or a canonical one (1 to 6 digits, no leading zero).
 */
function servedByCachedTwin(href: string): boolean {
	const params = new URL(href, ORIGIN).searchParams;
	if (['q', 'sort', 'tags'].some((key) => params.has(key))) return false;
	const page = params.get('page');
	return page === null || /^[1-9]\d{0,5}$/.test(page);
}

describe('listingPageHref: path-segment listings (discover, paged tags)', () => {
	it('keeps building <basePath>/<n> with the current query', () => {
		assert.equal(listingPageHref('/discover', '', 2), '/discover/2');
		assert.equal(listingPageHref('/discover', '?q=focus&sort=name-asc', 3), '/discover/3?q=focus&sort=name-asc');
		assert.equal(listingPageHref('/tags/gtd', '?sort=name-asc', 1, 'path'), '/tags/gtd/1?sort=name-asc');
	});

	it('adds the ? when the query comes without it', () => {
		assert.equal(listingPageHref('/discover', 'q=focus', 2), '/discover/2?q=focus');
	});
});

describe('listingPageHref: /categories/<id> pages by ?page=<n>', () => {
	const base = '/categories/project-management';

	it('page n of a plain category URL is ?page=n, page 1 is the plain URL', () => {
		assert.equal(listingPageHref(base, '', 2, 'query'), `${base}?page=2`);
		assert.equal(listingPageHref(base, '', 6, 'query'), `${base}?page=6`);
		assert.equal(listingPageHref(base, '', 1, 'query'), base);
	});

	it('replaces the current page and drops it for page 1', () => {
		assert.equal(listingPageHref(base, '?page=3', 4, 'query'), `${base}?page=4`);
		assert.equal(listingPageHref(base, '?page=3', 1, 'query'), base);
		assert.equal(listingPageHref(base, 'page=2', 5, 'query'), `${base}?page=5`);
	});

	it('keeps q, sort and tags (repeated keys too), without a second page', () => {
		const search = '?q=focus&page=2&sort=name-asc&tags=remote%2Cfree';
		assert.equal(listingPageHref(base, search, 3, 'query'), `${base}?q=focus&sort=name-asc&tags=remote%2Cfree&page=3`);
		assert.equal(listingPageHref(base, search, 1, 'query'), `${base}?q=focus&sort=name-asc&tags=remote%2Cfree`);
		assert.equal(listingPageHref(base, '?tags=a&tags=b&page=2', 3, 'query'), `${base}?tags=a&tags=b&page=3`);
		const twice = new URL(listingPageHref(base, '?page=2&page=9&q=x', 4, 'query'), ORIGIN).searchParams;
		assert.deepEqual(twice.getAll('page'), ['4']);
		assert.equal(twice.get('q'), 'x');
	});

	it('every page of the bar opens the page the category route renders, plain pages on the cached twin', () => {
		const total = 64;
		const pages = Math.ceil(total / PER_PAGE);
		for (const from of ['', '?page=3', '?page=6']) {
			for (let n = 1; n <= pages; n++) {
				const href = listingPageHref(base, from, n, 'query');
				assert.equal(new URL(href, ORIGIN).pathname, base, href);
				assert.equal(categoryRoutePage(href), n, href);
				assert.ok(servedByCachedTwin(href), href);
			}
		}
		// A filtered page stays filtered, so it reaches the dynamic route as before.
		const filtered = listingPageHref(base, '?q=focus', 2, 'query');
		assert.equal(categoryRoutePage(filtered), 2);
		assert.equal(servedByCachedTwin(filtered), false);
	});

	it("names each unfiltered page the way the category page's canonical and JSON-LD do", () => {
		// categories/[category]/page.tsx: `/categories/<id>` plus `?page=<n>` from page 2 on.
		const canonical = (n: number) => `${base}${n > 1 ? `?page=${n}` : ''}`;
		for (let n = 1; n <= 6; n++) assert.equal(listingPageHref(base, '', n, 'query'), canonical(n));
		const route = code('app/[locale]/categories/[category]/page.tsx');
		assert.ok(route.includes('canonicalQuery: page > 1 ? `page=${page}` : undefined'));
		assert.ok(route.includes('path={`/categories/${encodeURIComponent(matchedCategory.id)}${page > 1 ? `?page=${page}` : ""}`}'));
	});
});

describe('wiring: the category route pages its grid by ?page=<n>', () => {
	it('/categories/<id> has no page segment, so it passes pageStyle="query" and its canonical path', () => {
		assert.equal(existsSync(join(APP, 'app/[locale]/categories/[category]/[page]')), false);
		const route = code('app/[locale]/categories/[category]/page.tsx');
		assert.ok(route.includes('basePath={`/categories/${encodeURIComponent(matchedCategory.id)}`} pageStyle="query"'));
	});

	it('the paged routes with a page segment keep the default path style', () => {
		assert.ok(existsSync(join(APP, 'app/[locale]/(listing)/discover/[page]/page.tsx')));
		assert.ok(existsSync(join(APP, 'app/[locale]/(listing)/tags/[...tag]/page.tsx')));
		for (const page of ['app/[locale]/(listing)/discover/[page]/page.tsx', 'app/[locale]/(listing)/tags/[...tag]/page.tsx']) {
			assert.doesNotMatch(code(page), /pageStyle/, page);
		}
	});

	it('pageStyle reaches the grid in both home layouts', () => {
		// Listing and GlobalsClient hand their props on whole ({...props}) to both layouts.
		assert.ok(code('app/[locale]/(listing)/listing.tsx').includes('<GlobalsClient {...props}'));
		const globals = code('app/[locale]/(listing)/globals-client.tsx');
		assert.ok(globals.includes('<ListingClient {...props}'));
		assert.ok(globals.includes('<HomeTwoLayout {...props}'));
		assert.ok(code('components/home-two/home-two-layout.tsx').includes('pageStyle={props.pageStyle}'));
		assert.ok(code('components/shared-card/listing-client.tsx').includes('<Card {...props}'));
	});

	it('the grid hands pageStyle to the pagination hook, which builds the URL with listingPageHref', () => {
		const grid = code('components/shared-card/index.tsx');
		assert.ok(grid.includes("search: sp ? `?${sp}` : '', pageStyle, };"));
		const hook = code('components/shared-card/hooks/use-pagination-logic.ts');
		assert.ok(hook.includes("const serverPageStyle = options.serverPagination?.pageStyle ?? 'path';"));
		assert.ok(hook.includes('router.push(listingPageHref(serverBasePath, serverSearch, target, serverPageStyle));'));
		assert.doesNotMatch(hook, /\$\{serverBasePath\}\/\$\{target\}/);
	});

	it("the hook navigates with the locale-aware router, so /fr/... pages stay in French", () => {
		// `basePath` has no locale: `next/navigation`'s router sent /fr/categories/<id> to the
		// default locale's /categories/<id>?page=2 (review: Greptile).
		const hook = code('components/shared-card/hooks/use-pagination-logic.ts');
		assert.ok(hook.includes('import { useRouter } from "@/i18n/navigation";'));
		assert.doesNotMatch(hook, /from ["']next\/navigation["']/);
	});
});
