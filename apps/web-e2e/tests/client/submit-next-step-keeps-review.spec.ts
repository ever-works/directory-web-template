import type { Page } from '@playwright/test';
import { test, expect } from '../../fixtures';
import { ClientSubmitPage } from '../../page-objects/client/submit.page';
import { TEST_DATA } from '../../helpers/test-data';

/**
 * "Next Step" and "Submit Product" sat in the same slot of the wizard navigation. React reused the
 * clicked <button> and turned it into type="submit" during the click, so the browser submitted the
 * form from the plan step: the visitor never saw the review step, and a pay-now submitter was sent
 * to checkout (spec 066) without it.
 */

async function selectFirstCategoryIfShown(page: Page, submitPage: ClientSubmitPage) {
	const shown = await submitPage.categoriesButton
		.waitFor({ state: 'visible', timeout: 15_000 })
		.then(() => true)
		.catch(() => false);
	if (!shown) {
		return;
	}
	await submitPage.categoriesButton.click();
	await page.getByRole('option').first().click();
	await page.keyboard.press('Escape');
}

test.describe('Submit: the review step', () => {
	test('"Next Step" on the plan step opens the review without submitting', async ({ clientPage }) => {
		test.setTimeout(180_000);
		const submitPage = new ClientSubmitPage(clientPage);
		await submitPage.navigate();
		// Values typed before hydration are lost on a cold dev server.
		await clientPage.waitForLoadState('networkidle').catch(() => undefined);
		await submitPage.fillBasicInfo({
			name: TEST_DATA.generateItemName(),
			url: `${TEST_DATA.generateItemUrl()}/review`,
			description: 'The review step must wait for an explicit submit.'
		});
		await selectFirstCategoryIfShown(clientPage, submitPage);
		await expect(submitPage.nextStepButton).toBeEnabled({ timeout: 15_000 });
		await submitPage.nextStepButton.click();
		await submitPage.selectFreePlan();
		await expect(submitPage.nextStepButton).toBeEnabled();

		const submissions: string[] = [];
		clientPage.on('request', (request) => {
			const isSubmission = request.method() === 'POST' && request.url().includes('/api/client/items');
			if (isSubmission) {
				submissions.push(request.url());
			}
		});
		await submitPage.nextStepButton.click();

		await expect(submitPage.submitButton).toBeVisible();
		await clientPage.waitForTimeout(3_000);
		expect(submissions, 'no submission before "Submit Product" is clicked').toHaveLength(0);
		await expect(clientPage).toHaveURL(/\/submit(\?|$)/);
		await expect(submitPage.submitButton).toBeEnabled();
	});
});
