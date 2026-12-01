import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, it } from 'node:test';

import { WebhookEventType as PolarWebhookEventType } from '@polar-sh/sdk/models/components/webhookeventtype.js';

/**
 * T-3033. The Polar setup guide (`docs/payment/polar.md`, "Step 4: Configure Webhooks") is the list
 * an operator selects in the Polar dashboard. It named `payment.succeeded`, `subscription.cancelled`,
 * `refund.created` and other names the route never reads, and left out `order.paid` and
 * `subscription.revoked`: a site set up from it never received a paid sponsor-ad renewal (so the ad
 * was never extended) nor the end of a sponsor-ad subscription (so the ad was never ended).
 *
 * The list is checked against the code that reads the events: the names `router.ts` routes as they
 * come from Polar, and the names the provider's event map (`mapWebhookEventType` in
 * `polar-provider.ts`) turns into an event type the router has a handler for. Those handlers load the
 * database and the Polar SDK and cannot be loaded under `tsx --test`, so their sources are read.
 * Run with: `pnpm --filter @ever-works/web test:unit`
 */

const APP_ROOT = join(__dirname, '../../..');
const REPO_ROOT = join(APP_ROOT, '../..');

function read(file: string): string {
	return readFileSync(file, 'utf8').replace(/\r\n/g, '\n');
}

const GUIDE = read(join(REPO_ROOT, 'docs/payment/polar.md'));
const ROUTER = read(join(APP_ROOT, 'app/api/polar/webhook/router.ts'));
const PROVIDER = read(join(APP_ROOT, 'lib/payment/lib/providers/polar-provider.ts'));
const PAYMENT_TYPES = read(join(APP_ROOT, 'lib/payment/types/payment-types.ts'));

/** The events the guide tells the operator to select: the `- ✅ \`name\`` lines of its webhook step. */
function guideEvents(): string[] {
	const start = GUIDE.indexOf('### Step 4: Configure Webhooks');
	assert.ok(start >= 0, 'the guide has its webhook step');
	const end = GUIDE.indexOf('\n## ', start);
	const step = GUIDE.slice(start, end < 0 ? undefined : end);
	return [...step.matchAll(/^- ✅ `([^`]+)`/gm)].map((match) => match[1]);
}

/** The Polar event names the webhook route acts on, read from the router and the provider's map. */
function routedEvents(): Set<string> {
	const routedByName = [...ROUTER.matchAll(/^const POLAR_[A-Z_]+ = '([a-z_.]+)';$/gm)].map((match) => match[1]);
	assert.ok(routedByName.length > 0, 'the router routes Polar names');

	const handlerMap = ROUTER.slice(ROUTER.indexOf('const eventHandlers'));
	const handledKeys = [...handlerMap.matchAll(/\[WebhookEventType\.([A-Z_]+)\]: handle/g)].map((match) => match[1]);
	assert.ok(handledKeys.length > 0, 'the router has a handler map');

	const enumBody = PAYMENT_TYPES.slice(PAYMENT_TYPES.indexOf('export enum WebhookEventType'));
	const handledTypes = new Set(
		handledKeys.map((key) => {
			const value = new RegExp(`\\b${key} = '([a-z_]+)'`).exec(enumBody)?.[1];
			assert.ok(value, `WebhookEventType.${key} has a value`);
			return value;
		})
	);

	const mapBody = PROVIDER.slice(PROVIDER.indexOf('private mapWebhookEventType'));
	const eventMap = mapBody.slice(0, mapBody.indexOf('};'));
	const mapped = [...eventMap.matchAll(/'([a-z_.]+)': '([a-z_]+)'/g)]
		.filter((match) => handledTypes.has(match[2]))
		.map((match) => match[1]);
	assert.ok(mapped.length > 0, 'the provider maps Polar names to handled event types');

	return new Set([...routedByName, ...mapped]);
}

/** The webhook events Polar sends, as the SDK the app ships lists them. */
const POLAR_EVENTS = new Set<string>(Object.values(PolarWebhookEventType));

describe('Polar setup guide: webhook events to select', () => {
	it('names order.paid, subscription.revoked and subscription.canceled', () => {
		const events = guideEvents();
		for (const event of ['order.paid', 'subscription.revoked', 'subscription.canceled']) {
			assert.ok(events.includes(event), `the guide lists ${event}`);
		}
	});

	it('names only events the webhook route acts on, spelled as Polar sends them', () => {
		const routed = routedEvents();
		for (const event of guideEvents()) {
			assert.ok(POLAR_EVENTS.has(event), `${event} is a Polar webhook event`);
			assert.ok(routed.has(event), `${event} is read by the webhook route`);
		}
	});

	it('names every Polar event the webhook route acts on', () => {
		const events = new Set(guideEvents());
		const missing = [...routedEvents()].filter((event) => POLAR_EVENTS.has(event) && !events.has(event));
		assert.deepEqual(missing, []);
	});
});
