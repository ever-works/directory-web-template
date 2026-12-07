import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { normalizeRelationType, readItemRelations, relationTargetSlug } from '../item-relations';
import { relationLinkKey } from '../item-relation-link';
import {
	buildRelationIndex,
	getRelationIndex,
	itemRelationSections,
	publishedRelations,
	type RelationIndexItem
} from '../item-relation-index';

/**
 * Item relations (spec 070): the reader of an item's `relations` list and the directory-wide
 * index behind the item-page sections, the alternatives pages and `/items.json`.
 *
 * Run with: `pnpm --filter @ever-works/web test:unit`
 */

describe('readItemRelations', () => {
	it('reads nothing from a missing, empty or non-list value', () => {
		for (const value of [undefined, null, [], 'alternative_to', 42, { type: 'alternative_to', name: 'Flowpilot' }]) {
			assert.deepEqual(readItemRelations(value), [], String(value));
		}
	});

	it('normalises the type and keeps item, name and an http(s) url', () => {
		const entries = readItemRelations([
			{ type: 'Alternative To', name: '  Flowpilot ', url: 'https://flowpilot.example.com' },
			{ type: 'integrates-with', item: 'acme-chat' },
			{ type: 'built_on', name: 1984 }
		]);
		assert.deepEqual(entries, [
			{ type: 'alternative_to', name: 'Flowpilot', url: 'https://flowpilot.example.com/' },
			{ type: 'integrates_with', item: 'acme-chat' },
			{ type: 'built_on', name: '1984' }
		]);
	});

	it('skips an entry it cannot use, never throws', () => {
		const entries = readItemRelations([
			'alternative_to',
			null,
			['alternative_to'],
			{ name: 'No type' },
			{ type: 'alternative_to' },
			{ type: '???', name: 'Bad type' },
			{ type: 'alternative_to', item: '   ' },
			{ type: 'alternative_to', name: 'x'.repeat(201) },
			{ type: 'replaces', name: 'Kept' }
		]);
		assert.deepEqual(entries, [{ type: 'replaces', name: 'Kept' }]);
	});

	it('drops a url that is not http or https, and ignores unknown keys', () => {
		const entries = readItemRelations([
			{ type: 'alternative_to', name: 'Relaybox', url: 'javascript:alert(1)', note: 'ignored' },
			{ type: 'alternative_to', name: 'Relaybox Two', url: 'not a url' }
		]);
		assert.deepEqual(entries, [
			{ type: 'alternative_to', name: 'Relaybox' },
			{ type: 'alternative_to', name: 'Relaybox Two' }
		]);
	});
});

describe('normalizeRelationType and relationTargetSlug', () => {
	it('reads a type case-insensitively with spaces and hyphens as underscores', () => {
		assert.equal(normalizeRelationType('Open-Source Alternative To'), 'open_source_alternative_to');
		assert.equal(normalizeRelationType('sponsor of'), 'sponsor_of');
		assert.equal(normalizeRelationType('a/b'), null);
		assert.equal(normalizeRelationType(''), null);
	});

	it('slugifies an outside product name', () => {
		assert.equal(relationTargetSlug('Acme Chat'), 'acme-chat');
		assert.equal(relationTargetSlug('Flowpilot.io'), 'flowpilot-io');
		assert.equal(relationTargetSlug('  Café Désk  '), 'cafe-desk');
		assert.equal(relationTargetSlug('東京'), '');
	});

	it('gives no page slug to a name that NFKD lengthens past what the alternatives URL accepts', () => {
		const ligatures = 'ﬃ'.repeat(84);
		assert.equal(readItemRelations([{ type: 'alternative_to', name: ligatures }])[0]?.name, ligatures);
		assert.equal(relationTargetSlug(ligatures), '');
		assert.equal(relationTargetSlug('ﬃ'.repeat(83)), 'ffi'.repeat(83));
		const index = buildRelationIndex([{ slug: 'relaybox', relations: [{ type: 'alternative_to', name: ligatures }] }]);
		assert.equal(index.outgoing('relaybox')[0]?.target.key, null);
		assert.deepEqual(index.alternativeTargets(), []);
	});
});

const directory: RelationIndexItem[] = [
	{
		slug: 'relaybox',
		name: 'Relaybox',
		relations: [
			{ type: 'open_source_alternative_to', name: 'Flowpilot', url: 'https://flowpilot.example.com' },
			{ type: 'alternative_to', item: 'taskmill' },
			{ type: 'integrates_with', item: 'acme-chat' },
			{ type: 'built_on', name: 'Nodeish', url: 'https://nodeish.example.com' },
			{ type: 'alternative_to', item: 'relaybox' },
			{ type: 'Alternative-To', item: 'taskmill' },
			{ type: 'sponsor_of', name: 'Open Fund' }
		]
	},
	{
		slug: 'zapflow',
		name: 'Zapflow',
		featured: true,
		relations: [
			{ type: 'alternative_to', name: 'flowpilot' },
			{ type: 'competitor_of', item: 'relaybox' }
		]
	},
	{ slug: 'taskmill', name: 'Taskmill' },
	{ slug: 'acme-chat', name: 'Acme Chat', relations: [{ type: 'fork_of', item: 'missing-item' }] },
	{
		slug: 'mill-fork',
		name: 'Mill Fork',
		relations: [
			{ type: 'fork_of', item: 'taskmill' },
			{ type: 'alternative_to', item: 'gone', name: 'Old Tool' },
			{ type: 'replaces', name: 'Acme Chat' }
		]
	},
	{ slug: 'plain', name: 'Plain' }
];

describe('buildRelationIndex', () => {
	const index = buildRelationIndex(directory);

	it('resolves items, outside products, the fallback name and skips self and duplicate relations', () => {
		assert.deepEqual(
			index.outgoing('relaybox').map((relation) => [relation.type, relation.target.itemSlug ?? relation.target.name]),
			[
				['open_source_alternative_to', 'Flowpilot'],
				['alternative_to', 'taskmill'],
				['integrates_with', 'acme-chat'],
				['built_on', 'Nodeish'],
				['sponsor_of', 'Open Fund']
			]
		);
		assert.deepEqual(index.outgoing('acme-chat'), [], 'an unknown item with no name is skipped');
		const fallback = index.outgoing('mill-fork').find((relation) => relation.type === 'alternative_to');
		assert.deepEqual(fallback?.target, { name: 'Old Tool', key: 'old-tool' });
		const byName = index.outgoing('mill-fork').find((relation) => relation.type === 'replaces');
		assert.equal(byName?.target.itemSlug, 'acme-chat', 'a name whose slug is an item slug is that item');
		assert.deepEqual(index.outgoing('plain'), []);
	});

	it('lists every item pointing at an outside product on its alternatives page, featured first', () => {
		const page = index.alternatives('flowpilot');
		assert.ok(page);
		assert.equal(page.target.name, 'Flowpilot');
		assert.equal(page.target.url, 'https://flowpilot.example.com/');
		assert.deepEqual(page.alternatives, [
			{ slug: 'zapflow', openSource: false },
			{ slug: 'relaybox', openSource: true }
		]);
	});

	it('lists alternatives of an item in both directions', () => {
		assert.deepEqual(index.alternatives('taskmill')?.alternatives, [{ slug: 'relaybox', openSource: false }]);
		assert.deepEqual(index.alternatives('relaybox')?.alternatives, [{ slug: 'taskmill', openSource: false }]);
		assert.equal(index.alternatives('plain'), null);
		assert.equal(index.alternatives('nodeish'), null, 'built_on feeds no alternatives page');
	});

	it('indexes the targets, most alternatives first', () => {
		assert.deepEqual(index.alternativeTargets(), [
			{ key: 'flowpilot', name: 'Flowpilot', isItem: false, count: 2 },
			{ key: 'old-tool', name: 'Old Tool', isItem: false, count: 1 },
			{ key: 'relaybox', name: 'Relaybox', isItem: true, count: 1 },
			{ key: 'taskmill', name: 'Taskmill', isItem: true, count: 1 }
		]);
	});

	it('finds an item whose slug has capitals by its name and by a lowercase slug', () => {
		const mixedCase = buildRelationIndex([
			{ slug: 'Flowpilot', name: 'Flowpilot' },
			{ slug: 'relaybox', name: 'Relaybox', relations: [{ type: 'alternative_to', name: 'Flowpilot' }] },
			{ slug: 'taskmill', name: 'Taskmill', relations: [{ type: 'integrates_with', item: 'flowpilot' }] }
		]);
		assert.equal(mixedCase.outgoing('relaybox')[0]?.target.itemSlug, 'Flowpilot');
		assert.equal(mixedCase.outgoing('taskmill')[0]?.target.itemSlug, 'Flowpilot');
		assert.deepEqual(mixedCase.alternatives('Flowpilot')?.alternatives, [{ slug: 'relaybox', openSource: false }]);
	});

	it('is built once per item list', () => {
		assert.equal(getRelationIndex(directory), getRelationIndex(directory));
	});
});

describe('itemRelationSections', () => {
	const index = buildRelationIndex(directory);

	it('groups what the item declares and what points at it, in display order', () => {
		const sections = itemRelationSections(index, 'relaybox');
		assert.deepEqual(
			sections.map((section) => [section.kind, section.links.map((link) => link.itemSlug ?? link.name)]),
			[
				['ALTERNATIVE_TO', ['taskmill']],
				['OPEN_SOURCE_ALTERNATIVE_TO', ['Flowpilot']],
				['COMPETITORS', ['zapflow']],
				['INTEGRATES_WITH', ['acme-chat']],
				['BUILT_ON', ['Nodeish']],
				['RELATED', ['Open Fund']]
			]
		);
		const flowpilot = sections[1].links[0];
		assert.deepEqual(flowpilot, {
			name: 'Flowpilot',
			url: 'https://flowpilot.example.com/',
			alternativesKey: 'flowpilot'
		});
	});

	it('shows incoming relations with their own headings and a symmetric type on both pages', () => {
		assert.deepEqual(
			itemRelationSections(index, 'taskmill').map((section) => [section.kind, section.links.map((link) => link.name)]),
			[
				['ALTERNATIVES', ['Relaybox']],
				['FORKS_OF_ITEM', ['Mill Fork']]
			]
		);
		assert.deepEqual(
			itemRelationSections(index, 'zapflow').find((section) => section.kind === 'COMPETITORS')?.links,
			[{ name: 'Relaybox', itemSlug: 'relaybox' }]
		);
		assert.deepEqual(
			itemRelationSections(index, 'acme-chat').map((section) => section.kind),
			['INTEGRATES_WITH', 'REPLACED_BY']
		);
	});

	it('shows a custom type named like an object property under Related on both pages', () => {
		const custom = buildRelationIndex([
			{ slug: 'alpha', name: 'Alpha', relations: [{ type: 'constructor', item: 'beta' }] },
			{ slug: 'beta', name: 'Beta', relations: [{ type: '__proto__', item: 'alpha' }] }
		]);
		for (const slug of ['alpha', 'beta']) {
			const kinds = itemRelationSections(custom, slug).map((section) => section.kind);
			assert.deepEqual(kinds, ['RELATED'], slug);
		}
	});

	it('has no section for an item without relations', () => {
		assert.deepEqual(itemRelationSections(index, 'plain'), []);
		assert.deepEqual(itemRelationSections(buildRelationIndex([{ slug: 'solo', name: 'Solo' }]), 'solo'), []);
	});
});

describe('relationLinkKey', () => {
	it('keeps an item slug, a page key and an outside name apart when they spell the same', () => {
		const keys = [
			relationLinkKey({ name: 'Relaybox', itemSlug: 'relaybox' }),
			relationLinkKey({ name: 'Relaybox', alternativesKey: 'relaybox' }),
			relationLinkKey({ name: 'relaybox' })
		];
		assert.equal(new Set(keys).size, 3);
	});
});

describe('publishedRelations', () => {
	it('publishes item targets by slug and outside products by name and url', () => {
		const index = buildRelationIndex(directory);
		assert.deepEqual(publishedRelations(index, 'relaybox'), [
			{ type: 'open_source_alternative_to', name: 'Flowpilot', url: 'https://flowpilot.example.com/' },
			{ type: 'alternative_to', item: 'taskmill' },
			{ type: 'integrates_with', item: 'acme-chat' },
			{ type: 'built_on', name: 'Nodeish', url: 'https://nodeish.example.com/' },
			{ type: 'sponsor_of', name: 'Open Fund' }
		]);
		assert.deepEqual(publishedRelations(index, 'plain'), []);
	});
});
