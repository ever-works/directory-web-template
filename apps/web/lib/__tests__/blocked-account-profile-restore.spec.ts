import assert from 'node:assert/strict';
import Module from 'node:module';
import { after, beforeEach, describe, it } from 'node:test';

/**
 * Run with: `pnpm --filter @ever-works/web test:unit`
 *
 * Spec 068 R6 (Q-068a, T-3087). Suspending or banning a user only sets `clientProfiles.status`; the
 * session stays valid. T-3048 made five routes answer 403 for such an account, but five more writes
 * put content back on public pages and checked only the session:
 * `POST /api/client/items/[id]/restore` (a restored approved item is back on the public listing),
 * `PATCH /api/user/profile`, `PATCH /api/user/profile/location`, `POST /api/user/profile/portfolio`
 * and `PATCH /api/user/profile/portfolio/[id]`. Each now asks `blockedAccountResponse`
 * (`lib/utils/blocked-account.ts`) right after the auth check and answers 403 with
 * `getBlockReasonMessage(status)` before any write. Reads and `DELETE /api/user/profile/portfolio/[id]`
 * (removing one's own content) stay open. Favorites and follows are private to the user and stay open.
 *
 * The real route modules, the real helper and the real `isUserBlocked` / `getBlockReasonMessage` are
 * loaded with `next/server`, `@/lib/auth`, the database, the queries and the item repository replaced.
 * Each write stub records its name in `state.writes`. The module graph is CommonJS under `tsx --test`,
 * so intercepting `Module._load` is enough.
 */
type Handler = (request: Request, context: { params: Promise<Record<string, string>> }) => Promise<Response>;
type Status = 'active' | 'suspended' | 'banned';

const USER_ID = 'user-1';
const PROFILE_ID = 'client-1';
const ITEM_ID = 'item-1';
const PROJECT_ID = 'project-1';

const state = {
	session: { user: { id: USER_ID, clientProfileId: PROFILE_ID } } as {
		user: { id: string; clientProfileId: string };
	} | null,
	/** `null` = the user has no client profile. */
	status: 'active' as Status | null,
	/** The name of each write that ran, in order. */
	writes: [] as string[],
	/** The profile lookup throws, as a database error does. */
	lookupFails: false
};

const profile = () =>
	state.status === null ? null : { id: PROFILE_ID, userId: USER_ID, name: 'Client', status: state.status };

const storedProfile = () => ({
	id: PROFILE_ID,
	userId: USER_ID,
	name: 'Client',
	email: 'client@example.com',
	status: state.status,
	displayName: 'Client',
	username: 'client',
	profileVisibility: 'public',
	skills: [],
	locationPrivacy: 'private'
});

const storedProject = () => ({ id: PROJECT_ID, clientProfileId: PROFILE_ID, title: 'Project' });

class StubNextResponse extends Response {
	static json(body: unknown, init?: ResponseInit) {
		return new StubNextResponse(JSON.stringify(body), {
			...init,
			headers: { 'content-type': 'application/json' }
		});
	}
}

const stubClientItemRepository = {
	async restoreForUser(id: string, userId: string) {
		state.writes.push('restoreForUser');
		return { id, slug: id, status: 'approved', submitted_by: userId };
	}
};

const stubs: Record<string, unknown> = {
	'server-only': {},
	'next/server': { NextResponse: StubNextResponse, NextRequest: Request },
	'next-auth': {},
	'@/lib/auth': { auth: async () => state.session },
	'@/lib/auth/tenant': { getTenantId: async () => 'tenant-1' },
	'@/lib/db/drizzle': { db: {} },
	'@/lib/db/queries': {
		getClientProfileByUserId: async () => {
			if (state.lookupFails) throw new Error('Database unavailable');
			return profile();
		}
	},
	'@/lib/db/queries/client.queries': {
		getClientProfileById: async () => storedProfile(),
		updateClientProfile: async () => {
			state.writes.push('updateClientProfile');
			return storedProfile();
		}
	},
	'@/lib/db/queries/utils': { isUsernameAvailable: async () => true },
	'@/lib/db/queries/portfolio.queries': {
		listPortfolioProjectsForProfile: async () => [storedProject()],
		getPortfolioProjectById: async () => storedProject(),
		createPortfolioProject: async () => {
			state.writes.push('createPortfolioProject');
			return storedProject();
		},
		updatePortfolioProject: async () => {
			state.writes.push('updatePortfolioProject');
			return storedProject();
		},
		deletePortfolioProject: async () => {
			state.writes.push('deletePortfolioProject');
			return true;
		}
	},
	'@/lib/repositories/client-item.repository': { getClientItemRepository: () => stubClientItemRepository },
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
const restoreRoute = require('../../app/api/client/items/[id]/restore/route') as { POST: Handler };
const profileRoute = require('../../app/api/user/profile/route') as { GET: Handler; PATCH: Handler };
const locationRoute = require('../../app/api/user/profile/location/route') as { PATCH: Handler };
const portfolioRoute = require('../../app/api/user/profile/portfolio/route') as { GET: Handler; POST: Handler };
const portfolioItemRoute = require('../../app/api/user/profile/portfolio/[id]/route') as {
	PATCH: Handler;
	DELETE: Handler;
};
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
		name: 'POST /api/client/items/[id]/restore (restore an item)',
		write: 'restoreForUser',
		ok: 200,
		run: () => restoreRoute.POST(jsonRequest('POST', `/api/client/items/${ITEM_ID}/restore`), params({ id: ITEM_ID }))
	},
	{
		name: 'PATCH /api/user/profile (edit the public profile)',
		write: 'updateClientProfile',
		ok: 200,
		run: () =>
			profileRoute.PATCH(jsonRequest('PATCH', '/api/user/profile', { bio: 'Rewritten after the ban' }), params({}))
	},
	{
		name: 'PATCH /api/user/profile/location (edit the profile location)',
		write: 'updateClientProfile',
		ok: 200,
		run: () =>
			locationRoute.PATCH(
				jsonRequest('PATCH', '/api/user/profile/location', { locationPrivacy: 'exact' }),
				params({})
			)
	},
	{
		name: 'POST /api/user/profile/portfolio (add a portfolio project)',
		write: 'createPortfolioProject',
		ok: 201,
		run: () =>
			portfolioRoute.POST(
				jsonRequest('POST', '/api/user/profile/portfolio', {
					title: 'Project',
					description: 'A project shown on the public profile',
					imageUrl: 'https://example.com/cover.png',
					externalUrl: 'https://example.com/project'
				}),
				params({})
			)
	},
	{
		name: 'PATCH /api/user/profile/portfolio/[id] (edit a portfolio project)',
		write: 'updatePortfolioProject',
		ok: 200,
		run: () =>
			portfolioItemRoute.PATCH(
				jsonRequest('PATCH', `/api/user/profile/portfolio/${PROJECT_ID}`, { title: 'Renamed after the ban' }),
				params({ id: PROJECT_ID })
			)
	}
];

const previousDatabaseUrl = process.env.DATABASE_URL;

beforeEach(() => {
	state.session = { user: { id: USER_ID, clientProfileId: PROFILE_ID } };
	state.status = 'active';
	state.writes = [];
	state.lookupFails = false;
	// The helper looks the profile up only when a database is configured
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
				const body = (await response.json()) as { error: string };
				assert.equal(body.error, BLOCK_MESSAGES[status]);
				assert.deepEqual(state.writes, []);
			});
		}

		it(`still writes for an active account (${ok})`, async () => {
			const response = await run();
			assert.equal(response.status, ok);
			assert.deepEqual(state.writes, [write]);
		});

		it('still writes for a user with no client profile row to carry a block', async () => {
			state.status = null;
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

		it('answers 500 without a write when the profile lookup fails (fail closed)', async () => {
			state.lookupFails = true;
			const response = await run();
			assert.equal(response.status, 500);
			assert.deepEqual(state.writes, []);
		});
	});
}

describe('reads and removing one’s own content stay open for a suspended account', () => {
	beforeEach(() => {
		state.status = 'suspended';
	});

	it('GET /api/user/profile answers 200', async () => {
		const response = await profileRoute.GET(jsonRequest('GET', '/api/user/profile'), params({}));
		assert.equal(response.status, 200);
	});

	it('GET /api/user/profile/portfolio answers 200', async () => {
		const response = await portfolioRoute.GET(jsonRequest('GET', '/api/user/profile/portfolio'), params({}));
		assert.equal(response.status, 200);
	});

	it('DELETE /api/user/profile/portfolio/[id] still removes the project (200)', async () => {
		const response = await portfolioItemRoute.DELETE(
			jsonRequest('DELETE', `/api/user/profile/portfolio/${PROJECT_ID}`),
			params({ id: PROJECT_ID })
		);
		assert.equal(response.status, 200);
		assert.deepEqual(state.writes, ['deletePortfolioProject']);
	});
});

describe('without a database the helper skips the lookup', () => {
	it('a write goes through (no client profiles exist, so nobody can be suspended)', async () => {
		delete process.env.DATABASE_URL;
		state.status = 'suspended';
		const response = await profileRoute.PATCH(
			jsonRequest('PATCH', '/api/user/profile', { bio: 'Still written' }),
			params({})
		);
		assert.equal(response.status, 200);
		assert.deepEqual(state.writes, ['updateClientProfile']);
	});
});
