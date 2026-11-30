import type { Locator, Page } from '@playwright/test';
import { test, expect } from '../../fixtures';
import { ClientSubmitPage } from '../../page-objects/client/submit.page';
import { TEST_DATA } from '../../helpers/test-data';

/**
 * Step 2 of /submit used to open with a plan card outlined as selected (Standard, or Free when
 * only the free plan is offered) while the wizard held no plan, so "Next Step" stayed disabled
 * under a card that looked chosen. A card now shows as selected only once the visitor picks it.
 */

function planCard(page: Page, buttonName: RegExp): Locator {
	return page.locator('article', { has: page.getByRole('button', { name: buttonName }) });
}

async function hasSelectionOutline(card: Locator): Promise<boolean> {
	return card.evaluate((element) => getComputedStyle(element).boxShadow !== 'none');
}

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

test.describe('Submit: plan step selection', () => {
	test('no plan card looks selected until the visitor picks one', async ({ clientPage }) => {
		test.setTimeout(120_000);

		const submitPage = new ClientSubmitPage(clientPage);
		await submitPage.navigate();
		// Values typed before hydration are lost on a cold dev server.
		await clientPage.waitForLoadState('networkidle').catch(() => undefined);
		await submitPage.fillBasicInfo({
			name: TEST_DATA.generateItemName(),
			url: TEST_DATA.generateItemUrl(),
			description: 'Plan step shows no selection before a pick.'
		});
		await selectFirstCategoryIfShown(clientPage, submitPage);
		await expect(submitPage.nextStepButton).toBeEnabled({ timeout: 15_000 });
		await submitPage.nextStepButton.click();

		const freeCard = planCard(clientPage, /select free/i);
		await expect(freeCard).toBeVisible();
		await clientPage.waitForLoadState('networkidle').catch(() => undefined);

		await expect(submitPage.nextStepButton).toBeDisabled();
		const outlinedCards = [];
		for (const card of await planCard(clientPage, /select (free|standard|premium)/i).all()) {
			if (await hasSelectionOutline(card)) {
				outlinedCards.push(card);
			}
		}
		expect(outlinedCards, 'a card outlined as selected while the wizard holds no plan').toHaveLength(0);

		await submitPage.selectFreePlan();

		await expect(submitPage.nextStepButton).toBeEnabled();
		await expect.poll(() => hasSelectionOutline(freeCard)).toBe(true);
	});
});
