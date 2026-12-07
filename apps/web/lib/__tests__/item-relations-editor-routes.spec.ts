import assert from 'node:assert/strict';
import Module from 'node:module';
import { beforeEach, describe, it } from 'node:test';

/**
 * Run with: `pnpm --filter @ever-works/web test:unit`
 *
 * Spec 072: the submit route and the admin create and update routes take the relations an editor
 * sends, check them against the published items with the renderer's rules, and answer 400 before
 * anything is written when one cannot be shown. An admin update keeps the entries the editor did
 * not show, and an unchanged list leaves the stored value as it is. The admin picker reads the
 * published items from GET /api/items/relation-targets.
 *
 * The real route modules and the real client repository are loaded with `next/server`, the auth
 * guards, the item repository, the payment, location, settings and activity-feed modules and the
 * content read (`getCachedItems`) replaced. The module graph is CommonJS under `tsx --test`, so
 * intercepting `Module._load` is enough.
 */
type Handler = (request: Request, context?: unknown) => Promise<Response>;
type StoredItem = {
	id: string;
	slug: string;
	name: string;
	status: string;
	source_url?: string;
	submitted_by?: string;
	relations?: unknown;
};

const PUBLISHED = ['taskmill', 'Relaybox', 'acme-chat'];

const state = {
	items: new Map<string, StoredItem>(),
	/** What each repository write received. */
	created: [] as Array<Record<string, unknown>>,
	updated: [] as Array<Record<string, unknown>>
};

class StubNextResponse extends Response {
	static json(body: unknown, init?: ResponseInit) {
		return new StubNextResponse(JSON.stringify(body), {
			...init,
			headers: { 'content-type': 'application/json' }
		});
	}
}

class StubDuplicateItemError extends Error {}

class StubItemRepository {
	async findById(id: string) {
		return state.items.get(id) ?? null;
	}
	async findAll() {
		return [...state.items.values()];
	}
	async checkDuplicateId(id: string) {
		return state.items.has(id);
	}
	async checkDuplicateSlug(slug: string) {
		return [...state.items.values()].some((item) => item.slug === slug);
	}
	async create(data: StoredItem) {
		state.created.push({ ...data });
		state.items.set(data.id, { ...data });
		return { ...data };
	}
	async update(id: string, data: Record<string, unknown>) {
		state.updated.push({ ...data });
		const updated = { ...(state.items.get(id) as StoredItem), ...data, id };
		state.items.set(id, updated);
		return updated;
	}
}

const ADMIN_SESSION = { user: { id: 'admin-1', name: 'Admin', email: 'admin@example.com' } };
const adminGuard = async () => ({ session: ADMIN_SESSION });

const stubs: Record<string, unknown> = {
	'server-only': {},
	'next/server': { NextResponse: StubNextResponse, NextRequest: Request },
	'next-auth': {},
	'@/lib/auth': { auth: async () => ({ user: { id: 'user-1' } }) },
	'@/lib/auth/admin-guard': { requireAdminSession: adminGuard, checkAdminAuth: async () => null },
	'@/lib/content': {
		getCachedItems: async () => ({ items: PUBLISHED.map((slug) => ({ slug, name: slug })) })
	},
	'@/lib/repositories/item.repository': { ItemRepository: StubItemRepository },
	'@/lib/db/queries/item-view.queries': { getViewsPerItem: async () => new Map<string, number>() },
	'@/lib/utils/blocked-account': {
		blockedAccountResponse: async () => null,
		blockedProfileResponse: () => null
	},
	'@/lib/services/submission-payment.service': {
		recordSubmissionPayment: async () => null,
		withSubmissionPayments: async (items: unknown) => items
	},
	'@/lib/services/item-git.service': { DuplicateItemError: StubDuplicateItemError },
	'@/lib/services/platform-activity-feed/push-client': { emitActivityEvent: async () => undefined },
	'@/lib/services/location': {
		getLocationIndexService: () => ({
			indexItem: async () => ({ success: true }),
			removeFromIndex: async () => undefined
		})
	},
	'@/lib/utils/settings': { getLocationEnabled: () => false },
	'@/lib/cache-invalidation': { invalidateContentCaches: async () => true }
};

const loader = Module as unknown as {
	_load: (request: string, parent?: { filename?: string }, ...rest: unknown[]) => unknown;
};
const originalLoad = loader._load;
loader._load = function (this: unknown, request: string, parent?: { filename?: string }, ...rest: unknown[]) {
	if (Object.prototype.hasOwnProperty.call(stubs, request)) return stubs[request];
	// client-item.repository.ts imports the item repository by a relative path
	if (request === './item.repository' && /client-item\.repository\.ts$/.test(parent?.filename ?? '')) {
		return stubs['@/lib/repositories/item.repository'];
	}
	return originalLoad.call(this, request, parent, ...rest);
};
const clientItemsRoute = require('../../app/api/client/items/route') as { POST: Handler };
const adminItemsRoute = require('../../app/api/admin/items/route') as { POST: Handler };
const adminItemRoute = require('../../app/api/admin/items/[id]/route') as { PUT: Handler };
const relationTargetsRoute = require('../../app/api/items/relation-targets/route') as { GET: Handler };
loader._load = originalLoad;

const jsonRequest = (method: string, url: string, payload: unknown) =>
	new Request(new URL(url, 'http://localhost'), {
		method,
		headers: { 'content-type': 'application/json' },
		body: JSON.stringify(payload)
	});
const params = (id: string) => ({ params: Promise.resolve({ id }) });

async function errorOf(response: Response): Promise<string> {
	const body = (await response.json()) as { error?: string };
	return body.error ?? '';
}

beforeEach(() => {
	state.items.clear();
	state.created = [];
	state.updated = [];
});

describe('POST /api/client/items with relations', () => {
	const submission = {
		name: 'Flowpilot',
		description: 'Workflow automation for small teams.',
		source_url: 'https://flowpilot.example.com'
	};
	const submit = (payload: unknown) => clientItemsRoute.POST(jsonRequest('POST', '/api/client/items', payload));

	it('stores the relations picked in the wizard, with the item slug as the directory spells it', async () => {
		const response = await submit({
			...submission,
			relations: [
				{ type: 'alternative_to', item: 'relaybox' },
				{ type: 'integrates_with', name: 'Corekit', url: 'https://corekit.example.com' }
			]
		});
		assert.equal(response.status, 201);
		assert.deepEqual(state.created[0]?.relations, [
			{ type: 'alternative_to', item: 'Relaybox' },
			{ type: 'integrates_with', name: 'Corekit', url: 'https://corekit.example.com' }
		]);
	});

	it('refuses a relation to an item that is not published, before anything is written', async () => {
		const response = await submit({ ...submission, relations: [{ type: 'alternative_to', item: 'draft-item' }] });
		assert.equal(response.status, 400);
		assert.match(await errorOf(response), /relations\[0\]: .*not published/);
		assert.equal(state.created.length, 0);
	});

	it('refuses a relation to the submitted item itself', async () => {
		const response = await submit({ ...submission, relations: [{ type: 'competitor_of', name: 'Flowpilot' }] });
		assert.equal(response.status, 400);
		assert.equal(state.created.length, 0);
	});

	it('stores no relations for a submission without them, as before', async () => {
		const response = await submit(submission);
		assert.equal(response.status, 201);
		assert.equal(state.created[0]?.relations, undefined);
	});
});

describe('POST /api/admin/items with relations', () => {
	const item = {
		id: 'flowpilot',
		name: 'Flowpilot',
		slug: 'flowpilot',
		description: 'Workflow automation for small teams.',
		source_url: 'https://flowpilot.example.com'
	};
	const create = (payload: unknown) => adminItemsRoute.POST(jsonRequest('POST', '/api/admin/items', payload));

	it('stores the relations sent', async () => {
		const response = await create({ ...item, relations: [{ type: 'fork_of', item: 'taskmill' }] });
		assert.equal(response.status, 201);
		assert.deepEqual(state.created[0]?.relations, [{ type: 'fork_of', item: 'taskmill' }]);
	});

	it('answers 400 for a website that is not http or https', async () => {
		const response = await create({
			...item,
			relations: [{ type: 'built_on', name: 'Corekit', url: 'javascript:alert(1)' }]
		});
		assert.equal(response.status, 400);
		assert.equal(state.created.length, 0);
	});
});

describe('PUT /api/admin/items/[id] with relations', () => {
	const kept = { type: 'sponsored_by', name: 'Corekit', note: 'kept as written' };
	const stored = [{ type: 'Alternative To', item: 'taskmill' }, kept];
	const update = (payload: unknown) =>
		adminItemRoute.PUT(jsonRequest('PUT', '/api/admin/items/flowpilot', payload), params('flowpilot'));

	beforeEach(() => {
		state.items.set('flowpilot', {
			id: 'flowpilot',
			slug: 'flowpilot',
			name: 'Flowpilot',
			status: 'approved',
			relations: stored
		});
	});

	it('leaves the stored relations as written when the list sent is the one the editor showed', async () => {
		const response = await update({ description: 'Edited.', relations: [{ type: 'alternative_to', item: 'taskmill' }] });
		assert.equal(response.status, 200);
		assert.equal('relations' in state.updated[0], false);
		assert.deepEqual(state.items.get('flowpilot')?.relations, stored);
	});

	it('writes the new list and keeps the entries the editor did not show', async () => {
		const response = await update({ relations: [{ type: 'integrates_with', item: 'acme-chat' }] });
		assert.equal(response.status, 200);
		assert.deepEqual(state.updated[0]?.relations, [{ type: 'integrates_with', item: 'acme-chat' }, kept]);
	});

	it('answers 400 for a relation to the item itself and writes nothing', async () => {
		const response = await update({ relations: [{ type: 'alternative_to', name: 'Flowpilot' }] });
		assert.equal(response.status, 400);
		assert.equal(state.updated.length, 0);
	});

	it('answers 400 for a relation to the slug the same save renames the item to', async () => {
		const response = await update({ slug: 'flowmill', relations: [{ type: 'alternative_to', name: 'Flowmill' }] });
		assert.equal(response.status, 400);
		assert.equal(state.updated.length, 0);
	});

	it('never passes a relations value through unchecked', async () => {
		const response = await update({ description: 'No relations sent.' });
		assert.equal(response.status, 200);
		assert.equal('relations' in state.updated[0], false);
		assert.deepEqual(state.items.get('flowpilot')?.relations, stored);
	});
});

describe('GET /api/items/relation-targets', () => {
	it('lists the published items by name, with their slug and name only', async () => {
		const response = await relationTargetsRoute.GET(new Request('http://localhost/api/items/relation-targets?lang=fr'));
		assert.equal(response.status, 200);
		assert.match(response.headers.get('cache-control') ?? '', /^public, /);
		const body = (await response.json()) as { items: Array<Record<string, unknown>> };
		assert.deepEqual(body.items, [
			{ slug: 'acme-chat', name: 'acme-chat' },
			{ slug: 'Relaybox', name: 'Relaybox' },
			{ slug: 'taskmill', name: 'taskmill' }
		]);
	});
});
