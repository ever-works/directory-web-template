import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, it } from 'node:test';

import { clientCreateItemSchema } from '../../validations/client-item';

/**
 * Spec 066: `POST /api/client/items` accepts the plan picked on the submit wizard and when it is
 * paid for, and both item lists say whether payment is due. The route handlers import NextAuth and
 * the database and cannot be loaded under `tsx --test`, so their wiring is checked in the source.
 * Run with: `pnpm --filter @ever-works/web test:unit`
 */

const APP_ROOT = join(__dirname, '../../..');
const BASE_SUBMISSION = {
	name: 'Bench Tool',
	description: 'A tool used to check the submit flow on the bench.',
	source_url: 'https://example.com/bench-tool'
};

function source(file: string): string {
	return readFileSync(join(APP_ROOT, file), 'utf8');
}

describe('create submission request', () => {
	it('keeps the plan and the payment timing', () => {
		const result = clientCreateItemSchema.parse({
			...BASE_SUBMISSION,
			plan: 'premium',
			payment_flow: 'pay_at_start'
		});

		assert.equal(result.plan, 'premium');
		assert.equal(result.payment_flow, 'pay_at_start');
	});

	it('still accepts a submission sent without them', () => {
		const result = clientCreateItemSchema.parse(BASE_SUBMISSION);

		assert.equal(result.plan, undefined);
		assert.equal(result.payment_flow, undefined);
	});

	it('refuses a plan or a timing the site does not offer', () => {
		const unknownPlan = clientCreateItemSchema.safeParse({ ...BASE_SUBMISSION, plan: 'enterprise' });
		const unknownFlow = clientCreateItemSchema.safeParse({ ...BASE_SUBMISSION, payment_flow: 'instant' });

		assert.equal(unknownPlan.success, false);
		assert.equal(unknownFlow.success, false);
	});
});

describe('items API wiring', () => {
	it('records the plan of a new submission and returns its payment state', () => {
		const route = source('app/api/client/items/route.ts');

		assert.match(route, /recordSubmissionPayment\(\{[^}]*plan: createData\.plan,\s*flow: createData\.payment_flow/);
		assert.match(route, /\.\.\.\(payment \? \{ payment \} : \{\}\)/);
	});

	it('adds the payment state to the submitter list and the admin list', () => {
		const clientRoute = source('app/api/client/items/route.ts');
		const adminRoute = source('app/api/admin/items/route.ts');

		assert.match(clientRoute, /const items = await withSubmissionPayments\(result\.items\);/);
		assert.match(adminRoute, /const items = await withSubmissionPayments\(result\.items\);/);
		assert.match(adminRoute, /data: items,/);
	});
});
