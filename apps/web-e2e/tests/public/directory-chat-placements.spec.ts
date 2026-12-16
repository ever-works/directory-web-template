import { test, expect, type BrowserContext, type Page, type Route } from '@playwright/test';
import { aiChatOverrideAvailable, enableAiChatOverride } from '../../helpers/ai-chat';

async function configure(context: BrowserContext, value: string) {
	await enableAiChatOverride(context);
	await context.addCookies([
		{
			name: 'ai-chat-test-position',
			value,
			url: process.env.BASE_URL ?? 'http://localhost:3000'
		}
	]);
}

async function replyWithTool(route: Route, toolName: string, input: object, output: unknown) {
	const chunks = [
		{ type: 'start', messageId: 'reply' },
		{ type: 'tool-input-available', toolCallId: 'call', toolName, input },
		{ type: 'tool-output-available', toolCallId: 'call', output },
		{ type: 'finish' }
	];
	await route.fulfill({
		contentType: 'text/event-stream',
		headers: { 'x-vercel-ai-ui-message-stream': 'v1' },
		body: chunks.map((chunk) => 'data: ' + JSON.stringify(chunk) + '\n\n').join('') + 'data: [DONE]\n\n'
	});
}

async function openSearch(page: Page) {
	await page.locator('[data-testid="directory-search"]:visible').click();
	return page.getByRole('combobox', { name: 'Search', exact: true });
}

test('header searches directory items and supports keyboard navigation without a provider', async ({ page }) => {
	await page.route('**/api/items/listing?**', (route) =>
		route.fulfill({
			json: { items: [{ slug: 'clockify', name: 'Clockify' }], total: 1, page: 1, perPage: 12 }
		})
	);
	await page.goto('/', { waitUntil: 'domcontentloaded' });
	const search = await openSearch(page);
	await expect(search).toBeVisible();
	await search.fill('clock');
	await expect(page.getByRole('option', { name: 'Clockify' })).toBeVisible();
	await search.press('Escape');
	await expect(search).toBeHidden();
	await page.keyboard.press('ControlOrMeta+k');
	await expect(search).toBeFocused();
	await search.press('ArrowDown');
	await expect(search).toHaveAttribute('aria-activedescendant', /-\d+$/);
});

test.describe('chat placement overrides on the development fixture', () => {
	test.beforeEach(() => {
		test.skip(!aiChatOverrideAvailable(), 'Requires the local chat mock and test overrides.');
	});

	test('disabled chat leaves search and directory commands available', async ({ context, page }) => {
		await configure(context, 'disabled');
		await page.goto('/', { waitUntil: 'domcontentloaded' });
		const input = await openSearch(page);
		await expect(input).toBeVisible();
		await expect(page.getByRole('option', { name: /chat|canvas/i })).toHaveCount(0);
		await expect(page.getByTestId('ai-chat-launcher')).toHaveCount(0);
		await page.goto('/chat/canvas', { waitUntil: 'domcontentloaded' });
		await expect(page.getByTestId('chat-canvas')).toHaveCount(0);
	});

	for (const side of ['left', 'right']) {
		test('sidebar-' + side + ' reserves space and collapses on phones', async ({ page, context }) => {
			await configure(context, 'sidebar-' + side);
			await page.setViewportSize({ width: 1440, height: 900 });
			await page.goto('/', { waitUntil: 'domcontentloaded' });
			const rail = page.getByTestId('chat-rail');
			await expect(rail).toBeVisible();
			const rect = await rail.boundingBox();
			expect(side === 'left' ? rect!.x : 1440 - rect!.x - rect!.width).toBeLessThan(20);
			const content = await page.locator('#main-content > div').first().boundingBox();
			expect(content!.width + rect!.width).toBeLessThanOrEqual(1440);
			await page.setViewportSize({ width: 390, height: 844 });
			await expect(rail).toBeHidden();
			await expect(page.getByTestId('ai-chat-launcher')).toBeVisible();
			await expect(page.locator('[data-testid="directory-search"]:visible')).toBeVisible();
		});

		test('floating-' + side + ' opens a dismissible dialog on the chosen side', async ({ page, context }) => {
			await configure(context, 'floating-' + side);
			await page.goto('/', { waitUntil: 'domcontentloaded' });
			const launcher = page.getByTestId('ai-chat-launcher');
			await expect(launcher).toBeVisible();
			const bounds = await launcher.boundingBox();
			const width = page.viewportSize()!.width;
			expect(side === 'left' ? bounds!.x : width - bounds!.x - bounds!.width).toBeLessThan(50);
			// Development overlays occupy both lower corners. Keep the actual button hit test.
			await page.addStyleTag({ content: 'nextjs-portal, .tsqd-parent-container { display: none !important }' });
			await launcher.click();
			await expect(page.getByRole('dialog')).toBeVisible();
			await page.keyboard.press('Escape');
			await expect(page.getByRole('dialog')).toBeHidden();
		});
	}

	for (const mode of ['page', 'canvas']) {
		test(mode + ' opens from the header and retains a draft across views', async ({ context, page }) => {
			await configure(context, mode);
			await page.goto('/', { waitUntil: 'domcontentloaded' });
			await page.locator('[data-testid="directory-open-chat"]:visible').click();
			await expect(page.getByTestId('chat-' + mode)).toBeVisible();
			await expect(page.getByTestId('ai-chat-launcher')).toHaveCount(0);
			await page.locator('#main-content textarea:visible').fill('Compare two tools');
			await page
				.locator('#main-content a[href$="' + (mode === 'page' ? '/chat/canvas' : '/chat') + '"]')
				.first()
				.click();
			await expect(page.getByTestId(mode === 'page' ? 'chat-canvas' : 'chat-page')).toBeVisible();
			await expect(page.locator('#main-content textarea:visible')).toHaveValue('Compare two tools');
		});
	}

	test('the pricing provider preserves the active chat and unsent draft', async ({ context, page }) => {
		await configure(context, 'page');
		await page.setViewportSize({ width: 1440, height: 900 });
		await page.route('**/api/chat', async (route) =>
			replyWithTool(route, 'searchItems', { query: 'Clockify' }, [{ name: 'Clockify', slug: 'clockify' }])
		);
		await page.goto('/chat', { waitUntil: 'domcontentloaded' });
		const input = page.locator('#main-content textarea:visible');
		await input.fill('Find Clockify');
		await input.press('Enter');
		await expect(page.getByText('Find Clockify', { exact: true })).toBeVisible();
		await input.fill('Compare two tools');
		await page.locator('header a[href$="/pricing"]:visible').first().click();
		await expect(page).toHaveURL(/\/pricing\/?$/);
		await page.goBack();
		await expect(input).toHaveValue('Compare two tools');
		await expect(page.getByText('Find Clockify', { exact: true })).toBeVisible();
	});

	test('Ask transfers a draft without sending, then renders a tool result in the canvas', async ({
		page,
		context
	}) => {
		await configure(context, 'canvas');
		let calls = 0;
		await page.route('**/api/chat', async (route) => {
			calls++;
			await replyWithTool(route, 'searchItems', { query: 'Clockify' }, [{ name: 'Clockify', slug: 'clockify' }]);
		});
		await page.goto('/', { waitUntil: 'domcontentloaded' });
		const input = await openSearch(page);
		await input.fill('Find time trackers');
		await page.getByRole('option', { name: /Ask.*Find time trackers/ }).click();
		const composer = page.locator('#main-content textarea:visible');
		await expect(composer).toHaveValue('Find time trackers');
		expect(calls).toBe(0);
		await composer.press('Enter');
		await expect(page.getByRole('link', { name: 'Clockify', exact: true })).toHaveAttribute(
			'href',
			/\/chat\/canvas\/items\/clockify$/
		);
		expect(calls).toBe(1);
	});

	test('a detail tool opens the real item page and mobile visitors can return to chat', async ({ context, page }) => {
		await configure(context, 'canvas');
		await page.setViewportSize({ width: 390, height: 844 });
		await page.goto('/chat/canvas', { waitUntil: 'domcontentloaded' });
		const data = await (await page.request.get('/api/items/listing?lang=en')).json();
		test.skip(!data.items?.length, 'This directory needs one public item for page previews.');
		const { slug, name } = data.items[0];
		await page.route('**/api/chat', (route) => replyWithTool(route, 'getItemDetails', { slug }, { slug, name }));
		const composer = page.locator('#main-content textarea:visible');
		await composer.fill('Open the first item');
		await composer.press('Enter');
		await expect(page.getByRole('link', { name: 'Open item page' })).toHaveAttribute('href', '/items/' + slug);
		// The real directory page can include uncached content and optional data reads.
		await expect(page.getByRole('heading', { name, exact: true }).first()).toBeVisible({ timeout: 55_000 });
		await page.getByRole('button', { name: 'Ask anything', exact: true }).click();
		await expect(composer).toBeVisible();
		await expect(page.getByText('Open the first item', { exact: true })).toBeVisible();
	});
});

// Use the public content fixture with aiChat.connection=work-si or custom,
// position=canvas, endpoint=/api/work-si/ask and no native provider key.
test('public visitor connection sends only questions and opens safe results', async ({ context, page }) => {
	test.skip(process.env.E2E_PUBLIC_CHAT_FIXTURE !== 'true', 'Requires the public visitor fixture.');
	await context.addCookies([
		{ name: 'private-test', value: 'never-send', url: process.env.BASE_URL ?? 'http://localhost:3000' }
	]);
	const bodies: unknown[] = [];
	const headers: Record<string, string>[] = [];
	await page.route('**/api/work-si/ask', async (route) => {
		const request = route.request();
		bodies.push(request.postDataJSON());
		headers.push(await request.allHeaders());
		await route.fulfill({
			json:
				bodies.length === 1
					? {
							answer: 'Two ways to track project hours',
							cursor: 'turn-two',
							canvas: {
								type: 'list',
								title: 'Time tracking options',
								items: [
									{ title: 'Clockify', path: '/item/clockify' },
									{ title: 'Paper timesheets', description: 'Keep a written log' }
								]
							}
						}
					: { answer: 'Opening Clockify', canvas: { type: 'page', path: '/item/clockify' } }
		});
	});
	await page.goto('/chat/canvas', { waitUntil: 'domcontentloaded', timeout: 180_000 });
	const composer = page.locator('#main-content textarea:visible');
	await expect(composer).toBeVisible({ timeout: 60_000 });
	expect(bodies).toHaveLength(0);
	await composer.fill('Find time trackers');
	await composer.press('Enter');
	await expect(page.getByRole('heading', { name: 'Time tracking options' })).toBeVisible();
	await expect(page.getByText('Two ways to track project hours')).toBeVisible();
	await expect(page.getByRole('link', { name: 'Clockify', exact: true })).toHaveAttribute(
		'href',
		'/chat/canvas/items/clockify'
	);
	await expect(page.getByRole('heading', { name: 'Paper timesheets' })).toBeVisible();
	await expect(page.getByRole('link', { name: /Paper timesheets/ })).toHaveCount(0);
	await composer.fill('Open it');
	await composer.press('Enter');
	await expect(page.getByRole('link', { name: 'Open item page' })).toHaveAttribute('href', '/items/clockify', {
		timeout: 60_000
	});
	await expect(page.getByRole('heading', { name: 'Clockify', exact: true }).first()).toBeVisible({ timeout: 60_000 });
	await expect(page.getByText('Two ways to track project hours')).toBeVisible();
	expect(bodies).toEqual([
		{ question: 'Find time trackers', locale: 'en' },
		{ question: 'Open it', locale: 'en', cursor: 'turn-two' }
	]);
	for (const request of headers) {
		expect(request.cookie).toBeUndefined();
		expect(request.authorization).toBeUndefined();
		expect(request.referer).toBeUndefined();
	}
	const native = await page.request.post('/api/chat', { data: { messages: [{ role: 'user', content: 'Test' }] } });
	expect(native.status()).toBe(404);
	expect((await page.request.post('/api/chat', { data: {} })).status()).toBe(404);
});
