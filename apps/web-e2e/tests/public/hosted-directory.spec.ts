import { test, expect } from '@playwright/test';

test('hosted releases bind local citations and retire old cursors', async ({ page }, testInfo) => {
	test.skip(process.env['E2E_HOSTED_CHAT_FIXTURE'] !== 'true', 'Requires the hosted visitor fixture.');
	const first = '07fa2e34-a3a1-4f89-875e-4e8f22984309';
	let release = first;
	let revoked = false;
	let replay = false;
	const ids = new Set<string>();
	let previousId: string | undefined;
	const source = {
		slug: 'clockify',
		title: 'Clockify',
		path: '/item/clockify',
		digest: '28a6cebf69281ee299980dff4f3855fe848e22bd1d711b75993ba7a40841428c',
		description: 'Track hours across projects and review team timesheets.'
	};
	const requests: unknown[] = [];
	await page.route(/^https:\/\//, (route) => route.abort());
	await page.route('https://fixture.example/api/work-si/**', async (route) => {
		const request = route.request();
		const headers = {
			'access-control-allow-origin': new URL(page.url()).origin,
			'access-control-allow-methods': 'GET, POST, OPTIONS',
			'access-control-allow-headers': 'content-type',
			'cache-control': 'no-store'
		};
		if (request.method() === 'OPTIONS') return route.fulfill({ status: 204, headers });
		const sent = await request.allHeaders();
		for (const header of ['cookie', 'authorization', 'referer']) expect(sent[header]).toBeUndefined();
		const url = new URL(request.url());
		if (url.pathname === '/api/work-si/manifest') {
			expect(request.method()).toBe('GET');
			const id = url.searchParams.get('request_id') ?? '';
			expect(id).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
			expect(url.search).toBe('?request_id=' + id);
			expect(ids.has(id)).toBe(false);
			ids.add(id);
			if (revoked) return route.fulfill({ status: 404, headers });
			if (!replay) previousId = id;
			return route.fulfill({
				headers,
				json: {
					request_id: previousId,
					origin: new URL(page.url()).origin,
					work_si_release: release,
					sources: [source]
				}
			});
		}
		expect(request.url()).toBe('https://fixture.example/api/work-si/ask');
		requests.push(request.postDataJSON());
		return route.fulfill({
			headers,
			json: {
				answer:
					release === first
						? 'Try Clockify to record time by project and review team timesheets.'
						: 'The directory has been updated.',
				work_si_release: release,
				cursor: 'resume',
				claims: [{ source: source.slug, path: source.path, digest: source.digest }],
				canvas: {
					type: 'list',
					title: 'Injected label',
					items: [{ path: source.path }, { path: '//outside.example' }]
				}
			}
		});
	});
	await page.setViewportSize({ width: 1440, height: 900 });
	await page.goto('/chat/canvas', { waitUntil: 'domcontentloaded' });
	const composer = page.locator('#main-content textarea:visible');
	const ask = async (value: string) => {
		await composer.fill(value);
		await composer.press('Enter');
	};
	const citation = page.locator('#main-content [role="article"] ol a');
	await ask('How can my team track project hours?');
	await expect(citation).toHaveText('Clockify');
	await expect(citation).toHaveAttribute('href', '/items/clockify');
	await expect(page.getByText('Injected label')).toHaveCount(0);
	await expect(
		page.getByText('Track hours across projects and review team timesheets.', { exact: true }).first()
	).toBeVisible();
	const canvas = page.getByTestId('chat-canvas');
	const style = 'nextjs-portal, .tsqd-parent-container { display: none !important }';
	await canvas.screenshot({ path: testInfo.outputPath('hosted.png'), style });
	await page.setViewportSize({ width: 390, height: 844 });
	const back = page.getByRole('button', { name: 'Ask anything', exact: true });
	if (await back.isVisible()) await back.click();
	await expect(citation).toBeVisible();
	expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(390);
	await canvas.screenshot({ path: testInfo.outputPath('hosted-mobile.png'), style });
	await page.setViewportSize({ width: 1440, height: 900 });
	release = 'b6f3a5a9-4269-40d3-bc42-715b2cfd115f';
	await ask('What changed?');
	await expect(page.getByText('The directory has been updated.')).toBeVisible();
	await expect(page.getByText('Try Clockify to record time by project and review team timesheets.')).toHaveCount(0);
	expect(requests).toEqual([
		{ question: 'How can my team track project hours?', locale: 'en' },
		{ question: 'What changed?', locale: 'en' }
	]);
	revoked = true;
	await ask('One more thing');
	await expect(citation).toHaveCount(0);
	await expect(page.getByText('The directory has been updated.')).toHaveCount(0);
	expect(requests).toHaveLength(2);

	revoked = false;
	release = first;
	await ask('Check project hours');
	await expect(citation).toHaveText('Clockify');
	// ChatMemory survives surface changes. Fresh history stays visible, retired answers must not return.
	await canvas.locator('a[href$="/chat"]').first().click();
	const chat = page.getByTestId('chat-page');
	await expect(chat.getByText('Try Clockify to record time by project and review team timesheets.')).toBeVisible();
	release = 'b6f3a5a9-4269-40d3-bc42-715b2cfd115f';
	await chat.locator('a[href$="/chat/canvas"]').first().click();
	await expect(canvas.locator('textarea')).toBeVisible();
	await expect(citation).toHaveCount(0);
	await expect(page.getByText('Try Clockify to record time by project and review team timesheets.')).toHaveCount(0);
	expect(requests).toHaveLength(3);
	await ask('Check again');
	await expect(page.getByText('The directory has been updated.')).toBeVisible();
	expect(requests.at(-1)).toEqual({ question: 'Check again', locale: 'en' });

	replay = true;
	await ask('Check the same release');
	await expect(page.getByText('The directory has been updated.')).toHaveCount(0);
	await expect(citation).toHaveCount(0);
	expect(requests).toHaveLength(4);
	replay = false;
	await ask('Try once more');
	await expect(page.getByText('The directory has been updated.')).toBeVisible();
	expect(requests.at(-1)).toEqual({ question: 'Try once more', locale: 'en' });
});
