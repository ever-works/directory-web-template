import assert from 'node:assert/strict';
import Module from 'node:module';
import { after, before, beforeEach, describe, it } from 'node:test';

import { resetRateLimit } from '../utils/rate-limit';

/**
 * Run with: `pnpm --filter @ever-works/web test:unit`
 *
 * `POST /api/extract` takes a URL and calls the platform's `extract-item-details` endpoint with the
 * site's `PLATFORM_API_SECRET_TOKEN`, so every call spends the site owner's platform quota. It had
 * no session check and no rate limit, and its schema (`z.string().url()`) accepted any scheme, so
 * anyone could loop it without a cookie and have the platform fetcher asked for `file:///etc/passwd`.
 * It now accepts only `http:` and `https:` URLs, caps `existingCategories` (200 names of at most 100
 * characters) and throttles every call that reaches the platform: per user when `auth()` returns a
 * session, else per client IP (`x-real-ip`, then the first `x-forwarded-for` hop), 10 per minute
 * anonymous and 30 signed in by default, answered with 429 and `Retry-After` in seconds (T-3047).
 * Signing in stays optional: the submit form can be filled in before sign-in.
 *
 * The real route module and the real in-memory `ratelimit()` are loaded with `next/server` and
 * `@/lib/auth` replaced; `globalThis.fetch` is replaced by a stub that records each platform call
 * and answers as the platform does. The module graph is CommonJS under `tsx --test`, so
 * intercepting `Module._load` is enough.
 */
type Handler = (request: Request) => Promise<Response>;
type Session = { user: { id: string } } | null;

const PLATFORM_API_URL = 'https://platform.example.test/api/';
const PLATFORM_ENDPOINT = 'https://platform.example.test/api/extract-item-details';
const PLATFORM_TOKEN = 'test-platform-token';
const EXTRACTED = { success: true, data: { name: 'Example Tool', description: 'An example tool.' } };

let session: Session = null;

class StubNextResponse extends Response {
	static json(body: unknown, init?: ResponseInit) {
		const headers = new Headers(init?.headers);
		headers.set('content-type', 'application/json');
		return new StubNextResponse(JSON.stringify(body), { ...init, headers });
	}
}

const stubs: Record<string, unknown> = {
	'server-only': {},
	'next/server': { NextResponse: StubNextResponse, NextRequest: Request },
	'@/lib/auth': { auth: async () => session }
};

const loader = Module as unknown as { _load: (request: string, ...rest: unknown[]) => unknown };
const originalLoad = loader._load;
loader._load = function (this: unknown, request: string, ...rest: unknown[]) {
	if (Object.prototype.hasOwnProperty.call(stubs, request)) return stubs[request];
	return originalLoad.call(this, request, ...rest);
};
const extractRoute = require('../../app/api/extract/route') as { POST: Handler };
loader._load = originalLoad;

/** Every call the route made to the platform, in order. */
let platformCalls: { url: string; init: RequestInit }[] = [];

const ENV_KEYS = [
	'PLATFORM_API_URL',
	'PLATFORM_API_SECRET_TOKEN',
	'EXTRACT_RATE_LIMIT_ANON',
	'EXTRACT_RATE_LIMIT_AUTH'
] as const;
const savedEnv: Partial<Record<(typeof ENV_KEYS)[number], string | undefined>> = {};
let originalFetch: typeof fetch;

/** Rate-limit keys a test used, cleared before the next test. */
const usedKeys = new Set<string>();

function post(body: unknown, headers: Record<string, string> = {}) {
	return extractRoute.POST(
		new Request('http://localhost/api/extract', {
			method: 'POST',
			headers: { 'content-type': 'application/json', ...headers },
			body: JSON.stringify(body)
		})
	);
}

/** An anonymous call from `ip`, sent as the first hop of `x-forwarded-for` behind a proxy. */
function postFromIp(ip: string, body: unknown = { url: 'https://example.com/tool' }) {
	usedKeys.add(`extract:ip:${ip}`);
	return post(body, { 'x-forwarded-for': `${ip}, 10.0.0.1` });
}

before(() => {
	for (const key of ENV_KEYS) savedEnv[key] = process.env[key];
	originalFetch = globalThis.fetch;
	globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
		platformCalls.push({ url: String(input), init: init ?? {} });
		return new Response(JSON.stringify(EXTRACTED), {
			status: 200,
			headers: { 'content-type': 'application/json' }
		});
	}) as typeof fetch;
});

after(() => {
	globalThis.fetch = originalFetch;
	for (const key of ENV_KEYS) {
		if (savedEnv[key] === undefined) delete process.env[key];
		else process.env[key] = savedEnv[key];
	}
	for (const key of usedKeys) resetRateLimit(key);
});

beforeEach(() => {
	process.env.PLATFORM_API_URL = PLATFORM_API_URL;
	process.env.PLATFORM_API_SECRET_TOKEN = PLATFORM_TOKEN;
	delete process.env.EXTRACT_RATE_LIMIT_ANON;
	delete process.env.EXTRACT_RATE_LIMIT_AUTH;
	session = null;
	platformCalls = [];
	for (const key of usedKeys) resetRateLimit(key);
	usedKeys.clear();
});

describe('POST /api/extract', () => {
	it('answers 400 to a file:// URL and never calls the platform', async () => {
		const response = await postFromIp('198.51.100.1', { url: 'file:///etc/passwd' });

		assert.equal(response.status, 400);
		assert.deepEqual(await response.json(), { success: false, error: 'URL must use http or https' });
		assert.equal(platformCalls.length, 0);
	});

	it('answers 400 to any other non-http(s) scheme and never calls the platform', async () => {
		for (const url of ['ftp://example.com/file.txt', 'gopher://example.com/', 'data:text/plain,hello']) {
			const response = await postFromIp('198.51.100.2', { url });
			assert.equal(response.status, 400, url);
			assert.equal(((await response.json()) as { error: string }).error, 'URL must use http or https', url);
		}
		assert.equal(platformCalls.length, 0);
	});

	it('still answers "Invalid URL format" to a string that is no URL at all', async () => {
		const response = await postFromIp('198.51.100.3', { url: 'not a url' });

		assert.equal(response.status, 400);
		assert.equal(((await response.json()) as { error: string }).error, 'Invalid URL format');
		assert.equal(platformCalls.length, 0);
	});

	it('answers 400 to more than 200 existing categories, or one longer than 100 characters', async () => {
		const tooMany = Array.from({ length: 201 }, (_, i) => `Category ${i}`);
		const tooLong = ['x'.repeat(101)];

		for (const existingCategories of [tooMany, tooLong]) {
			const response = await postFromIp('198.51.100.4', { url: 'https://example.com/tool', existingCategories });
			assert.equal(response.status, 400);
		}
		assert.equal(platformCalls.length, 0);

		const atCap = Array.from({ length: 200 }, (_, i) => `C${i}`.padEnd(100, 'x'));
		const ok = await postFromIp('198.51.100.4', { url: 'https://example.com/tool', existingCategories: atCap });
		assert.equal(ok.status, 200);
		assert.equal(platformCalls.length, 1);
	});

	it('proxies a valid https URL to the platform with the site token and answers 200', async () => {
		const response = await postFromIp('198.51.100.5', {
			url: 'https://example.com/tool',
			existingCategories: ['Productivity']
		});

		assert.equal(response.status, 200);
		assert.deepEqual(await response.json(), EXTRACTED);
		assert.equal(platformCalls.length, 1);
		const [call] = platformCalls;
		assert.equal(call.url, PLATFORM_ENDPOINT);
		assert.equal(call.init.method, 'POST');
		assert.equal((call.init.headers as Record<string, string>).Authorization, `Bearer ${PLATFORM_TOKEN}`);
		assert.deepEqual(JSON.parse(String(call.init.body)), {
			source_url: 'https://example.com/tool',
			existing_data: ['Productivity']
		});
	});

	it('answers 429 with Retry-After to the 11th anonymous call from one IP in a window, without calling the platform', async () => {
		for (let i = 1; i <= 10; i++) {
			const response = await postFromIp('203.0.113.7');
			assert.equal(response.status, 200, `call ${i}`);
		}
		assert.equal(platformCalls.length, 10);

		const limited = await postFromIp('203.0.113.7');
		assert.equal(limited.status, 429);
		const retryAfter = Number(limited.headers.get('retry-after'));
		assert.ok(Number.isInteger(retryAfter) && retryAfter >= 1 && retryAfter <= 60, `Retry-After ${retryAfter}`);
		assert.equal(((await limited.json()) as { success: boolean }).success, false);
		assert.equal(platformCalls.length, 10, 'the 11th call must not reach the platform');

		// Another client IP has its own budget.
		const other = await postFromIp('203.0.113.8');
		assert.equal(other.status, 200);
	});

	it('keys an anonymous caller without x-forwarded-for on x-real-ip', async () => {
		process.env.EXTRACT_RATE_LIMIT_ANON = '1';
		usedKeys.add('extract:ip:192.0.2.10');

		const first = await post({ url: 'https://example.com/tool' }, { 'x-real-ip': '192.0.2.10' });
		const second = await post({ url: 'https://example.com/tool' }, { 'x-real-ip': '192.0.2.10' });

		assert.equal(first.status, 200);
		assert.equal(second.status, 429);
		assert.equal(platformCalls.length, 1);
	});

	it('keys an anonymous caller on x-real-ip, so a new x-forwarded-for on each call gets no new budget', async () => {
		// Behind the nginx sample in docs/deployment/ssl-domains.md: X-Real-IP is the address nginx sees,
		// and X-Forwarded-For starts with whatever the caller sent (cubic on #1277).
		process.env.EXTRACT_RATE_LIMIT_ANON = '2';
		usedKeys.add('extract:ip:192.0.2.20');
		const statuses: number[] = [];
		for (const spoofed of ['198.51.100.101', '198.51.100.102', '198.51.100.103']) {
			usedKeys.add(`extract:ip:${spoofed}`);
			const response = await post(
				{ url: 'https://example.com/tool' },
				{ 'x-forwarded-for': `${spoofed}, 192.0.2.20`, 'x-real-ip': '192.0.2.20' }
			);
			statuses.push(response.status);
		}

		assert.deepEqual(statuses, [200, 200, 429]);
		assert.equal(platformCalls.length, 2);
	});

	it('gives a signed-in user 30 calls a window, keyed on the user and not the IP', async () => {
		// The IP's anonymous budget is spent: a signed-in user behind it is not affected.
		for (let i = 0; i < 10; i++) await postFromIp('203.0.113.20');
		assert.equal((await postFromIp('203.0.113.20')).status, 429);

		session = { user: { id: 'user-42' } };
		usedKeys.add('extract:user:user-42');
		platformCalls = [];
		for (let i = 1; i <= 30; i++) {
			const response = await postFromIp('203.0.113.20');
			assert.equal(response.status, 200, `call ${i}`);
		}
		const limited = await postFromIp('203.0.113.21');
		assert.equal(limited.status, 429, 'the user budget follows the user to another IP');
		assert.ok(limited.headers.get('retry-after'));
		assert.equal(platformCalls.length, 30);
	});

	it('reads the limits from EXTRACT_RATE_LIMIT_ANON and EXTRACT_RATE_LIMIT_AUTH', async () => {
		process.env.EXTRACT_RATE_LIMIT_ANON = '2';
		process.env.EXTRACT_RATE_LIMIT_AUTH = '3';

		assert.equal((await postFromIp('203.0.113.30')).status, 200);
		assert.equal((await postFromIp('203.0.113.30')).status, 200);
		assert.equal((await postFromIp('203.0.113.30')).status, 429);

		session = { user: { id: 'user-43' } };
		usedKeys.add('extract:user:user-43');
		for (let i = 0; i < 3; i++) assert.equal((await postFromIp('203.0.113.31')).status, 200);
		assert.equal((await postFromIp('203.0.113.31')).status, 429);
	});

	it('answers the feature-disabled envelope first, without spending any budget, when PLATFORM_API_URL is unset', async () => {
		delete process.env.PLATFORM_API_URL;

		for (let i = 0; i < 12; i++) {
			const response = await postFromIp('203.0.113.40', { url: 'file:///etc/passwd' });
			assert.equal(response.status, 200);
			assert.equal(((await response.json()) as { featureDisabled?: boolean }).featureDisabled, true);
		}
		assert.equal(platformCalls.length, 0);

		process.env.PLATFORM_API_URL = PLATFORM_API_URL;
		assert.equal((await postFromIp('203.0.113.40')).status, 200, 'the disabled calls left the budget untouched');
	});
});
