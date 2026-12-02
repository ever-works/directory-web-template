import assert from 'node:assert/strict';
import Module from 'node:module';
import { beforeEach, describe, it } from 'node:test';

import { validateVoteInput } from '../validations/vote';

/**
 * Run with: `pnpm --filter @ever-works/web test:unit`
 *
 * `POST /api/items/[slug]/votes` read its body with a bare `await request.json()` and destructured
 * `type` from the result, so a malformed body, or a JSON `null`, threw and answered 500 instead of
 * 400. It then replaced an earlier vote with a delete followed by an insert, so two concurrent casts
 * (a double click) both passed the lookup and the second insert failed on the `(user, item)` unique
 * index: a 500 for a click that should have worked. The route now answers 400 for a bad body and
 * replaces the vote with one `setVote` upsert, with no separate delete.
 *
 * The real route module is loaded with `next/server`, `@/lib/auth`, the vote, client profile and
 * moderation queries and `findPublicItem` replaced. `server-only` is stubbed. The module graph is
 * CommonJS under `tsx --test`, so intercepting `Module._load` is enough.
 */
type Handler = (request: unknown, context: unknown) => Promise<Response>;
type Session = { user: { id: string } } | null;

const USER_ID = 'user-1';
const CLIENT_PROFILE = { id: 'client-1', status: 'active' };
const PUBLIC = 'approved-item';
const NET_VOTES = 7;

let session: Session = { user: { id: USER_ID } };
let blocked = false;

const asked = {
	lookedUp: [] as string[],
	profile: [] as string[],
	set: [] as unknown[],
	deleted: [] as string[],
	created: [] as unknown[]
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
	'next/server': { NextResponse: StubNextResponse, NextRequest: Request },
	'@/lib/auth': { auth: async () => session },
	'@/lib/public-item': {
		findPublicItem: async (slug: string) => {
			asked.lookedUp.push(slug);
			return slug === PUBLIC ? { slug } : null;
		}
	},
	'@/lib/db/queries': {
		getClientProfileByUserId: async (userId: string) => {
			asked.profile.push(userId);
			return CLIENT_PROFILE;
		},
		getVoteByUserIdAndItemId: async () => [{ id: 'vote-old', voteType: 'downvote' }],
		deleteVote: async (id: string) => {
			asked.deleted.push(id);
		},
		createVote: async (vote: unknown) => {
			asked.created.push(vote);
		},
		setVote: async (vote: unknown) => {
			asked.set.push(vote);
		},
		getVoteCountForItem: async () => NET_VOTES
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
const votesRoute = require('../../app/api/items/[slug]/votes/route') as { POST: Handler };
loader._load = originalLoad;

const cast = (slug: string, rawBody: string | undefined) =>
	votesRoute.POST(
		new Request(`http://localhost/api/items/${slug}/votes`, {
			method: 'POST',
			headers: { 'content-type': 'application/json' },
			body: rawBody
		}),
		{ params: Promise.resolve({ slug }) }
	);

const INVALID_TYPE = { success: false, error: "Invalid vote type. Must be 'up' or 'down'" };

beforeEach(() => {
	session = { user: { id: USER_ID } };
	blocked = false;
	asked.lookedUp = [];
	asked.profile = [];
	asked.set = [];
	asked.deleted = [];
	asked.created = [];
});

describe('validateVoteInput', () => {
	it('accepts up and down', () => {
		assert.deepEqual(validateVoteInput({ type: 'up' }), { ok: true, value: 'up' });
		assert.deepEqual(validateVoteInput({ type: 'down' }), { ok: true, value: 'down' });
	});

	it('rejects a missing, unknown or mistyped type', () => {
		for (const body of [{}, { type: '' }, { type: 'UP' }, { type: 'sideways' }, { type: 1 }, { type: ['up'] }]) {
			assert.equal(validateVoteInput(body).ok, false, JSON.stringify(body));
		}
	});

	it('rejects a body that is not an object', () => {
		for (const body of [null, undefined, 'up', 3, true, ['up']]) {
			assert.equal(validateVoteInput(body).ok, false, String(body));
		}
	});
});

describe('POST /api/items/[slug]/votes', () => {
	it('answers 400 Invalid JSON body for a malformed body, without writing', async () => {
		for (const raw of ['{"type":', 'not json', '']) {
			const response = await cast(PUBLIC, raw);
			assert.equal(response.status, 400, JSON.stringify(raw));
			assert.deepEqual(await response.json(), { success: false, error: 'Invalid JSON body' });
		}
		assert.deepEqual(asked.set, []);
		assert.deepEqual(asked.deleted, []);
	});

	it('answers 400 for a JSON body that is not an object, instead of a 500', async () => {
		for (const raw of ['null', '[]', '"up"', '7']) {
			const response = await cast(PUBLIC, raw);
			assert.equal(response.status, 400, raw);
			assert.deepEqual(await response.json(), INVALID_TYPE);
		}
		assert.deepEqual(asked.set, []);
	});

	it('still answers 400 for a missing or unknown type', async () => {
		for (const raw of ['{}', '{"type":"sideways"}', '{"type":""}', '{"type":null}']) {
			const response = await cast(PUBLIC, raw);
			assert.equal(response.status, 400, raw);
			assert.deepEqual(await response.json(), INVALID_TYPE);
		}
		assert.deepEqual(asked.set, []);
	});

	it('replaces an earlier vote with one setVote call and no separate delete or insert', async () => {
		const response = await cast(PUBLIC, '{"type":"up"}');
		assert.equal(response.status, 200);
		assert.deepEqual(await response.json(), { success: true, count: NET_VOTES, userVote: 'up' });
		assert.deepEqual(asked.set, [{ userId: CLIENT_PROFILE.id, itemId: PUBLIC, voteType: 'upvote' }]);
		assert.deepEqual(asked.deleted, [], 'the old vote was deleted separately');
		assert.deepEqual(asked.created, [], 'a separate insert was used');
	});

	it('stores a downvote as a downvote', async () => {
		const response = await cast(PUBLIC, '{"type":"down"}');
		assert.equal(response.status, 200);
		assert.deepEqual(await response.json(), { success: true, count: NET_VOTES, userVote: 'down' });
		assert.deepEqual(asked.set, [{ userId: CLIENT_PROFILE.id, itemId: PUBLIC, voteType: 'downvote' }]);
	});

	it('still answers 401 with no session and 404 for a slug with no public item', async () => {
		session = null;
		const unauthorized = await cast(PUBLIC, '{"type":"up"}');
		assert.equal(unauthorized.status, 401);
		assert.deepEqual(await unauthorized.json(), { success: false, error: 'Unauthorized' });

		session = { user: { id: USER_ID } };
		const missing = await cast('no-such-item', '{"type":"up"}');
		assert.equal(missing.status, 404);
		assert.deepEqual(await missing.json(), { success: false, error: 'Item not found' });
		assert.deepEqual(asked.set, []);
	});

	it('still answers 403 for a blocked account, without writing', async () => {
		blocked = true;
		const response = await cast(PUBLIC, '{"type":"up"}');
		assert.equal(response.status, 403);
		assert.deepEqual(await response.json(), { success: false, error: 'Your account is blocked' });
		assert.deepEqual(asked.set, []);
	});
});
