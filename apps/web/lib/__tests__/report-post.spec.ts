import assert from 'node:assert/strict';
import Module from 'node:module';
import { beforeEach, describe, it } from 'node:test';

/**
 * Run with: `pnpm --filter @ever-works/web test:unit`
 *
 * `POST /api/reports` read its body with a bare `await request.json()` and destructured it, so a
 * malformed body or a JSON `null` threw and answered 500 instead of 400. `contentId` and `details`
 * were stored unbounded, and a NUL character in either made the Postgres insert fail with a 500.
 * The route now answers 400 for each, through `validateReportInput`.
 *
 * The real route module is loaded with `next/server`, `@/lib/auth`, the report, client profile and
 * moderation queries, the activity feed client and the schema constants replaced.
 */
type Handler = (request: unknown) => Promise<Response>;
type Session = { user: { id: string; clientProfileId?: string } } | null;

const CLIENT_PROFILE = { id: 'client-1', name: 'Ada', status: 'active' };

let session: Session = { user: { id: 'user-1', clientProfileId: CLIENT_PROFILE.id } };
let blocked = false;
let alreadyReported = false;

const asked = {
	checked: [] as unknown[][],
	created: [] as Record<string, unknown>[]
};

class StubNextResponse extends Response {
	static json(body: unknown, init?: ResponseInit) {
		return new StubNextResponse(JSON.stringify(body), {
			...init,
			headers: { 'content-type': 'application/json' }
		});
	}
}

const stubs: Record<string, unknown> = {
	'server-only': {},
	'next/server': { NextResponse: StubNextResponse },
	'@/lib/auth': { auth: async () => session },
	'@/lib/utils/database-check': { checkDatabaseAvailability: () => null },
	'@/lib/services/platform-activity-feed/push-client': { emitActivityEvent: async () => {} },
	'@/lib/db/schema': {
		ReportContentType: { ITEM: 'item', COMMENT: 'comment' },
		ReportReason: { SPAM: 'spam', HARASSMENT: 'harassment', INAPPROPRIATE: 'inappropriate', OTHER: 'other' }
	},
	'@/lib/db/queries': {
		getClientProfileById: async () => CLIENT_PROFILE,
		hasUserReportedContent: async (...args: unknown[]) => {
			asked.checked.push(args);
			return alreadyReported;
		},
		createReport: async (data: Record<string, unknown>) => {
			asked.created.push(data);
			return { id: 'report-1', status: 'pending', createdAt: new Date(0), ...data };
		}
	},
	'@/lib/db/queries/moderation.queries': {
		isUserBlocked: () => blocked,
		getBlockReasonMessage: () => 'Your account is blocked'
	}
};

const loader = Module as unknown as { _load: (request: string, ...rest: unknown[]) => unknown };
const originalLoad = loader._load;
loader._load = function (this: unknown, request: string, ...rest: unknown[]) {
	if (Object.prototype.hasOwnProperty.call(stubs, request)) return stubs[request];
	return originalLoad.call(this, request, ...rest);
};
const reportsRoute = require('../../app/api/reports/route') as { POST: Handler };
loader._load = originalLoad;

const report = (payload: unknown, raw?: string) =>
	reportsRoute.POST(
		new Request('http://localhost/api/reports', {
			method: 'POST',
			headers: { 'content-type': 'application/json' },
			body: raw ?? JSON.stringify(payload)
		})
	);

const valid = { contentType: 'item', contentId: 'some-item', reason: 'spam' };

beforeEach(() => {
	session = { user: { id: 'user-1', clientProfileId: CLIENT_PROFILE.id } };
	blocked = false;
	alreadyReported = false;
	asked.checked = [];
	asked.created = [];
});

describe('POST /api/reports', () => {
	it('answers 400 Invalid JSON body for a malformed body, without writing', async () => {
		for (const raw of ['{"contentType":', 'not json', '']) {
			const response = await report(undefined, raw);
			assert.equal(response.status, 400, JSON.stringify(raw));
			assert.deepEqual(await response.json(), { success: false, error: 'Invalid JSON body' });
		}
		assert.deepEqual(asked.created, []);
	});

	it('answers 400 for a JSON body that is not an object, instead of a 500', async () => {
		for (const raw of ['null', '[]', '"spam"', '7']) {
			const response = await report(undefined, raw);
			assert.equal(response.status, 400, raw);
			assert.deepEqual(await response.json(), { success: false, error: 'Request body must be a JSON object' });
		}
		assert.deepEqual(asked.created, []);
	});

	it('answers 400 for a content id or details a Postgres text column cannot take or that is too long', async () => {
		const bad = [
			{ ...valid, contentId: 'a\u0000b' },
			{ ...valid, contentId: 'x'.repeat(256) },
			{ ...valid, details: 'note\u0000' },
			{ ...valid, details: 'y'.repeat(2001) }
		];
		for (const payload of bad) {
			const response = await report(payload);
			assert.equal(response.status, 400, JSON.stringify(payload).slice(0, 60));
		}
		assert.deepEqual(asked.created, []);
	});

	it('still accepts the largest content id and details', async () => {
		const response = await report({ ...valid, contentId: 'x'.repeat(255), details: 'y'.repeat(2000) });
		assert.equal(response.status, 200);
		assert.equal(asked.created.length, 1);
	});

	it('accepts a report on the longest item slug the item page serves', async () => {
		const { MAX_ITEM_SLUG_LENGTH } = require('../item-slug') as { MAX_ITEM_SLUG_LENGTH: number };
		const response = await report({ ...valid, contentId: 'a'.repeat(MAX_ITEM_SLUG_LENGTH) });
		assert.equal(response.status, 200);
		assert.equal(asked.created.length, 1);
	});

	it('keeps the messages for a bad content type, content id or reason', async () => {
		const cases: [unknown, string][] = [
			[{ ...valid, contentType: 'user' }, 'Invalid content type. Must be one of: item, comment'],
			[{ ...valid, contentType: ['item'] }, 'Invalid content type. Must be one of: item, comment'],
			[{ ...valid, contentId: '   ' }, 'Content ID is required'],
			[{ ...valid, contentId: 5 }, 'Content ID is required'],
			[{ ...valid, reason: 'rude' }, 'Invalid reason. Must be one of: spam, harassment, inappropriate, other']
		];
		for (const [payload, error] of cases) {
			const response = await report(payload);
			assert.equal(response.status, 400);
			assert.deepEqual(await response.json(), { success: false, error });
		}
		assert.deepEqual(asked.created, []);
	});

	it('stores the trimmed content id and details, and drops blank or non-string details', async () => {
		let response = await report({ ...valid, contentId: '  some-item  ', details: '  spam links  ' });
		assert.equal(response.status, 200);
		assert.deepEqual(asked.checked[0], [CLIENT_PROFILE.id, 'item', 'some-item']);
		assert.deepEqual(asked.created[0], {
			contentType: 'item',
			contentId: 'some-item',
			reason: 'spam',
			details: 'spam links',
			reportedBy: CLIENT_PROFILE.id
		});

		for (const details of ['   ', 42, null]) {
			response = await report({ ...valid, details });
			assert.equal(response.status, 200);
			assert.equal(asked.created.at(-1)!.details, undefined);
		}
	});

	it('still answers 401, 403, 409 as before', async () => {
		session = null;
		assert.equal((await report(valid)).status, 401);

		session = { user: { id: 'user-1' } };
		assert.equal((await report(valid)).status, 403);

		session = { user: { id: 'user-1', clientProfileId: CLIENT_PROFILE.id } };
		blocked = true;
		const blockedResponse = await report(valid);
		assert.equal(blockedResponse.status, 403);
		assert.deepEqual(await blockedResponse.json(), { success: false, error: 'Your account is blocked' });

		blocked = false;
		alreadyReported = true;
		const duplicate = await report(valid);
		assert.equal(duplicate.status, 409);
		assert.deepEqual(asked.created, []);
	});
});
