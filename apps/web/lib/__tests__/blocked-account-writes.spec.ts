import assert from 'node:assert/strict';
import Module from 'node:module';
import { after, beforeEach, describe, it } from 'node:test';

/**
 * Run with: `pnpm --filter @ever-works/web test:unit`
 *
 * An admin suspends or bans a user by setting `clientProfiles.status` (`suspendUser` / `banUser`
 * in `lib/db/queries/moderation.queries.ts`); the user's session stays valid. `POST` comments,
 * votes and reports answer 403 for such a profile, but five other writes checked only the
 * session: `PUT /api/items/[slug]/comments/[commentId]` (edit a comment),
 * `PATCH /api/items/[slug]/comments/rating/[commentId]` (change a comment's rating),
 * `POST /api/client/items` (submit an item), `PUT /api/client/items/[id]` (edit an item) and
 * `POST /api/client/items/import` (bulk import). So a suspended or banned user could still rewrite
 * their comments, change ratings and submit, import or edit items. Each of the five now asks
 * `blockedAccountResponse` / `blockedProfileResponse` (`lib/utils/blocked-account.ts`) right
 * after the auth check and answers 403 with `getBlockReasonMessage(status)` before any write
 * (T-3048). Deleting one's own comment stays allowed. Without a database (`DATABASE_URL` unset)
 * there are no client profiles, so the client item routes skip the lookup and keep working.
 *
 * The real route modules, the real `lib/utils/blocked-account.ts` and the real
 * `isUserBlocked` / `getBlockReasonMessage` are loaded with `next/server`, `@/lib/auth`, the
 * tenant lookup, the database, the comment and profile queries, the client item repository, the
 * submission payment service and the import service replaced. Each write stub records its name
 * in `state.writes`, so a test reads whether the write ran. The module graph is CommonJS under
 * `tsx --test`, so intercepting `Module._load` is enough.
 */
type Handler = (request: Request, context: { params: Promise<Record<string, string>> }) => Promise<Response>;
type Status = 'active' | 'suspended' | 'banned';

const USER_ID = 'user-1';
const PROFILE_ID = 'client-1';
const COMMENT_ID = 'comment-1';
const ITEM_ID = 'item-1';
const SLUG = 'listed-item';

const state = {
	session: { user: { id: USER_ID } } as { user: { id: string } } | null,
	/** `null` = the user has no client profile. */
	status: 'active' as Status | null,
	/** The name of each write that ran, in order. */
	writes: [] as string[],
	/** How many times the client profile was looked up. */
	profileLookups: 0,
	/** The profile lookup throws, as a database error does. */
	lookupFails: false
};

const profile = () =>
	state.status === null ? null : { id: PROFILE_ID, userId: USER_ID, name: 'Client', status: state.status };

const storedComment = () => ({
	id: COMMENT_ID,
	content: 'A comment the author wrote while active',
	rating: 4,
	userId: PROFILE_ID,
	itemId: SLUG,
	tenantId: 'tenant-1',
	deletedAt: null
});

class StubNextResponse extends Response {
	static json(body: unknown, init?: ResponseInit) {
		return new StubNextResponse(JSON.stringify(body), {
			...init,
			headers: { 'content-type': 'application/json' }
		});
	}
}

/** `db.select().from(t).where(...)` and `db.select({...}).from(t).leftJoin(...).where(...)`, as the comment route runs them. */
const stubDb = {
	select: () => ({
		from: () => ({
			where: async () => [storedComment()],
			leftJoin: () => ({
				where: async () => [{ ...storedComment(), user: { id: USER_ID, name: 'Client', image: null } }]
			})
		})
	})
};

class DuplicateSourceUrlError extends Error {
	existingSlug?: string;
}
class DuplicateItemError extends Error {}

const stubClientItemRepository = {
	async createAsClient(userId: string, data: { name: string }) {
		state.writes.push('createAsClient');
		return { id: ITEM_ID, slug: 'new-item', name: data.name, status: 'pending', submitted_by: userId };
	},
	async updateAsClient(id: string, userId: string, data: Record<string, unknown>) {
		state.writes.push('updateAsClient');
		return {
			item: { id, slug: id, status: 'pending', submitted_by: userId, ...data },
			statusChanged: false,
			previousStatus: 'pending'
		};
	}
};

class StubItemImportService {
	async executeImport(rows: unknown[]) {
		state.writes.push('executeImport');
		return { created: rows.length, updated: 0, skipped: 0, failed: 0, errors: [] };
	}
}

const stubs: Record<string, unknown> = {
	'server-only': {},
	'next/server': { NextResponse: StubNextResponse, NextRequest: Request },
	'next-auth': {},
	'@/lib/auth': { auth: async () => state.session },
	'@/lib/auth/tenant': { getTenantId: async () => 'tenant-1' },
	'@/lib/utils/database-check': { checkDatabaseAvailability: () => null },
	'@/lib/db/drizzle': { db: stubDb },
	'@/lib/db/queries': {
		getClientProfileByUserId: async () => {
			state.profileLookups++;
			if (state.lookupFails) throw new Error('Database unavailable');
			return profile();
		},
		updateComment: async () => {
			state.writes.push('updateComment');
		},
		updateCommentRatingForOwner: async (commentId: string, profileId: string, rating: number) => {
			state.writes.push('updateCommentRatingForOwner');
			return { ...storedComment(), id: commentId, userId: profileId, rating };
		},
		deleteComment: async () => {
			state.writes.push('deleteComment');
		},
		getPublicCommentById: async () => null
	},
	'@/lib/db/queries/item.queries': { getItemIdFromSlug: (slug: string) => slug },
	'@/lib/public-item': { findPublicItem: async () => true },
	'@/lib/repositories/client-item.repository': {
		getClientItemRepository: () => stubClientItemRepository,
		DuplicateSourceUrlError
	},
	'@/lib/services/item-git.service': { DuplicateItemError },
	'@/lib/services/submission-payment.service': {
		recordSubmissionPayment: async () => null,
		withSubmissionPayments: async <T>(items: T) => items
	},
	'@/lib/services/item-import.service': { ItemImportService: StubItemImportService },
	'@/lib/cache-invalidation': { invalidateContentCaches: async () => true }
};

const loader = Module as unknown as {
	_load: (request: string, parent?: { filename?: string }, ...rest: unknown[]) => unknown;
};
const originalLoad = loader._load;
loader._load = function (this: unknown, request: string, parent?: { filename?: string }, ...rest: unknown[]) {
	if (Object.prototype.hasOwnProperty.call(stubs, request)) return stubs[request];
	// moderation.queries.ts imports the database by a relative path
	if (request === '../drizzle' && /[\\/]lib[\\/]db[\\/]queries[\\/]/.test(parent?.filename ?? '')) {
		return stubs['@/lib/db/drizzle'];
	}
	return originalLoad.call(this, request, parent, ...rest);
};
const commentRoute = require('../../app/api/items/[slug]/comments/[commentId]/route') as {
	PUT: Handler;
	DELETE: Handler;
};
const ratingRoute = require('../../app/api/items/[slug]/comments/rating/[commentId]/route') as { PATCH: Handler };
const clientItemsRoute = require('../../app/api/client/items/route') as { POST: Handler };
const clientItemRoute = require('../../app/api/client/items/[id]/route') as { PUT: Handler };
const importRoute = require('../../app/api/client/items/import/route') as { POST: Handler };
loader._load = originalLoad;

const jsonRequest = (method: string, url: string, payload?: unknown) =>
	new Request(new URL(url, 'http://localhost'), {
		method,
		headers: { 'content-type': 'application/json' },
		body: payload === undefined ? undefined : JSON.stringify(payload)
	});
const params = (values: Record<string, string>) => ({ params: Promise.resolve(values) });

const BLOCK_MESSAGES: Record<'suspended' | 'banned', string> = {
	suspended: 'Your account is currently suspended. You cannot perform this action.',
	banned: 'Your account has been banned. You cannot perform this action.'
};

/** The five writes a suspended or banned user must not reach, with the stub each one calls. */
const WRITES: { name: string; write: string; ok: number; run: () => Promise<Response> }[] = [
	{
		name: 'PUT /api/items/[slug]/comments/[commentId] (edit a comment)',
		write: 'updateComment',
		ok: 200,
		run: () =>
			commentRoute.PUT(
				jsonRequest('PUT', `/api/items/${SLUG}/comments/${COMMENT_ID}`, { content: 'Rewritten after the ban' }),
				params({ slug: SLUG, commentId: COMMENT_ID })
			)
	},
	{
		name: "PATCH /api/items/[slug]/comments/rating/[commentId] (change a comment's rating)",
		write: 'updateCommentRatingForOwner',
		ok: 200,
		run: () =>
			ratingRoute.PATCH(
				jsonRequest('PATCH', `/api/items/${SLUG}/comments/rating/${COMMENT_ID}`, { rating: 1 }),
				params({ slug: SLUG, commentId: COMMENT_ID })
			)
	},
	{
		name: 'POST /api/client/items (submit an item)',
		write: 'createAsClient',
		ok: 201,
		run: () =>
			clientItemsRoute.POST(
				jsonRequest('POST', '/api/client/items', {
					name: 'New tool',
					description: 'A new tool submitted to the directory',
					source_url: 'https://example.com/new-tool'
				}),
				params({})
			)
	},
	{
		name: 'PUT /api/client/items/[id] (edit an item)',
		write: 'updateAsClient',
		ok: 200,
		run: () =>
			clientItemRoute.PUT(
				jsonRequest('PUT', `/api/client/items/${ITEM_ID}`, { description: 'A new description for the item' }),
				params({ id: ITEM_ID })
			)
	},
	{
		name: 'POST /api/client/items/import (bulk import)',
		write: 'executeImport',
		ok: 200,
		run: () =>
			importRoute.POST(
				jsonRequest('POST', '/api/client/items/import', {
					rows: [{ row: 1, valid: true, errors: [], data: { name: 'Imported tool' } }]
				}),
				params({})
			)
	}
];

const previousDatabaseUrl = process.env.DATABASE_URL;

beforeEach(() => {
	state.session = { user: { id: USER_ID } };
	state.status = 'active';
	state.writes = [];
	state.profileLookups = 0;
	state.lookupFails = false;
	// The client item routes look the profile up only when a database is configured
	process.env.DATABASE_URL = 'postgres://stub.invalid/test';
});

after(() => {
	if (previousDatabaseUrl === undefined) delete process.env.DATABASE_URL;
	else process.env.DATABASE_URL = previousDatabaseUrl;
});

for (const { name, write, ok, run } of WRITES) {
	describe(`${name} refuses a suspended or banned account`, () => {
		for (const status of ['suspended', 'banned'] as const) {
			it(`answers 403 for a ${status} account and does not call ${write}`, async () => {
				state.status = status;
				const response = await run();
				assert.equal(response.status, 403);
				assert.deepEqual(await response.json(), { success: false, error: BLOCK_MESSAGES[status] });
				assert.deepEqual(state.writes, []);
			});
		}

		it(`still writes for an active account (${ok})`, async () => {
			const response = await run();
			assert.equal(response.status, ok);
			assert.deepEqual(state.writes, [write]);
		});

		it('still answers 401 when signed out, without a write', async () => {
			state.session = null;
			const response = await run();
			assert.equal(response.status, 401);
			assert.deepEqual(state.writes, []);
		});
	});
}

describe('the client item writes keep working for a user with no client profile', () => {
	for (const { name, write, ok, run } of WRITES.filter((w) => w.name.includes('/api/client/'))) {
		it(`${name} still writes (${ok})`, async () => {
			state.status = null;
			const response = await run();
			assert.equal(response.status, ok);
			assert.deepEqual(state.writes, [write]);
		});
	}
});

describe('without a database the client item writes skip the profile lookup', () => {
	// No DATABASE_URL = no client profiles, so nobody can be suspended; the Git-backed routes keep working
	for (const { name, write, ok, run } of WRITES.filter((w) => w.name.includes('/api/client/'))) {
		it(`${name} writes without a query (${ok})`, async () => {
			delete process.env.DATABASE_URL;
			state.status = 'suspended';
			const response = await run();
			assert.equal(response.status, ok);
			assert.deepEqual(state.writes, [write]);
			assert.equal(state.profileLookups, 0);
		});
	}
});

describe('a failing profile lookup refuses the write (500)', () => {
	// Fail closed: a database error during the status check never lets the write through
	for (const { name, write, run } of WRITES) {
		it(`${name} answers 500 without calling ${write}`, async () => {
			state.lookupFails = true;
			const response = await run();
			assert.equal(response.status, 500);
			assert.deepEqual(state.writes, []);
			assert.equal(state.profileLookups, 1);
		});
	}
});

describe('DELETE /api/items/[slug]/comments/[commentId] is unchanged', () => {
	it('lets a suspended author remove their own comment (204)', async () => {
		state.status = 'suspended';
		const response = await commentRoute.DELETE(
			jsonRequest('DELETE', `/api/items/${SLUG}/comments/${COMMENT_ID}`),
			params({ slug: SLUG, commentId: COMMENT_ID })
		);
		assert.equal(response.status, 204);
		assert.deepEqual(state.writes, ['deleteComment']);
	});
});
