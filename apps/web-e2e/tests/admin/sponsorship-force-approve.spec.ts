import postgres from 'postgres';
import type { Response } from '@playwright/test';
import { test, expect } from '../../fixtures';
import { TEST_DATA } from '../../helpers/test-data';
import { AdminSponsorshipsPage } from '../../page-objects/admin/sponsorships.page';

/**
 * "Approve" on an unpaid sponsorship opens the "force approve" dialog (spec 009 AC-9).
 *
 * `POST /api/admin/sponsor-ads/[id]/approve` answers 400 `PAYMENT_NOT_RECEIVED` for a
 * `pending_payment` row. The page compared the client's error text (`HTTP 400: PAYMENT_NOT_RECEIVED`)
 * with the bare code, so the dialog never opened and an admin could not approve the sponsorship;
 * the request was also sent twice, as the query client retried the refused mutation.
 *
 * The spec writes one `pending_payment` row straight into the database (no payment provider in CI).
 * Its slug names no item, so no public sponsor slot ever shows it, even once active. It is deleted
 * at the end.
 */

type ApproveCall = { status: number; body: { code?: string; success?: boolean } | null };

test.describe('Admin: approving an unpaid sponsorship', () => {
	test.skip(!process.env.DATABASE_URL, 'DATABASE_URL is needed to write a sponsor_ads row');

	let sql: postgres.Sql | null = null;
	let createdId: string | null = null;

	test.afterAll(async () => {
		if (!sql) return;
		if (createdId) await sql`DELETE FROM sponsor_ads WHERE id = ${createdId}`;
		await sql.end({ timeout: 5 });
		sql = null;
	});

	test('"Approve" opens the force approve dialog once, and "Approve Anyway" activates it', async ({ adminPage }) => {
		test.slow();
		sql = postgres(process.env.DATABASE_URL!, { max: 1, idle_timeout: 5, connect_timeout: 15, prepare: false });
		const sponsorships = new AdminSponsorshipsPage(adminPage);

		// The admin's first page load creates the default tenant when there is none yet.
		await sponsorships.navigate();
		await sponsorships.waitForPageReady();

		const [tenant] = await sql<{ id: string }[]>`
			SELECT id FROM tenant WHERE status = 'active' ORDER BY created_at ASC LIMIT 1
		`;
		const [owner] = await sql<{ id: string }[]>`
			SELECT id FROM users WHERE lower(email) = lower(${TEST_DATA.ADMIN_EMAIL}) LIMIT 1
		`;
		expect(tenant?.id, 'an active tenant').toBeTruthy();
		expect(owner?.id, 'the seeded admin user').toBeTruthy();

		const suffix = `${Date.now()}-${Math.random().toString(36).slice(2, 6)}`;
		const slug = `e2e-force-approve-${suffix}`;
		createdId = `e2e-force-approve-${suffix}`;
		await sql`
			INSERT INTO sponsor_ads
				(id, user_id, item_slug, status, interval, amount, currency, tenant_id, payment_provider, created_at, updated_at)
			VALUES
				(${createdId}, ${owner.id}, ${slug}, 'pending_payment', 'weekly', 1, 'usd', ${tenant.id}, 'stripe', now(), now())
		`;

		const approveCalls: ApproveCall[] = [];
		const onResponse = async (response: Response) => {
			if (!response.url().includes(`/api/admin/sponsor-ads/${createdId}/approve`)) return;
			approveCalls.push({
				status: response.status(),
				body: await response.json().catch(() => null)
			});
		};
		adminPage.on('response', onResponse);

		await adminPage.reload();
		await sponsorships.waitForPageReady();
		// A plain text field labelled "Search by item name...", not a `searchbox` (the page object's
		// `searchInput` finds nothing here); it filters on the item slug.
		await adminPage.getByRole('textbox', { name: /search by item name/i }).fill(slug);
		const row = adminPage
			.locator('div')
			.filter({ hasText: `/${slug}` })
			.filter({ has: adminPage.getByRole('button', { name: 'Approve', exact: true }) })
			.last();
		await row.getByRole('button', { name: 'Approve', exact: true }).click({ timeout: 60_000 });

		const dialog = sponsorships.forceApproveModal;
		await expect(dialog, 'the force approve dialog').toBeVisible({ timeout: 15_000 });
		// A retried request would arrive about a second after the first one.
		await adminPage.waitForTimeout(2_500);
		expect(approveCalls, 'one refused approve request, with its code').toEqual([
			{ status: 400, body: expect.objectContaining({ code: 'PAYMENT_NOT_RECEIVED' }) }
		]);

		await dialog.getByRole('button', { name: 'Approve Anyway' }).click();
		await expect(adminPage.getByText('Sponsor ad approved and activated')).toBeVisible({ timeout: 30_000 });
		await expect(dialog).toBeHidden();
		expect(approveCalls.at(-1)?.status, 'the forced approval').toBe(200);

		const [stored] = await sql<{ status: string }[]>`SELECT status FROM sponsor_ads WHERE id = ${createdId}`;
		expect(stored?.status).toBe('active');
		adminPage.off('response', onResponse);
	});
});
