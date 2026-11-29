import type { APIRequestContext, Page } from '@playwright/test';
import { test, expect } from '../../fixtures';
import { ClientSubmitPage } from '../../page-objects/client/submit.page';
import { TEST_DATA } from '../../helpers/test-data';

// Item reads and writes go through the git content checkout, which is slow when it is large.
const CONTENT_TIMEOUT = 120_000;

/**
 * Spec 064: a Standard or Premium submission is paid for now (before the review) or later (once
 * approved), through the plan checkout of /pricing. The submitter's payment state comes back
 * with the submission and in their list; admins see it in the items list.
 */

interface SubmissionPayment {
	plan: string;
	flow: string;
	status: string;
}

interface SubmittedItem {
	id: string;
	slug: string;
	name: string;
	payment?: SubmissionPayment;
}

async function submit(
	request: APIRequestContext,
	fields: Record<string, string>
): Promise<SubmittedItem & { payment?: SubmissionPayment }> {
	const response = await request.post('/api/client/items', {
		data: {
			name: TEST_DATA.generateItemName(),
			description: 'Submitted by the submission payment timing spec.',
			source_url: `${TEST_DATA.generateItemUrl()}/${Math.random().toString(36).slice(2, 8)}`,
			...fields
		},
		timeout: CONTENT_TIMEOUT
	});
	expect(response.status(), await response.text()).toBe(201);
	const body = (await response.json()) as { item: SubmittedItem; payment?: SubmissionPayment };
	return { ...body.item, payment: body.payment };
}

async function listedPayment(request: APIRequestContext, slug: string): Promise<SubmissionPayment | undefined> {
	const response = await request.get('/api/client/items?limit=100&sortBy=submitted_at&sortOrder=desc', {
		timeout: CONTENT_TIMEOUT
	});
	expect(response.ok()).toBe(true);
	const body = (await response.json()) as { items: SubmittedItem[] };
	const item = body.items.find((listed) => listed.slug === slug);
	expect(item, `submission ${slug} in the list`).toBeDefined();
	return item?.payment;
}

async function paidPlansShown(page: Page): Promise<boolean> {
	return page
		.getByRole('button', { name: /select standard/i })
		.waitFor({ state: 'visible', timeout: 15_000 })
		.then(() => true)
		.catch(() => false);
}

test.describe('Submission payment timing', () => {
	test('pay now is due at once, pay later after approval, free asks nothing', async ({ clientPage, adminPage }) => {
		test.setTimeout(600_000);
		const client = clientPage.request;

		const payNow = await submit(client, { plan: 'standard', payment_flow: 'pay_at_start' });
		expect(payNow.payment).toEqual({ plan: 'standard', flow: 'pay_at_start', status: 'due' });
		expect(await listedPayment(client, payNow.slug)).toEqual(payNow.payment);

		const payLater = await submit(client, { plan: 'premium', payment_flow: 'pay_at_end' });
		expect(payLater.payment).toEqual({ plan: 'premium', flow: 'pay_at_end', status: 'after_approval' });

		const free = await submit(client, { plan: 'free' });
		const unchanged = await submit(client, {});
		expect(free.payment).toBeUndefined();
		expect(unchanged.payment).toBeUndefined();
		expect(await listedPayment(client, free.slug)).toBeUndefined();

		const review = await adminPage.request.post(`/api/admin/items/${payLater.id}/review`, {
			data: { status: 'approved' },
			timeout: CONTENT_TIMEOUT
		});
		expect(review.ok(), await review.text()).toBe(true);
		expect(await listedPayment(client, payLater.slug)).toEqual({
			plan: 'premium',
			flow: 'pay_at_end',
			status: 'due'
		});

		const adminList = await adminPage.request.get(`/api/admin/items?search=${encodeURIComponent(payNow.name)}`, {
			timeout: CONTENT_TIMEOUT
		});
		expect(adminList.ok()).toBe(true);
		const adminBody = (await adminList.json()) as { data: SubmittedItem[] };
		const adminItem = adminBody.data.find((item) => item.slug === payNow.slug);
		expect(adminItem?.payment?.status).toBe('due');
	});

	test('the wizard sends a pay-now submitter to the plan checkout', async ({ clientPage }) => {
		test.setTimeout(240_000);
		const submitPage = new ClientSubmitPage(clientPage);
		await submitPage.navigate();
		// Values typed before hydration are lost on a cold dev server.
		await clientPage.waitForLoadState('networkidle').catch(() => undefined);
		await submitPage.fillBasicInfo({
			name: TEST_DATA.generateItemName(),
			url: `${TEST_DATA.generateItemUrl()}/wizard`,
			description: 'Submitted with Standard and pay now.'
		});
		const categoriesShown = await submitPage.categoriesButton
			.waitFor({ state: 'visible', timeout: 15_000 })
			.then(() => true)
			.catch(() => false);
		if (categoriesShown) {
			await submitPage.categoriesButton.click();
			await clientPage.getByRole('option').first().click();
			await clientPage.keyboard.press('Escape');
		}
		await expect(submitPage.nextStepButton).toBeEnabled({ timeout: 15_000 });
		await submitPage.nextStepButton.click();

		test.skip(!(await paidPlansShown(clientPage)), 'This site shows only the free plan');

		const standardCard = clientPage.locator('article', {
			has: clientPage.getByRole('button', { name: /select standard/i })
		});
		await standardCard.getByRole('button', { name: /pay now/i }).click();
		await expect(standardCard.getByRole('button', { name: /pay now/i })).toHaveAttribute('aria-pressed', 'true');
		await expect(clientPage).toHaveURL(/\/submit(\?|$)/);
		await standardCard.getByRole('button', { name: /select standard/i }).click();
		await submitPage.nextStepButton.click();

		await expect(clientPage.getByText('Payment processed immediately. Priority review queue.')).toBeVisible();
		await submitPage.submitButton.click();

		await expect(clientPage).toHaveURL(/\/pricing\?plan=standard&flow=pay_at_start/, { timeout: 60_000 });
		// The pricing page opens on "Pay now", so the Standard card starts the checkout.
		const pricingStandard = clientPage.locator('article').nth(1);
		await expect(pricingStandard.getByRole('button', { name: /^pay now$/i })).toHaveAttribute(
			'aria-pressed',
			'true'
		);
	});
});
