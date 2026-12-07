import { resolve } from 'path';
import { test, expect } from '@playwright/test';
import { ADMIN_STATE_FILE, CLIENT_STATE_FILE } from '../../helpers/test-data';

/**
 * The notification lists include the whole To day and refuse a date that is not a date (T-3049).
 *
 * The notification filters send `dateFrom` / `dateTo` from an `<input type="date">`, a day such as
 * `2026-11-30`. `GET /api/client/notifications` and `GET /api/admin/notifications` filtered with
 * `createdAt <= new Date(dateTo)`, which is that day's 00:00 UTC, so To = today, or From = To = one
 * day, hid everything created that day after midnight UTC. A value such as `?dateFrom=abc` became
 * an Invalid Date that threw when the query was sent, and the route answered 500. Both routes now
 * read a day-only `dateTo` up to the next day's 00:00 UTC and answer 400 to any value that is not
 * `YYYY-MM-DD` or an ISO 8601 date-time with a time zone.
 *
 * As the client user and the admin from global-setup.ts the spec sends bad dates to each list. As
 * the admin it then creates a notification for itself (`POST /api/admin/notifications`) and lists
 * From = To = the UTC day it was created on, which has to include it; the notification is deleted
 * at the end through the bulk route the inbox uses.
 */
const INVALID_DATE = /^Invalid date(From|To): use YYYY-MM-DD/;
const BAD_DATES = ['?dateFrom=abc', '?dateTo=2026-02-30'];

test.describe('API: notification lists filter by whole days and refuse bad dates', () => {
	test.use({ storageState: ADMIN_STATE_FILE });

	test('the client list answers 400, not 500, to a bad dateFrom or dateTo', async ({ playwright, baseURL }) => {
		const client = await playwright.request.newContext({
			baseURL,
			storageState: resolve(__dirname, '../..', CLIENT_STATE_FILE),
			timeout: 90_000
		});
		try {
			for (const search of BAD_DATES) {
				const response = await client.get(`/api/client/notifications${search}`);
				expect(response.status(), search).toBe(400);
				const body = await response.json();
				expect(body.success, search).toBe(false);
				expect(body.error, search).toMatch(INVALID_DATE);
			}
		} finally {
			await client.dispose();
		}
	});

	test('the admin list answers 400, not 500, to a bad dateFrom or dateTo', async ({ request }) => {
		for (const search of BAD_DATES) {
			const response = await request.get(`/api/admin/notifications${search}`);
			expect(response.status(), search).toBe(400);
			const body = await response.json();
			expect(body.success, search).toBe(false);
			expect(body.error, search).toMatch(INVALID_DATE);
		}
	});

	test('From = To = the day a notification was created lists it', async ({ request }) => {
		// A create, a list and a delete, each first request compiling in dev
		test.setTimeout(180_000);

		const session = await (await request.get('/api/auth/session')).json();
		const userId: string | undefined = session?.user?.id;
		expect(userId, 'the admin session has no user id').toBeTruthy();

		const marker = `e2e-t3049-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`;
		const created = await request.post('/api/admin/notifications', {
			data: { userId, type: 'system_alert', title: marker, message: 'Date filter fixture (T-3049)' }
		});
		expect(created.status(), 'POST /api/admin/notifications').toBe(200);
		const { notification } = (await created.json()) as { notification: { id: string; createdAt: string } };

		try {
			// The UTC day the row was written on, as the route reads a day-only value
			const day = new Date(notification.createdAt).toISOString().slice(0, 10);
			const response = await request.get(
				`/api/admin/notifications?dateFrom=${day}&dateTo=${day}&q=${encodeURIComponent(marker)}`
			);
			expect(response.status()).toBe(200);
			const body = (await response.json()) as { data: { notifications: { id: string }[] } };
			expect(body.data.notifications.map((n) => n.id)).toContain(notification.id);
		} finally {
			await request.post('/api/client/notifications/bulk', {
				data: { ids: [notification.id], action: 'delete' }
			});
		}
	});
});
