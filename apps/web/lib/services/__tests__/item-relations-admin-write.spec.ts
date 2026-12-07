import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import Module from 'node:module';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, before, beforeEach, describe, it, mock } from 'node:test';
import * as yaml from 'yaml';

import type { ItemGitService as ItemGitServiceType } from '@/lib/services/item-git.service';
import { checkEditedRelations, createRelationItemLookup } from '@/lib/item-relations-edit';

/**
 * Run with: `pnpm --filter @ever-works/web test:unit`
 *
 * Spec 070: an item's `relations` must survive the admin's writes. `ItemGitService` reads an
 * item through a fixed field list and writes that list back, so a field it does not carry is
 * dropped from the data repository by an edit, a review or a soft delete. Same harness as
 * `item-price-admin-write.spec.ts`: a real isomorphic-git repository in a temp folder, with
 * `CI=true` so nothing is pushed.
 */

const loader = Module as unknown as { _load: (request: string, ...rest: unknown[]) => unknown };
const originalLoad = loader._load;
loader._load = function (this: unknown, request: string, ...rest: unknown[]) {
	if (request === 'server-only') return {};
	return originalLoad.call(this, request, ...rest);
};
const { ItemGitService } = require('../item-git.service') as { ItemGitService: typeof ItemGitServiceType };
loader._load = originalLoad;

type Git = typeof import('isomorphic-git').default;

const AUTHOR = { name: 'Spec', email: 'spec@example.com' };
const RELAYBOX = 'data/relaybox/relaybox.yml';
const PLAIN = 'data/plain/plain.yml';

const RELATIONS = [
	{ type: 'alternative_to', name: 'Acme Chat', url: 'https://acme-chat.example.com' },
	{ type: 'integrates_with', item: 'plain' }
];

let git: Git;
let dir: string;
let service: ItemGitServiceType;
let savedCi: string | undefined;

function writeFile(filepath: string, content: string) {
	fs.mkdirSync(path.dirname(path.join(dir, filepath)), { recursive: true });
	fs.writeFileSync(path.join(dir, filepath), content);
}

const readYaml = (filepath: string) => yaml.parse(fs.readFileSync(path.join(dir, filepath), 'utf8'));

before(async () => {
	git = (await import('isomorphic-git')).default;
});

beforeEach(async () => {
	savedCi = process.env.CI;
	process.env.CI = 'true';
	dir = fs.mkdtempSync(path.join(os.tmpdir(), 'item-relations-admin-write-'));
	await git.init({ fs, dir, defaultBranch: 'main' });
	writeFile(
		RELAYBOX,
		yaml.stringify({
			name: 'Relaybox',
			description: 'A self-hosted team chat.',
			category: ['chat'],
			status: 'pending',
			relations: RELATIONS
		})
	);
	writeFile(
		PLAIN,
		['name: Plain', 'description: No relations here.', 'category: [chat]', 'status: approved', ''].join('\n')
	);
	await git.add({ fs, dir, filepath: [RELAYBOX, PLAIN] });
	await git.commit({ fs, dir, message: 'Seed items', author: AUTHOR, committer: AUTHOR });

	service = new ItemGitService({ owner: 'o', repo: 'r', token: '', branch: 'main', dataDir: dir, itemsDir: 'data' });
	const stubbed = service as unknown as {
		indexLocationAsync: () => void;
		removeLocationIndexAsync: () => void;
		scheduleBackgroundSync: () => void;
	};
	stubbed.indexLocationAsync = () => undefined;
	stubbed.removeLocationIndexAsync = () => undefined;
	stubbed.scheduleBackgroundSync = () => undefined;
});

afterEach(() => {
	mock.restoreAll();
	if (savedCi === undefined) delete process.env.CI;
	else process.env.CI = savedCi;
	fs.rmSync(dir, { recursive: true, force: true });
});

describe('an item relations list survives admin writes (spec 070)', () => {
	it('an edit keeps it as written', async () => {
		await service.updateItem('relaybox', { description: 'A self-hosted team chat with threads.' } as never);
		const written = readYaml(RELAYBOX);
		assert.deepEqual(written.relations, RELATIONS);
		assert.match(written.description, /threads/);
	});

	it('a review keeps it', async () => {
		await service.reviewItem('relaybox', { status: 'approved' } as never);
		assert.deepEqual(readYaml(RELAYBOX).relations, RELATIONS);
	});

	it('a soft delete and a restore keep it', async () => {
		await service.softDeleteItem('relaybox');
		assert.deepEqual(readYaml(RELAYBOX).relations, RELATIONS);
		await service.restoreItem('relaybox');
		assert.deepEqual(readYaml(RELAYBOX).relations, RELATIONS);
	});

	it('the readers hand it to the admin views', async () => {
		const items = await service.readItems(true);
		assert.deepEqual(items.find((item) => item.id === 'relaybox')?.relations, RELATIONS);
		const bySlug = await service.readItemsBySlugs(['relaybox'], true);
		assert.deepEqual(bySlug[0]?.relations, RELATIONS);
		const raw = await service.readItemsRaw(true);
		assert.deepEqual(raw.find((item) => item.slug === 'relaybox')?.relations, RELATIONS);
	});

	it('an edit keeps a relations value the site cannot read, as written', async () => {
		writeFile(PLAIN, yaml.stringify({ ...readYaml(PLAIN), relations: 'see the forks list' }));
		await service.updateItem('plain', { description: 'Edited.' } as never);
		assert.equal(readYaml(PLAIN).relations, 'see the forks list');
	});

	it('an item without relations gets no relations key', async () => {
		await service.updateItem('plain', { description: 'Still no relations.' } as never);
		assert.equal('relations' in readYaml(PLAIN), false);
	});
});

describe('relations written from an editor (spec 072)', () => {
	const BASE = {
		name: 'Taskmill',
		slug: 'taskmill',
		id: 'taskmill',
		description: 'Task boards for small teams.',
		source_url: 'https://taskmill.example.com',
		category: ['tasks'],
		tags: []
	};
	const TASKMILL = 'data/taskmill/taskmill.yml';

	it('a created item keeps the relations it was submitted with', async () => {
		const relations = [
			{ type: 'alternative_to', item: 'relaybox' },
			{ type: 'built_on', name: 'Corekit', url: 'https://corekit.example.com' }
		];
		await service.createItem({ ...BASE, status: 'pending', relations });
		assert.deepEqual(readYaml(TASKMILL).relations, relations);
	});

	it('a created item without relations gets no relations key', async () => {
		await service.createItem({ ...BASE, status: 'pending' });
		assert.equal('relations' in readYaml(TASKMILL), false);
	});

	it('an edit writes the list the editor sent and keeps the entries it did not show', async () => {
		const kept = { type: 'sponsored_by', name: 'Acme Chat', note: 'kept as written' };
		writeFile(PLAIN, yaml.stringify({ ...readYaml(PLAIN), relations: [{ type: 'replaces', item: 'relaybox' }, kept] }));
		const result = checkEditedRelations(
			[{ type: 'integrates_with', name: 'Corekit' }],
			readYaml(PLAIN).relations,
			{ items: createRelationItemLookup(['plain', 'relaybox']), selfSlugs: ['plain'] }
		);
		assert.ok(result.ok && result.changed);
		await service.updateItem('plain', { id: 'plain', relations: result.relations });
		assert.deepEqual(readYaml(PLAIN).relations, [{ type: 'integrates_with', name: 'Corekit' }, kept]);
	});

	it('an edit that removes every relation removes the key', async () => {
		await service.updateItem('relaybox', { id: 'relaybox', relations: [] });
		assert.equal('relations' in readYaml(RELAYBOX), false);
	});
});
