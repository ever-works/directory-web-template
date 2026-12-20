import { expect, type APIRequestContext } from '@playwright/test';

const API = '/api/admin/featured-items';
/** An item that does not exist, so featuring it changes no order. */
const NO_ITEM = 'e2e-no-item';

/**
 * Drops the cached listing pages. A cached page can show an older popularity order than the API for a
 * while, for example the one from the build, before the first views (docs/features/popularity-order.md).
 * A test that compares the two calls this first. Every change an admin makes to a featured item drops
 * these pages, so this updates one, always the same: the API has no delete that removes the row.
 */
export async function refreshListings(admin: APIRequestContext): Promise<void> {
	// Again when a test running at the same time creates the row first.
	await expect(async () => {
		// Its order puts it on the first page of the list.
		const list = await admin.get(`${API}?limit=100`);
		expect(list.status()).toBe(200);
		let row = (await list.json()).data.find((item: { itemSlug: string }) => item.itemSlug === NO_ITEM);
		if (!row) {
			const data = { itemSlug: NO_ITEM, itemName: NO_ITEM, featuredOrder: 1000 };
			const created = await admin.post(API, { data });
			expect(created.status(), await created.text()).toBe(200);
			row = (await created.json()).data;
		}
		expect((await admin.put(`${API}/${row.id}`, { data: { isActive: false } })).status()).toBe(200);
	}).toPass({ timeout: 30_000 });
}
