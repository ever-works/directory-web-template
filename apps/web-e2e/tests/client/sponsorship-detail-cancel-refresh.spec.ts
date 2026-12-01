import type { Locator, Page, Route } from '@playwright/test';
import { test, expect } from '../../fixtures';

/**
 * T-2993: the sponsorship detail modal shows the ad's current status after a cancel.
 *
 * On /client/sponsorships, the detail modal reads the ad from its own React Query cache entry,
 * `['sponsor-ad-detail', id]`, which stays fresh for 2 minutes. A cancel (from the modal, or from
 * the list's CancelDialog) refreshed only the list, so reopening the ad's details within 2 minutes
 * still showed it as active and offered Cancel again, which then failed with a 400 from the
 * cancel route. The list kept the old status too: `serverClient` answered the refetch from its
 * own five-minute GET cache. Every refresh after a change now clears that cache and refreshes
 * the list and the cached details.
 *
 * Nothing is written: the list, the detail and the cancel calls are answered by page.route from
 * an in-memory copy of the ads, and a cancel flips that copy to `cancelled` with a reason.
 *
 * The last two tests hold the detail response back after the cancel: an invalidated detail kept the
 * old ad while it was refetched, so a modal reopened before the refetch returned showed it as active
 * and offered Cancel (and its confirmation stayed up once the current ad arrived, so a second
 * cancel went out and failed with a 400). The detail is now reset, so the modal waits for the
 * current ad.
 */
const NOW = Date.now();
const DAY = 24 * 60 * 60 * 1000;
const CANCEL_REASON = 'Cancelled by the owner (e2e T-2993)';

type Ad = ReturnType<typeof ad>;

function ad(id: string) {
	return {
		id,
		userId: 'e2e-client',
		itemSlug: id,
		itemName: id,
		status: 'active',
		interval: 'weekly',
		amount: 1000,
		currency: 'usd',
		paymentProvider: 'stripe',
		subscriptionId: `sub_e2e_${id}`,
		customerId: 'cus_e2e_t2993',
		startDate: new Date(NOW - 3 * DAY).toISOString(),
		endDate: new Date(NOW + 4 * DAY).toISOString(),
		createdAt: new Date(NOW - 10 * DAY).toISOString(),
		updatedAt: new Date(NOW - DAY).toISOString(),
		reviewedAt: null,
		rejectionReason: null,
		cancelReason: null as string | null
	};
}

const IDS = {
	fromModal: 't2993-cancel-from-modal',
	fromList: 't2993-cancel-from-list',
	slowFromModal: 't2993-slow-from-modal',
	slowFromList: 't2993-slow-from-list'
};

test.describe('Client: the sponsorship details after a cancel (/client/sponsorships)', () => {
	/** The ads the stubbed API serves, keyed by id; a cancel changes them. */
	let ads: Map<string, Ad>;
	/** Ids `POST /api/sponsor-ads/user/{id}/cancel` was called for, in order. */
	let cancelCalls: string[];
	/** While set, every detail GET waits for it before it is answered. */
	let detailGate: Promise<void> | null;
	let openDetailGate: () => void;

	test.beforeEach(async ({ clientPage }) => {
		ads = new Map(Object.values(IDS).map((id) => [id, ad(id)]));
		cancelCalls = [];
		detailGate = null;
		openDetailGate = () => undefined;

		await clientPage.route(
			(url) => url.pathname.startsWith('/api/sponsor-ads/user'),
			async (route: Route) => {
				const request = route.request();
				const { pathname } = new URL(request.url());
				const [, id, action] = pathname.match(/^\/api\/sponsor-ads\/user(?:\/([^/]+))?(?:\/([^/]+))?$/) ?? [];

				if (!id && request.method() === 'GET') {
					const data = [...ads.values()];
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
				const listed = id ? ads.get(id) : undefined;
				if (listed && !action && request.method() === 'GET') {
					if (detailGate) await detailGate;
					return route.fulfill({ status: 200, json: { success: true, data: ads.get(listed.id) } });
				}
				if (listed && action === 'cancel' && request.method() === 'POST') {
					cancelCalls.push(listed.id);
					// What the cancel route answers for an ad that is already cancelled.
					if (listed.status === 'cancelled') {
						return route.fulfill({
							status: 400,
							json: { success: false, error: 'Cannot cancel sponsor ad with current status' }
						});
					}
					ads.set(listed.id, { ...listed, status: 'cancelled', cancelReason: CANCEL_REASON });
					return route.fulfill({ status: 200, json: { success: true, message: 'Sponsor ad cancelled' } });
				}
				return route.fallback();
			}
		);

		await clientPage.goto('/client/sponsorships', { waitUntil: 'domcontentloaded' });
		expect(clientPage.url(), 'the client should not be bounced to signin').not.toMatch(/\/auth\/signin/);
	});

	const row = (page: Page, id: string) =>
		page.locator(`[data-testid="sponsorship-item"][data-sponsor-ad-id="${id}"]`);

	/** The list's own Cancel button on the row of `id`. */
	const rowCancel = (page: Page, id: string) => row(page, id).getByRole('button', { name: 'Cancel', exact: true });

	/** Opens the detail modal of `id` and waits until it shows that ad. */
	async function openDetails(page: Page, id: string) {
		await row(page, id).getByTestId('sponsorship-view-details').click();
		const modal = page.getByTestId('sponsorship-detail-modal');
		await expect(modal).toBeVisible();
		await expect(modal.getByText(`/${id}`, { exact: true })).toBeVisible();
		return modal;
	}

	const cancelButton = (scope: Locator) => scope.getByRole('button', { name: 'Cancel Sponsorship', exact: true });

	test('after a cancel in the modal, the reopened details show the ad as cancelled and offer no Cancel', async ({
		clientPage
	}) => {
		const modal = await openDetails(clientPage, IDS.fromModal);
		await cancelButton(modal).click();
		await modal.getByRole('button', { name: 'Yes, Cancel', exact: true }).click();
		await expect(modal, 'the detail modal should close after the cancel').toHaveCount(0);
		expect(cancelCalls).toEqual([IDS.fromModal]);
		await expect(rowCancel(clientPage, IDS.fromModal), 'the list still offers Cancel').toHaveCount(0);

		const reopened = await openDetails(clientPage, IDS.fromModal);
		await expect(
			reopened.getByText(CANCEL_REASON, { exact: true }),
			'the details still show the ad as active'
		).toBeVisible();
		await expect(cancelButton(reopened), 'the details still offer Cancel').toHaveCount(0);
		await expect(reopened.getByRole('button', { name: 'Close', exact: true })).toBeVisible();
		expect(cancelCalls, 'the cancel route was called again').toEqual([IDS.fromModal]);
	});

	test('after a cancel from the list, the details seen before it show the ad as cancelled and offer no Cancel', async ({
		clientPage
	}) => {
		const before = await openDetails(clientPage, IDS.fromList);
		await expect(cancelButton(before), 'an active ad should offer Cancel').toBeVisible();
		await clientPage.keyboard.press('Escape');
		await expect(before).toHaveCount(0);

		await rowCancel(clientPage, IDS.fromList).click();
		const cancelDialog = clientPage.getByRole('dialog');
		await cancelDialog.getByRole('button', { name: 'Yes, Cancel', exact: true }).click();
		await expect(cancelDialog, 'the cancel dialog should close after the cancel').toHaveCount(0);
		expect(cancelCalls).toEqual([IDS.fromList]);
		await expect(rowCancel(clientPage, IDS.fromList), 'the list still offers Cancel').toHaveCount(0);

		const reopened = await openDetails(clientPage, IDS.fromList);
		await expect(
			reopened.getByText(CANCEL_REASON, { exact: true }),
			'the details still show the ad as active'
		).toBeVisible();
		await expect(cancelButton(reopened), 'the details still offer Cancel').toHaveCount(0);
		expect(cancelCalls, 'the cancel route was called again').toEqual([IDS.fromList]);
	});

	/** Holds every detail GET until the returned function is called. */
	function holdDetails(): () => void {
		detailGate = new Promise<void>((resolve) => {
			openDetailGate = resolve;
		});
		return () => {
			detailGate = null;
			openDetailGate();
		};
	}

	/** Reopens the details of a cancelled ad while its detail GET is held back, then lets it through. */
	async function reopenWhileDetailsAreHeld(page: Page, id: string, release: () => void) {
		await row(page, id).getByTestId('sponsorship-view-details').click();
		const modal = page.getByTestId('sponsorship-detail-modal');
		await expect(modal).toBeVisible();
		await expect(
			cancelButton(modal),
			'the reopened details show the ad as it was before the cancel while it is fetched again'
		).toHaveCount(0);
		release();
		await expect(
			modal.getByText(CANCEL_REASON, { exact: true }),
			'the details still show the ad as active'
		).toBeVisible();
		await expect(cancelButton(modal), 'the details still offer Cancel').toHaveCount(0);
		await expect(modal.getByRole('button', { name: 'Yes, Cancel', exact: true })).toHaveCount(0);
	}

	test('after a cancel in the modal, details reopened before they are fetched again do not show the old ad', async ({
		clientPage
	}) => {
		const id = IDS.slowFromModal;
		const modal = await openDetails(clientPage, id);
		const release = holdDetails();
		await cancelButton(modal).click();
		await modal.getByRole('button', { name: 'Yes, Cancel', exact: true }).click();
		await expect(modal, 'the detail modal should close after the cancel').toHaveCount(0);
		await expect(rowCancel(clientPage, id), 'the list still offers Cancel').toHaveCount(0);

		await reopenWhileDetailsAreHeld(clientPage, id, release);
		expect(cancelCalls, 'the cancel route was called again').toEqual([id]);
	});

	test('after a cancel from the list, details reopened before they are fetched again do not show the old ad', async ({
		clientPage
	}) => {
		const id = IDS.slowFromList;
		const before = await openDetails(clientPage, id);
		await expect(cancelButton(before), 'an active ad should offer Cancel').toBeVisible();
		await clientPage.keyboard.press('Escape');
		await expect(before).toHaveCount(0);

		await rowCancel(clientPage, id).click();
		const cancelDialog = clientPage.getByRole('dialog');
		await cancelDialog.getByRole('button', { name: 'Yes, Cancel', exact: true }).click();
		await expect(cancelDialog, 'the cancel dialog should close after the cancel').toHaveCount(0);
		await expect(rowCancel(clientPage, id), 'the list still offers Cancel').toHaveCount(0);

		await reopenWhileDetailsAreHeld(clientPage, id, holdDetails());
		expect(cancelCalls, 'the cancel route was called again').toEqual([id]);
	});
});
