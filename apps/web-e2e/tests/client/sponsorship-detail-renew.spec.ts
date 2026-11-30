import type { Page, Route } from '@playwright/test';
import { test, expect } from '../../fixtures';

/**
 * T-2971: Renew in the sponsorship detail modal renews the ad.
 *
 * On /client/sponsorships, Renew in the detail modal used to send the browser to `/sponsor` (the
 * new-sponsor form, on a path that is not locale-aware), so an expired ad was never renewed and
 * the owner had to submit a new ad that went through admin review again. The modal also offered
 * Renew for expired ads only. It now closes and opens the same RenewDialog the list uses, whose
 * confirm calls `POST /api/sponsor-ads/user/{id}/renew` and goes to the checkout it returns. It
 * shows Renew when the renew route allows it: an expired ad, or an active ad with no stored
 * subscription, never an active ad that already renews through its subscription (T-2960).
 *
 * Nothing is written and no payment provider is called: the list, the detail and the renew calls
 * are answered by page.route, and the checkout URL it returns is a stub page on the same origin.
 */
const NOW = Date.now();
const DAY = 24 * 60 * 60 * 1000;
const CHECKOUT_PATH = '/e2e-t2971-checkout';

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
		customerId: subscriptionId ? 'cus_e2e_t2971' : null,
		startDate: new Date(NOW - 3 * DAY).toISOString(),
		endDate: new Date(status === 'expired' ? NOW - DAY : NOW + 4 * DAY).toISOString(),
		createdAt: new Date(NOW - 10 * DAY).toISOString(),
		updatedAt: new Date(NOW - DAY).toISOString(),
		reviewedAt: null,
		rejectionReason: null,
		cancelReason: null
	};
}

const ADS = {
	expired: ad('t2971-expired', 'expired', 'sub_e2e_t2971_first'),
	activeUnpaid: ad('t2971-active-unpaid', 'active', null),
	activeSubscribed: ad('t2971-active-subscribed', 'active', 'sub_e2e_t2971_first')
};
const BY_ID = new Map(Object.values(ADS).map((listed) => [listed.id, listed]));

test.describe('Client: Renew in the sponsorship detail modal (/client/sponsorships)', () => {
	/** Ids `POST /api/sponsor-ads/user/{id}/renew` was called for. */
	let renewCalls: string[];
	/** Every main-frame URL the page navigated to. */
	let navigations: string[];

	test.beforeEach(async ({ clientPage }) => {
		renewCalls = [];
		navigations = [];
		clientPage.on('framenavigated', (frame) => {
			if (frame === clientPage.mainFrame()) navigations.push(frame.url());
		});

		await clientPage.route(
			(url) => url.pathname.startsWith('/api/sponsor-ads/user'),
			async (route: Route) => {
				const request = route.request();
				const { pathname, origin } = new URL(request.url());
				const [, id, action] = pathname.match(/^\/api\/sponsor-ads\/user(?:\/([^/]+))?(?:\/([^/]+))?$/) ?? [];

				if (!id && request.method() === 'GET') {
					const data = Object.values(ADS);
					return route.fulfill({
						status: 200,
						json: {
							success: true,
							data,
							pagination: {
								page: 1,
								limit: 10,
								total: data.length,
								totalPages: 1,
								hasNext: false,
								hasPrev: false
							}
						}
					});
				}
				const listed = id ? BY_ID.get(id) : undefined;
				if (listed && !action && request.method() === 'GET') {
					return route.fulfill({ status: 200, json: { success: true, data: listed } });
				}
				if (listed && action === 'renew' && request.method() === 'POST') {
					renewCalls.push(listed.id);
					return route.fulfill({
						status: 200,
						json: {
							success: true,
							data: {
								checkoutId: `cs_e2e_${listed.id}`,
								checkoutUrl: `${origin}${CHECKOUT_PATH}?sponsorAdId=${listed.id}`,
								provider: 'stripe'
							}
						}
					});
				}
				return route.fallback();
			}
		);
		await clientPage.route(
			(url) => url.pathname === CHECKOUT_PATH,
			(route) =>
				route.fulfill({
					status: 200,
					contentType: 'text/html',
					body: '<!doctype html><title>checkout stub</title>'
				})
		);

		await clientPage.goto('/client/sponsorships', { waitUntil: 'domcontentloaded' });
		expect(clientPage.url(), 'the client should not be bounced to signin').not.toMatch(/\/auth\/signin/);
	});

	const row = (page: Page, id: string) =>
		page.locator(`[data-testid="sponsorship-item"][data-sponsor-ad-id="${id}"]`);

	/** Opens the detail modal of `id` and waits until it shows that ad. */
	async function openDetails(page: Page, id: string) {
		await row(page, id).getByTestId('sponsorship-view-details').click();
		const modal = page.getByTestId('sponsorship-detail-modal');
		await expect(modal).toBeVisible();
		await expect(modal.getByText(`/${id}`, { exact: true })).toBeVisible();
		return modal;
	}

	test('Renew on an expired ad opens the renew dialog and its confirm renews that ad, never the new-sponsor form', async ({
		clientPage
	}) => {
		const modal = await openDetails(clientPage, ADS.expired.id);

		await modal.getByTestId('sponsorship-detail-renew').click();

		const renewDialog = clientPage.getByTestId('sponsorship-renew-dialog');
		await expect(renewDialog, 'Renew in the details should open the renew dialog').toBeVisible();
		await expect(modal, 'the detail modal should close').toHaveCount(0);
		expect(new URL(clientPage.url()).pathname).toMatch(/\/client\/sponsorships$/);

		await renewDialog.getByTestId('sponsorship-renew-confirm').click();

		await clientPage.waitForURL((url) => url.pathname === CHECKOUT_PATH);
		expect(new URL(clientPage.url()).searchParams.get('sponsorAdId')).toBe(ADS.expired.id);
		expect(renewCalls).toEqual([ADS.expired.id]);
		expect(
			navigations.filter((url) => /\/sponsor\/?$/.test(new URL(url).pathname)),
			'the page went to the new-sponsor form'
		).toEqual([]);
	});

	test('the details offer Renew for an active ad without a subscription, not for an active subscribed ad', async ({
		clientPage
	}) => {
		const unpaid = await openDetails(clientPage, ADS.activeUnpaid.id);
		await expect(unpaid.getByTestId('sponsorship-detail-renew')).toBeVisible();

		await clientPage.keyboard.press('Escape');
		await expect(unpaid).toHaveCount(0);

		const subscribed = await openDetails(clientPage, ADS.activeSubscribed.id);
		await expect(subscribed.getByTestId('sponsorship-detail-renew')).toHaveCount(0);
		expect(renewCalls).toEqual([]);
	});
});
