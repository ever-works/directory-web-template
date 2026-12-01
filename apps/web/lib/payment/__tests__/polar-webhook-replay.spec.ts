import assert from 'node:assert/strict';
import { createHmac } from 'node:crypto';
import Module from 'node:module';
import { beforeEach, describe, it } from 'node:test';

/**
 * Run with: `pnpm --filter @ever-works/web test:unit`
 *
 * T-3032. The Polar provider recorded a delivery's webhook-id during the signature checks, before
 * any handler ran, and refused that id for 660 s. When a handler failed, the route answered 400 and
 * Polar redelivered the event with the same webhook-id, but every redelivery in those 11 minutes
 * (a manual one from the dashboard too) was refused as a replay attack, so fulfilment waited at
 * least 11 minutes. `polar-sponsor-ad-webhook.ts` even throws "...; retry later" on purpose so
 * that Polar delivers the event again.
 *
 * Now a webhook-id is done only after its handler succeeded: a failed handler releases it, a
 * delivery still in flight refuses a parallel one, and a done id is still refused.
 *
 * These tests run the real route handler and the real `PolarProvider` (with the real signature
 * and timestamp checks of `@polar-sh/sdk`), and send it deliveries signed the way Polar signs them.
 * Only `next/server`, `next/headers`, `@/lib/auth`, the DB queries the provider imports and the
 * event router are replaced; the fake router stands for the handlers. The module graph is CommonJS
 * under `tsx --test`, so intercepting `Module._load` is enough.
 */
type PolarProviderInstance = object;
type PolarProviderClass = new (config: Record<string, unknown>) => PolarProviderInstance;
type Route = (event: string, data: unknown) => Promise<void>;

/** A test-only signing secret, not a real one. */
const WEBHOOK_SECRET = 'polar-webhook-secret-for-tests';

/** A Polar `customer.updated` event; the replay guard is keyed on webhook-id, so any event type would do. */
const BODY = JSON.stringify({
	type: 'customer.updated',
	timestamp: '2026-12-01T00:00:00Z',
	data: {
		id: 'cus_test_t3032',
		created_at: '2026-11-01T00:00:00Z',
		modified_at: null,
		metadata: {},
		external_id: null,
		email: 'buyer@example.com',
		email_verified: true,
		name: 'Buyer',
		billing_address: null,
		tax_id: null,
		organization_id: 'org_test',
		deleted_at: null,
		avatar_url: 'https://example.com/avatar.png'
	}
});

type Delivery = { body: string; headers: Record<string, string> };

/** One delivery signed the way Polar signs it (Standard Webhooks: HMAC-SHA256 of `id.timestamp.body`). */
function signedDelivery(webhookId: string, body = BODY, secret = WEBHOOK_SECRET): Delivery {
	const timestamp = String(Math.floor(Date.now() / 1000));
	const signature = createHmac('sha256', Buffer.from(secret, 'utf8'))
		.update(`${webhookId}.${timestamp}.${body}`)
		.digest('base64');
	return {
		body,
		headers: {
			'content-type': 'application/json',
			'webhook-id': webhookId,
			'webhook-timestamp': timestamp,
			'webhook-signature': `v1,${signature}`
		}
	};
}

const state = {
	provider: null as PolarProviderInstance | null,
	headers: new Headers(),
	/** The event type of every event that reached the router. */
	routed: [] as string[],
	route: (async () => undefined) as Route
};

class StubNextResponse extends Response {
	static json(body: unknown, init?: ResponseInit) {
		return new StubNextResponse(JSON.stringify(body), {
			...init,
			headers: { 'content-type': 'application/json' }
		});
	}
}

const noDatabase = () => {
	throw new Error('the webhook replay guard must not touch the database');
};

const stubs: Record<string, unknown> = {
	'server-only': {},
	'next/server': { NextResponse: StubNextResponse, NextRequest: Request },
	'next/headers': { headers: async () => state.headers },
	'@/lib/auth': {
		getOrCreatePolarProvider: () => {
			assert.ok(state.provider, 'no provider for this test');
			return state.provider;
		}
	},
	'@/lib/db/queries': { getUserPaymentAccountByProvider: noDatabase, setupUserPaymentAccount: noDatabase },
	// The route's `./utils` (it validates the payload shape) imports the email config at load time.
	'@/lib/config/config-service': { coreConfig: {}, emailConfig: {} },
	'@/lib/config/server-config': { getEmailConfig: noDatabase },
	'@/lib/payment/services/payment-email.service': {
		formatAmount: noDatabase,
		getPlanName: noDatabase,
		getBillingPeriod: noDatabase
	},
	'./router': {
		routeWebhookEvent: async (event: string, data: unknown) => {
			state.routed.push(event);
			await state.route(event, data);
		}
	}
};

const loader = Module as unknown as {
	_load: (request: string, parent?: { filename?: string }, ...rest: unknown[]) => unknown;
};
const originalLoad = loader._load;
loader._load = function (this: unknown, request: string, parent?: { filename?: string }, ...rest: unknown[]) {
	if (Object.prototype.hasOwnProperty.call(stubs, request)) return stubs[request];
	return originalLoad.call(this, request, parent, ...rest);
};
const { PolarProvider } = require('../lib/providers/polar-provider') as { PolarProvider: PolarProviderClass };
const webhookRoute = require('../../../app/api/polar/webhook/route') as {
	POST: (request: Request) => Promise<Response>;
};
loader._load = originalLoad;

/** Sends one delivery to the real route and answers its HTTP status. */
async function send(delivery: Delivery): Promise<number> {
	state.headers = new Headers(delivery.headers);
	const request = new Request('http://localhost:3000/api/polar/webhook', {
		method: 'POST',
		headers: delivery.headers,
		body: delivery.body
	});
	const response = await webhookRoute.POST(request);
	return response.status;
}

function deferred() {
	let resolve!: () => void;
	const promise = new Promise<void>((res) => {
		resolve = res;
	});
	return { promise, resolve };
}

/** Waits until the router has seen `count` events, so a delivery is known to be in its handler. */
async function routedCount(count: number): Promise<void> {
	for (let turn = 0; turn < 200 && state.routed.length < count; turn++) {
		await new Promise((resolve) => setImmediate(resolve));
	}
	assert.equal(state.routed.length, count, 'the delivery never reached its handler');
}

describe('Polar webhook replay guard (T-3032)', () => {
	beforeEach(() => {
		// A fresh provider per test, so no webhook-id is remembered from another test.
		state.provider = new PolarProvider({
			apiKey: 'polar_test_api_key',
			webhookSecret: WEBHOOK_SECRET,
			options: { organizationId: 'org_test', appUrl: 'http://localhost:3000' }
		});
		state.headers = new Headers();
		state.routed = [];
		state.route = async () => undefined;
	});

	it('processes the same signed delivery on the second send when its handler failed once', async () => {
		let failures = 1;
		state.route = async () => {
			if (failures-- > 0) throw new Error('database unavailable; retry later');
		};
		const delivery = signedDelivery('msg_t3032_failed_once');

		assert.equal(await send(delivery), 400, 'a failed handler must not be acknowledged');
		assert.equal(await send(delivery), 200, 'the redelivery after a failed handler was refused');
		assert.deepEqual(state.routed, ['customer.updated', 'customer.updated']);
	});

	it('still refuses a repeat of a delivery whose handler succeeded', async () => {
		const delivery = signedDelivery('msg_t3032_done');

		assert.equal(await send(delivery), 200);
		assert.equal(await send(delivery), 400, 'a repeat of a processed delivery was accepted');
		assert.equal(state.routed.length, 1, 'a processed delivery reached its handler twice');
	});

	it('refuses a parallel repeat while the first delivery is still in its handler', async () => {
		const handler = deferred();
		state.route = () => handler.promise;
		const delivery = signedDelivery('msg_t3032_parallel');

		const first = send(delivery);
		await routedCount(1);
		assert.equal(await send(delivery), 400, 'a parallel repeat was accepted while the first was in flight');
		assert.equal(state.routed.length, 1, 'a parallel repeat reached its handler');

		handler.resolve();
		assert.equal(await first, 200);
		// The refused repeat did not free the id: once the first succeeded, the id is done.
		assert.equal(await send(delivery), 400, 'a repeat after the first succeeded was accepted');
		assert.equal(state.routed.length, 1);
	});

	it('keeps refusing a parallel repeat while the first handler runs past the 660 s TTL', async () => {
		const handler = deferred();
		state.route = async () => {
			if (state.routed.length === 1) {
				await handler.promise;
				throw new Error('database unavailable; retry later');
			}
		};
		const realNow = Date.now;
		const realRandom = Math.random;
		try {
			const first = send(signedDelivery('msg_t3032_slow'));
			await routedCount(1);

			// 11 minutes later the first handler is still running; Polar's retry is signed at that time.
			const later = realNow() + 661_000;
			Date.now = () => later;
			Math.random = () => 0; // the expired-entry cleanup runs on this check
			assert.equal(
				await send(signedDelivery('msg_t3032_slow')),
				400,
				'a retry ran while the first delivery was still in its handler'
			);
			assert.equal(state.routed.length, 1, 'a retry reached its handler while the first was in flight');
			Math.random = realRandom;

			// The first handler fails: it releases its own entry, and the next retry runs.
			handler.resolve();
			assert.equal(await first, 400);
			assert.equal(await send(signedDelivery('msg_t3032_slow')), 200, 'the retry after the failure was refused');
			assert.equal(state.routed.length, 2);
		} finally {
			Date.now = realNow;
			Math.random = realRandom;
		}
	});

	it('refuses a forged delivery with a known webhook-id without blocking the genuine one', async () => {
		const forged = signedDelivery('msg_t3032_forged', BODY, 'not-the-webhook-secret');
		const genuine = signedDelivery('msg_t3032_forged');

		assert.equal(await send(forged), 400, 'a delivery with a wrong signature was accepted');
		assert.equal(state.routed.length, 0, 'a forged delivery reached its handler');
		assert.equal(await send(genuine), 200, 'a forged delivery used up the webhook-id');
		assert.deepEqual(state.routed, ['customer.updated']);
	});
});
