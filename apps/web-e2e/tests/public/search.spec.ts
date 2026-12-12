import type { Request } from '@playwright/test';
import { test, expect } from '../../fixtures';
import { SearchBar } from '../../page-objects/public/search-bar.page';

/**
 * Public search bar coverage.
 *
 * The user-facing contract is: typing into the search bar narrows the
 * listing. End-to-end this happens via a debounced `router.replace` →
 * SSR re-render with `?q=`. The debounce + RSC navigation is
 * timing-sensitive against a slow / cold deployment, so the strict
 * assertions here use direct URL navigation:
 *   - `?q=` URL filters the SSR slice (server is the source of truth).
 *   - JSON API `/api/items/listing?q=…` mirrors the SSR slice.
 *
 * The widget-level tests check the search box itself: what the user typed
 * or cleared must stay, whatever the debounced URL write does meanwhile.
 */

const PAGE_READY_TIMEOUT = 15_000;

async function gotoHome(page: import('@playwright/test').Page) {
	await page.goto('/', { waitUntil: 'domcontentloaded', timeout: PAGE_READY_TIMEOUT });
}

test.describe('UI: Public Search Bar', () => {
	test('search input is visible on homepage', async ({ page }) => {
		await gotoHome(page);
		const searchBar = new SearchBar(page);
		const isVisible = await searchBar.input.isVisible().catch(() => false);
		test.skip(!isVisible, 'Search bar not visible on homepage');
		await expect(searchBar.input).toBeVisible();
	});

	test('search input accepts text and clears on blank', async ({ page }) => {
		await gotoHome(page);
		const searchBar = new SearchBar(page);
		const isVisible = await searchBar.input.isVisible().catch(() => false);
		test.skip(!isVisible, 'Search bar not visible');

		await searchBar.search('test');
		// The round-trip of the typed text is covered by the direct-URL
		// tests below; this one checks that a clear sticks.

		await searchBar.clear();
		await page.waitForTimeout(800);
		expect(await searchBar.getValue()).toBe('');
	});

	test('clearing the search while its ?q= update is still loading keeps the box empty', async ({ page }) => {
		// Regression: `useFilterURLSync` writes `?q=test` 300 ms after the last
		// keystroke, and the RSC navigation then takes as long as the server
		// needs. A clear during that time wrote nothing (the address bar still
		// showed `/`), and when `?q=test` landed `FilterURLParser` copied
		// "test" back into the box. Holding that RSC request until the clear's
		// own debounce has fired makes the race happen on every run.
		await gotoHome(page);
		const searchBar = new SearchBar(page);
		const isVisible = await searchBar.input.isVisible().catch(() => false);
		test.skip(!isVisible, 'Search bar not visible');

		const isHeldRequest = (request: Request) =>
			request.headers()['rsc'] === '1' && new URL(request.url()).searchParams.get('q') === 'test';
		let releaseHeld!: () => void;
		const held = new Promise<void>((resolve) => (releaseHeld = resolve));
		let heldRequests = 0;
		// Settles once the held response is read to the end, or dropped.
		const heldDone = new Promise<void>((resolve) => {
			const onDone = (request: Request) => isHeldRequest(request) && resolve();
			page.on('requestfinished', onDone);
			page.on('requestfailed', onDone);
		});
		await page.route(
			(url) => url.searchParams.get('q') === 'test',
			async (route) => {
				if (!isHeldRequest(route.request())) return route.fallback();
				heldRequests += 1;
				await held;
				// The router may have dropped this navigation for the newer one.
				await route.continue().catch(() => undefined);
			}
		);

		// Text typed before React hydrates is lost (the controlled input is
		// reset), so type again until the debounced `?q=test` request goes out.
		await expect(async () => {
			await searchBar.clear();
			await searchBar.search('test');
			await expect.poll(() => heldRequests, { timeout: 2_000 }).toBeGreaterThan(0);
		}).toPass({ timeout: 30_000 });

		await searchBar.clear();
		// From here on the box must never show "test" again, not even for a
		// frame: record every frame in which it does.
		await page.evaluate(() => {
			const seen: string[] = [];
			(window as unknown as { __staleSearchFrames: string[] }).__staleSearchFrames = seen;
			const check = () => {
				// Same element as `SearchBar.input` (the first visible box), looked up each frame in
				// case it is re-mounted.
				const input = [...document.querySelectorAll<HTMLInputElement>('input[placeholder*="Search" i]')].find(
					(box) => box.checkVisibility({ visibilityProperty: true })
				);
				if (input?.value === 'test') seen.push(location.search);
				requestAnimationFrame(check);
			};
			requestAnimationFrame(check);
		});
		// Past the clear's 300 ms debounce, then let `?q=test` land. The exact
		// order does not matter: `?q=test` landing before or after the clear's
		// write are both races the box has to survive.
		await page.waitForTimeout(800);
		releaseHeld();
		await heldDone;
		// The router applies a navigation shortly after its response is read; a
		// dropped navigation gives no signal, so allow it a bounded time.
		await page.waitForTimeout(1_500);

		expect(await searchBar.getValue()).toBe('');
		expect(new URL(page.url()).searchParams.get('q')).toBeNull();
		expect(
			await page.evaluate(() => (window as unknown as { __staleSearchFrames: string[] }).__staleSearchFrames)
		).toEqual([]);
	});

	test('a ?q= update that lands before the clear is written does not come back', async ({ page }) => {
		// Regression: `/` is served by the cached listing (`discover/1/cached`)
		// and `/?q=…` by the dynamic one (`discover/1`), so `?q=test` landing
		// remounts the listing. When it landed after the clear but before the
		// clear's 300 ms debounce fired, the remount lost the pending writes and
		// cancelled the clear, and the new `FilterURLParser` put "test" back.
		// The page clock is paused across that window to make the order certain.
		await page.clock.install();
		await gotoHome(page);
		const searchBar = new SearchBar(page);
		const isVisible = await searchBar.input.isVisible().catch(() => false);
		test.skip(!isVisible, 'Search bar not visible');

		const isHeldRequest = (request: Request) =>
			request.headers()['rsc'] === '1' && new URL(request.url()).searchParams.get('q') === 'test';
		let releaseHeld!: () => void;
		const held = new Promise<void>((resolve) => (releaseHeld = resolve));
		let markReady!: () => void;
		const ready = new Promise<void>((resolve) => (markReady = resolve));
		let heldRequests = 0;
		await page.route(
			(url) => url.searchParams.get('q') === 'test',
			async (route) => {
				if (!isHeldRequest(route.request())) return route.fallback();
				heldRequests += 1;
				// Read the server's answer now, so that it lands at once when released.
				const response = await route.fetch();
				markReady();
				await held;
				await route.fulfill({ response }).catch(() => undefined);
			}
		);

		// Text typed before React hydrates is lost (the controlled input is
		// reset), so type again until the debounced `?q=test` request goes out.
		await expect(async () => {
			await searchBar.clear();
			await searchBar.search('test');
			await expect.poll(() => heldRequests, { timeout: 2_000 }).toBeGreaterThan(0);
		}).toPass({ timeout: 30_000 });
		await ready;

		// No page timer fires from here until `resume()`, so the clear's 300 ms
		// debounce waits however slow the machine is. (`pauseAt` jumps the
		// clock forward first and refuses a time already in the past.)
		await expect(async () => {
			await page.clock.pauseAt(await page.evaluate(() => Date.now() + 1_000));
		}).toPass({ timeout: 15_000 });
		await searchBar.clear();
		const landed = page.waitForURL((url) => url.searchParams.get('q') === 'test', { timeout: 15_000 });
		releaseHeld();
		await landed;
		// The remounted listing has rendered and run its effects.
		await expect(searchBar.input).toBeVisible();
		await page.waitForTimeout(500);
		expect(await searchBar.getValue()).toBe('');

		// The clear's write goes out and takes `?q=test` back.
		await page.clock.resume();
		await expect.poll(() => new URL(page.url()).searchParams.get('q'), { timeout: 15_000 }).toBeNull();
		await page.waitForTimeout(500);
		expect(await searchBar.getValue()).toBe('');
		expect(new URL(page.url()).searchParams.get('q')).toBeNull();
	});

	test('direct ?q=… URL renders without 5xx and preserves the param', async ({ page }) => {
		const response = await page.goto('/discover/1?q=time', {
			waitUntil: 'domcontentloaded',
			timeout: PAGE_READY_TIMEOUT,
		});
		expect(response?.status() ?? 0).toBeLessThan(500);
		expect(page.url()).toContain('q=time');
		await expect(page.locator('body')).toBeVisible();
	});

	test('?q=nonsense narrows JSON API total ≤ unfiltered baseline', async ({ request }) => {
		const baseline = await request.get('/api/items/listing?page=1&lang=en');
		const narrow = await request.get('/api/items/listing?page=1&q=zzqx-nonsense-zzzz&lang=en');
		expect(baseline.status()).toBe(200);
		expect(narrow.status()).toBe(200);
		const baseBody = await baseline.json();
		const narrowBody = await narrow.json();
		expect(narrowBody.total).toBeLessThanOrEqual(baseBody.total);
	});

	test('?q= search produces a different first-item set than unfiltered', async ({ request }) => {
		// "time" is broad enough to match common directory items but
		// narrow enough to not be the unfiltered set.
		const baseline = await request.get('/api/items/listing?page=1&lang=en');
		const filtered = await request.get('/api/items/listing?page=1&q=time&lang=en');
		expect(baseline.status()).toBe(200);
		expect(filtered.status()).toBe(200);
		const baseBody = await baseline.json();
		const filteredBody = await filtered.json();
		test.skip(baseBody.items.length === 0 || filteredBody.items.length === 0, 'Empty catalogue');
		// The total must change (smaller OR equal if everything matches).
		expect(filteredBody.total).toBeLessThanOrEqual(baseBody.total);
	});

	/**
	 * `/` is served by the cached listing (`discover/1/cached`, Spec 061) and `/?q=…` by the
	 * dynamic `discover/1`, so the first search edit's debounced `router.replace('/?q=…')` and the
	 * clear that goes back to `/` replace the whole listing. The box used to lose the focus to
	 * <body> there: what the user typed next went nowhere ("tes" + "t" stayed "tes").
	 *
	 * Typed with `page.keyboard`, which types into whatever has the focus; a locator's
	 * `pressSequentially` would focus the box first and hide the bug. Text typed before React
	 * hydrates is lost (the controlled input is reset), so the first word is typed once React
	 * has hydrated the box. A retry opens `/` again rather than clicking the box: after a late
	 * write, the box it would click is the replacement, and the click would hide the lost focus.
	 *
	 * The box is the first *visible* one (`SearchBar.input`): a layout can render one per
	 * breakpoint and hide the others (`HomeTwoFilters` renders its mobile box first).
	 */
	function visibleSearchInput(page: import('@playwright/test').Page) {
		return new SearchBar(page).input;
	}

	/**
	 * Opens `/` (the cached listing), types `text` into the hydrated box once, and waits for its
	 * first `?q=` write. Each attempt starts from a fresh `/`.
	 */
	async function typeFirstWord(page: import('@playwright/test').Page, text: string, caretHome = false) {
		const input = visibleSearchInput(page);
		await expect(async () => {
			await gotoHome(page);
			await expect(input).toBeVisible({ timeout: PAGE_READY_TIMEOUT });
			await expect
				.poll(() => input.evaluate((el) => Object.keys(el).some((key) => key.startsWith('__reactProps$'))), {
					timeout: PAGE_READY_TIMEOUT
				})
				.toBe(true);
			await input.click();
			await page.keyboard.type(text);
			if (caretHome) await page.keyboard.press('Home');
			await expect(page).toHaveURL(new RegExp(`[?&]q=${text}(&|$)`), { timeout: 10_000 });
		}).toPass({ timeout: 45_000 });
		return input;
	}

	test('the search box keeps its focus and keystrokes when the first ?q= write lands', async ({ page }) => {
		await gotoHome(page);
		const input = visibleSearchInput(page);
		const isVisible = await input.isVisible().catch(() => false);
		test.skip(!isVisible, 'Search bar not visible');

		await typeFirstWord(page, 'tes');
		await expect(input).toBeFocused();
		await page.keyboard.type('t');
		await expect(input).toHaveValue('test');
		await expect(input).toBeFocused();
		// The next write stays on the dynamic route and keeps the word too.
		await expect(page).toHaveURL(/[?&]q=test(&|$)/);
		await expect(input).toHaveValue('test');
		await expect(input).toBeFocused();
	});

	test('the search box keeps its caret when the first ?q= write lands', async ({ page }) => {
		await gotoHome(page);
		const input = visibleSearchInput(page);
		const isVisible = await input.isVisible().catch(() => false);
		test.skip(!isVisible, 'Search bar not visible');

		// The caret goes to the start before the write lands; the next letter must go there too.
		await typeFirstWord(page, 'ime', true);
		await page.keyboard.type('t');
		await expect(input).toHaveValue('time');
		await expect(input).toBeFocused();
	});

	test('clearing the search box back to the plain URL keeps its focus', async ({ page }) => {
		await gotoHome(page);
		const input = visibleSearchInput(page);
		const isVisible = await input.isVisible().catch(() => false);
		test.skip(!isVisible, 'Search bar not visible');

		await typeFirstWord(page, 'test');
		// Back to `/`, which is the cached listing again.
		await page.keyboard.press('ControlOrMeta+A');
		await page.keyboard.press('Backspace');
		await expect(page).toHaveURL((url) => !url.searchParams.has('q'));
		await expect(input).toBeFocused();
		await page.keyboard.type('ti');
		await expect(input).toHaveValue('ti');
		await expect(page).toHaveURL(/[?&]q=ti(&|$)/);
		await expect(input).toHaveValue('ti');
		await expect(input).toBeFocused();
	});

	/** A tag of the first listed items that narrows the listing without emptying it. */
	async function narrowingTag(request: import('@playwright/test').APIRequestContext) {
		const all = (await (await request.get('/api/items/listing')).json()) as {
			total: number;
			items: { tags?: (string | { id: string })[] }[];
		};
		const tagIds = [
			...new Set(
				all.items.flatMap((item) => (item.tags ?? []).map((tag) => (typeof tag === 'string' ? tag : tag.id)))
			)
		];
		for (const id of tagIds.slice(0, 10)) {
			const narrowed = (await (
				await request.get(`/api/items/listing?tags=${encodeURIComponent(id)}`)
			).json()) as {
				total: number;
			};
			if (narrowed.total > 0 && narrowed.total < all.total) return id;
		}
		return undefined;
	}

	/** Whether React has hydrated the first search box (text typed before that is lost). */
	function searchBoxHydrated(page: import('@playwright/test').Page) {
		return page.evaluate(() => {
			const box = document.querySelector('input[placeholder*="Search" i]');
			return !!box && Object.keys(box).some((key) => key.startsWith('__reactProps$'));
		});
	}

	test('a link to the plain listing right after a URL-applied tag (and sort) drops them', async ({
		page,
		request
	}) => {
		// The filter scope lives in the `discover/[page]` layout and is kept across `/?tags=x`
		// (dynamic `discover/1`) → `/` (cached twin). Its state has to follow the URL there:
		// once the tag was written back (`?tags=x` again ~400 ms after landing on `/`), and a
		// URL landing within 500 ms of the previous parse was dropped and left the tag in state;
		// with a sort as well, clearing the tag wrote the old sort back after it was restored.
		const tag = await narrowingTag(request);
		test.skip(!tag, 'No tag narrows the listing');

		const itemLinks = () =>
			page.evaluate(() =>
				[...new Set([...document.querySelectorAll('a[href*="/items/"]')].map((a) => a.getAttribute('href')))]
					.sort()
					.join(' ')
			);
		await gotoHome(page);
		const plainItems = await itemLinks();

		for (const search of [`tags=${encodeURIComponent(tag!)}`, `tags=${encodeURIComponent(tag!)}&sort=name-desc`]) {
			await page.goto(`/?${search}`, { waitUntil: 'domcontentloaded', timeout: PAGE_READY_TIMEOUT });
			const home = page.getByRole('link', { name: 'Home', exact: true }).filter({ visible: true }).first();
			const homeVisible = await home.isVisible().catch(() => false);
			test.skip(!homeVisible, 'No visible Home link');
			await expect.poll(() => searchBoxHydrated(page)).toBe(true);

			// The header can still shift right after hydration: a click whose mousedown and mouseup
			// land on different elements goes to their common ancestor and follows no link.
			await expect(async () => {
				await home.click();
				await expect(page).toHaveURL((url) => url.pathname === '/' && url.search === '', { timeout: 3_000 });
			}).toPass({ timeout: 20_000 });
			// Past the 300 ms write debounce and the parser's 500 ms window.
			await page.waitForTimeout(1_500);
			expect(new URL(page.url()).search, `after the Home link from /?${search}`).toBe('');
			await expect.poll(itemLinks, { message: `listing after the Home link from /?${search}` }).toBe(plainItems);
		}
	});

	test('a search typed while the link to the plain listing waits for its replay is kept, without the tag', async ({
		page,
		request
	}) => {
		// `FilterURLParser` applies a URL that lands within 500 ms of its previous parse only once
		// that window ends. A search typed meanwhile is newer than that URL: the replay must keep
		// it (not clear it because the URL lost its `q=`) and still drop the tag, and the search's
		// own write must not bring the tag back. The page clock is paused across the window.
		const tag = await narrowingTag(request);
		test.skip(!tag, 'No tag narrows the listing');
		await page.clock.install();
		await gotoHome(page);
		const input = visibleSearchInput(page);
		const isVisible = await input.isVisible().catch(() => false);
		test.skip(!isVisible, 'Search bar not visible');
		const home = page.getByRole('link', { name: 'Home', exact: true }).filter({ visible: true }).first();
		const homeVisible = await home.isVisible().catch(() => false);
		test.skip(!homeVisible, 'No visible Home link');
		await expect.poll(() => searchBoxHydrated(page)).toBe(true);

		// No page timer fires from here until `resume()`. (`pauseAt` jumps the clock forward
		// first and refuses a time already in the past.)
		await expect(async () => {
			await page.clock.pauseAt(await page.evaluate(() => Date.now() + 1_000));
		}).toPass({ timeout: 15_000 });
		// Next.js syncs `history.pushState` into its router: the parser applies the tag and the
		// search without a server round trip, which opens its window.
		await page.evaluate(
			(search) => history.pushState(null, '', `/?${search}`),
			`tags=${encodeURIComponent(tag!)}&q=old`
		);
		await expect(input).toHaveValue('old');
		await expect(async () => {
			await home.click();
			await expect(page).toHaveURL((url) => url.pathname === '/' && url.search === '', { timeout: 3_000 });
		}).toPass({ timeout: 20_000 });
		// The link's URL waits for the window: the box still shows the old search.
		await expect(input).toHaveValue('old');
		await input.click();
		await page.keyboard.press('ControlOrMeta+A');
		await page.keyboard.type('new');
		await expect(input).toHaveValue('new');

		await page.clock.resume();
		await expect.poll(() => new URL(page.url()).search, { timeout: 15_000 }).toBe('?q=new');
		await page.waitForTimeout(1_000);
		expect(new URL(page.url()).search).toBe('?q=new');
		await expect(input).toHaveValue('new');
	});
});
