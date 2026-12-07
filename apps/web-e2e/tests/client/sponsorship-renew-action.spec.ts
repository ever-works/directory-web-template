import type { Route } from '@playwright/test';
import { test, expect } from '../../fixtures';

/**
 * T-2960: the client sponsorships list offers Renew only when the renew route allows it.
 *
 * An active sponsor ad already renews through its own subscription. The list used to offer Renew
 * on every active ad, and `POST /api/sponsor-ads/user/{id}/renew` accepted it, so the owner paid
 * for a second subscription while the first kept billing. The route now refuses an active ad that
 * stores a subscription (409), and the list hides Renew on it. An expired ad, and an active ad
 * with no stored subscription (approved by an admin without payment), keep Renew.
 *
 * Nothing is written and no payment provider is called: `GET /api/sponsor-ads/user` is answered by
 * page.route with three ads, and Renew is never clicked.
 */
const NOW = Date.now();
const DAY = 24 * 60 * 60 * 1000;

function ad(id: string, status: string, subscriptionId: string | null) {
	return {
		id,
		userId: 'e2e-client',
		itemSlug: id,
		itemName: id,
		status,
		interval: 'weekly',
		amount: 1000,
		currency: 'usd',
		paymentProvider: 'stripe',
		subscriptionId,
		customerId: subscriptionId ? 'cus_e2e_t2960' : null,
		startDate: new Date(NOW - 3 * DAY).toISOString(),
		endDate: new Date(status === 'expired' ? NOW - DAY : NOW + 4 * DAY).toISOString(),
		createdAt: new Date(NOW - 10 * DAY).toISOString(),
		updatedAt: new Date(NOW - DAY).toISOString()
	};
}

const ADS = {
	activeSubscribed: ad('t2960-active-subscribed', 'active', 'sub_e2e_t2960_first'),
	activeUnpaid: ad('t2960-active-unpaid', 'active', null),
	expired: ad('t2960-expired', 'expired', 'sub_e2e_t2960_first')
};

async function answerList(route: Route) {
	if (route.request().method() !== 'GET') return route.fallback();
	const data = Object.values(ADS);
	await route.fulfill({
		status: 200,
		json: {
			success: true,
			data,
			pagination: { page: 1, limit: 10, total: data.length, totalPages: 1, hasNext: false, hasPrev: false }
		}
	});
}

test.describe('Client: sponsorship Renew action (/client/sponsorships)', () => {
	test('Renew is offered for an expired ad and an active ad without a subscription, not for an active subscribed ad', async ({
		clientPage
	}) => {
		await clientPage.route((url) => url.pathname === '/api/sponsor-ads/user', answerList);

		await clientPage.goto('/client/sponsorships', { waitUntil: 'domcontentloaded' });
		expect(clientPage.url(), 'the client should not be bounced to signin').not.toMatch(/\/auth\/signin/);

		const row = (id: string) => clientPage.locator(`[data-testid="sponsorship-item"][data-sponsor-ad-id="${id}"]`);

		for (const listed of Object.values(ADS)) {
			await expect(row(listed.id), `${listed.id} is listed`).toBeVisible();
		}

		await expect(row(ADS.expired.id).getByTestId('sponsorship-renew')).toBeVisible();
		await expect(row(ADS.activeUnpaid.id).getByTestId('sponsorship-renew')).toBeVisible();
		await expect(row(ADS.activeSubscribed.id).getByTestId('sponsorship-renew')).toHaveCount(0);
	});
});
