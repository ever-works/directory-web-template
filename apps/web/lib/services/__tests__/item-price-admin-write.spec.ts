import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import Module from 'node:module';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, before, beforeEach, describe, it, mock } from 'node:test';

import type { ItemGitService as ItemGitServiceType } from '@/lib/services/item-git.service';

/**
 * Run with: `pnpm --filter @ever-works/web test:unit`
 *
 * Spec 064: an item's `price` must survive the admin's writes. `ItemGitService` reads an item
 * through a fixed field list and writes that list back, so a field it does not carry is dropped
 * from the data repository by an edit, a review or a soft delete. Same harness as
 * `item-delete-reaches-git.spec.ts`: a real isomorphic-git repository in a temp folder, with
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
const MUG = 'data/mug/mug.yml';
const PLAIN = 'data/plain/plain.yml';

let git: Git;
let dir: string;
let service: ItemGitServiceType;
let savedCi: string | undefined;

function writeFile(filepath: string, content: string) {
	fs.mkdirSync(path.dirname(path.join(dir, filepath)), { recursive: true });
	fs.writeFileSync(path.join(dir, filepath), content);
}

const readFile = (filepath: string) => fs.readFileSync(path.join(dir, filepath), 'utf8');

before(async () => {
	git = (await import('isomorphic-git')).default;
});

beforeEach(async () => {
	savedCi = process.env.CI;
	process.env.CI = 'true';
	dir = fs.mkdtempSync(path.join(os.tmpdir(), 'item-price-admin-write-'));
	await git.init({ fs, dir, defaultBranch: 'main' });
	writeFile(
		MUG,
		[
			'name: Mug',
			'description: A stoneware mug.',
			'category: [kitchen]',
			'status: pending',
			'price: "$24.00"',
			''
		].join('\n')
	);
	writeFile(
		PLAIN,
		['name: Plain', 'description: No price here.', 'category: [kitchen]', 'status: approved', ''].join('\n')
	);
	await git.add({ fs, dir, filepath: [MUG, PLAIN] });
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

describe('an item price survives admin writes (spec 064)', () => {
	it('an edit keeps it', async () => {
		await service.updateItem('mug', { description: 'A stoneware mug, 350 ml.' } as never);
		const yaml = readFile(MUG);
		assert.match(yaml, /^price: "?\$24\.00"?$/m);
		assert.match(yaml, /350 ml/);
	});

	it('a review keeps it', async () => {
		await service.reviewItem('mug', { status: 'approved' } as never);
		assert.match(readFile(MUG), /^price: "?\$24\.00"?$/m);
	});

	it('the readers hand it to the admin views', async () => {
		const items = await service.readItems(true);
		assert.equal(items.find((item) => item.id === 'mug')?.price, '$24.00');
	});

	it('an item without a price gets no price key', async () => {
		await service.updateItem('plain', { description: 'Still no price.' } as never);
		assert.doesNotMatch(readFile(PLAIN), /^price:/m);
	});
});
