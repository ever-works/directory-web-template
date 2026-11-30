import { test, expect, type Page } from '@playwright/test';
import { ClientSubmitPage } from '../../page-objects/client/submit.page';
import { registerClient } from '../../helpers/credentials-callback';
import { TEST_DATA } from '../../helpers/test-data';

/**
 * A signed-out visitor fills step 1 of /submit and clicks a plan on step 2,
 * which opens the sign-in dialog. Signing in there used to land them on
 * /client/dashboard with everything they typed gone. They now come back to
 * the plan step with their draft and the plan they clicked.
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

test.describe('Submit: signing in from the plan step', () => {
	test('brings the visitor back to the plan step with their draft and the plan applied', async ({ browser }) => {
		test.setTimeout(240_000);

		const email = TEST_DATA.generateClientEmail();
		await registerClient(browser, email);

		const context = await browser.newContext();
		try {
			const page = await context.newPage();
			const submitPage = new ClientSubmitPage(page);
			const itemName = TEST_DATA.generateItemName();

			await submitPage.navigate();
			// Values typed before hydration are lost on a cold dev server.
			await page.waitForLoadState('networkidle').catch(() => undefined);
			await submitPage.fillBasicInfo({
				name: itemName,
				url: TEST_DATA.generateItemUrl(),
				description: 'Draft kept through sign-in from the plan step.'
			});
			await selectFirstCategoryIfShown(page, submitPage);
			await expect(submitPage.nextStepButton).toBeEnabled({ timeout: 15_000 });
			await submitPage.nextStepButton.click();

			await submitPage.selectFreePlan();

			const dialog = page.getByRole('dialog');
			await expect(dialog).toBeVisible();
			await dialog.locator('input[type="email"]').fill(email);
			await dialog.locator('input[type="password"]').fill(TEST_DATA.CLIENT_PASSWORD);

			const signInNavigation = page.waitForEvent('framenavigated', {
				predicate: (frame) => frame === page.mainFrame(),
				timeout: 120_000
			});
			await dialog.locator('input[type="password"]').press('Enter');
			await signInNavigation;
			await page.waitForLoadState('domcontentloaded');

			await expect(page).toHaveURL(/\/submit(\?|$)/);
			await expect(submitPage.nextStepButton).toBeEnabled({ timeout: 30_000 });
			await submitPage.nextStepButton.click();
			await expect(page.getByText(itemName)).toBeVisible();
		} finally {
			await context.close();
		}
	});
});
