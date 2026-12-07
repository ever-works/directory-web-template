import fs from 'fs';
import path from 'path';
import { test, expect } from '@playwright/test';
import { DiscoverPage } from '../../page-objects/public/discover.page';

/**
 * Page 1 of discover is cut at `PER_PAGE` (12, `apps/web/lib/paginate.ts`)
 * whatever `pagination.itemsPerPage` says; a full page must show at least 10
 * of them, a small safety margin under 12.
 */
const FULL_PAGE_MINIMUM = 10;

/**
 * The fewest distinct items page 1 must show. Against a full catalogue that is
 * `FULL_PAGE_MINIMUM`. A small fixture is recognised only when the site under
 * test is the local server that reads this checkout's content (`BASE_URL` on
 * localhost, as in CI, where the e2e job seeds two approved items and one
 * pending into `apps/web/.content/data`): page 1 must then show every approved
 * seeded item, up to `FULL_PAGE_MINIMUM`. A remote `BASE_URL` never uses the
 * checkout's content, so a seed there cannot lower the bar.
 */
function minItemsOnFirstPage(): number {
	const baseUrl = process.env.BASE_URL ?? 'http://localhost:3000';
	const local = /^https?:\/\/(localhost|127\.0\.0\.1|\[::1\])(:\d+)?(\/|$)/i.test(baseUrl);
	const data = path.resolve(__dirname, '../../../web/.content/data');
	if (!local || !fs.existsSync(data)) return FULL_PAGE_MINIMUM;
	let approved = 0;
	for (const entry of fs.readdirSync(data, { withFileTypes: true })) {
		if (!entry.isDirectory()) continue;
		const file = path.join(data, entry.name, `${entry.name}.yml`);
		if (fs.existsSync(file) && /^status:\s*approved\s*$/m.test(fs.readFileSync(file, 'utf8'))) approved++;
	}
	return approved > 0 ? Math.min(approved, FULL_PAGE_MINIMUM) : FULL_PAGE_MINIMUM;
}

/**
 * Home / discover-page performance & integrity contract — Spec 019.
 *
 * The home page rewrites internally to `/<locale>/discover/1`. Spec 019
 * fixes two bugs that were observed on `demo.ever.works` in 2026-05:
 *
 *   1. CDN bypass — every request was served `Cache-Control: no-store`
 *      because next-intl middleware was writing a `NEXT_LOCALE` cookie.
 *   2. Silent item drops — `EMFILE: too many open files` errors caused
 *      individual `parseItem` calls to fail, and the listing just got
 *      shorter without surfacing an error.
 *
 * The integrity tests below run against any deployment (local dev,
 * preview, prod). The cache assertion is gated on `BASE_URL` being a
 * real Vercel deployment so it does not flake against the local dev
 * server.
 */
test.describe('Public: Home / Discover — performance & integrity', () => {
	test('renders the full configured page of items', async ({ page }) => {
		const discoverPage = new DiscoverPage(page);
		await discoverPage.navigate(1);
		await discoverPage.waitForPageReady();

		// We don't hard-code the absolute item count (it grows over time).
		// We assert page 1 is full, or shows every approved item of a small
		// local fixture (see `minItemsOnFirstPage`). If `fetchItems` silently
		// drops items due to an IO error (the symptom Spec 019 closes), this
		// falls below the threshold and the test fails loud.
		// Items are counted by their distinct `/items/<slug>` links: a
		// card is one link, and other links to the same item (or the nested
		// anchors that once split a card into several) must not count twice.
		const hrefs = await discoverPage.itemLinks.evaluateAll((links) =>
			links.map((link) => new URL((link as HTMLAnchorElement).href).pathname)
		);
		const items = new Set(hrefs.map((href) => href.replace(/\/$/, '')));
		expect(items.size).toBeGreaterThanOrEqual(minItemsOnFirstPage());
	});

	test('home page renders an item count consistent across reloads', async ({ page }) => {
		const discoverPage = new DiscoverPage(page);

		await discoverPage.navigate(1);
		await discoverPage.waitForPageReady();
		const first = await discoverPage.getItemCount();

		await page.reload({ waitUntil: 'domcontentloaded' });
		await discoverPage.waitForPageReady();
		const second = await discoverPage.getItemCount();

		// If `fetchItems` non-determinstically drops items under fd
		// pressure (the silent-drop bug), reload counts will differ.
		// Spec 019 makes that condition throw instead, so counts must
		// match across reloads.
		expect(second).toBe(first);
	});

	test('@cdn second hit returns X-Vercel-Cache: HIT against a Vercel deployment', async ({ request }) => {
		const baseUrl = process.env.BASE_URL ?? '';
		test.skip(
			!/\.vercel\.app$|demo\.ever\.works$|ever\.works$/.test(baseUrl),
			'CDN HIT assertion requires BASE_URL pointing at a real Vercel deployment'
		);

		// Warm the cache.
		await request.get('/', { headers: { 'cache-control': 'no-cache' } });
		await new Promise((r) => setTimeout(r, 1500));

		const second = await request.get('/');
		expect(second.status()).toBe(200);

		const cache = second.headers()['x-vercel-cache'] ?? '';
		expect(cache, `expected X-Vercel-Cache HIT/STALE, got "${cache}"`).toMatch(/HIT|STALE/);

		// Defence-in-depth: make sure the response also doesn't ship a
		// `Set-Cookie: NEXT_LOCALE=...` header. That header is the
		// fingerprint of the bug Spec 019 closes.
		const setCookie = second.headers()['set-cookie'] ?? '';
		expect(setCookie).not.toMatch(/NEXT_LOCALE/);
	});
});
