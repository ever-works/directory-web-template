import { randomUUID } from 'node:crypto';
import { expect, type APIRequestContext } from '@playwright/test';

/**
 * Drops the cached listing pages. A cached page can show an older popularity order than the API for a
 * while, for example the one from the build, before the first views (docs/features/popularity-order.md).
 * A test that compares the two calls this first. `admin` features an item that does not exist and takes
 * it back: every change of the featured items drops these pages, and this one changes no order.
 */
export async function refreshListings(admin: APIRequestContext): Promise<void> {
	const itemSlug = `e2e-no-item-${randomUUID()}`;
	const created = await admin.post('/api/admin/featured-items', { data: { itemSlug, itemName: itemSlug } });
	expect(created.status(), await created.text()).toBe(200);
	const { id } = (await created.json()).data;
	expect((await admin.delete(`/api/admin/featured-items/${id}`)).status()).toBe(200);
}
