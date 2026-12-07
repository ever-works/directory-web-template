import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { readItemRelations } from '../item-relations';
import {
	MAX_EDITED_RELATIONS,
	checkEditedRelations,
	checkRelationToAdd,
	createRelationItemLookup,
	relationEditErrorMessage,
	splitStoredRelations,
	submissionSelfSlugs,
	toRelationTargetOptions,
	type RelationEditContext
} from '../item-relations-edit';

/**
 * Relations written from the editors (spec 072): what an editor shows of a stored list, what it
 * keeps as written, and the checks the API routes apply to what it sends.
 *
 * Run with: `pnpm --filter @ever-works/web test:unit`
 */

const items = createRelationItemLookup(['taskmill', 'Relaybox', 'acme-chat']);
const context: RelationEditContext = { items, selfSlugs: ['flowpilot'] };

function changedRelations(sent: unknown, stored: unknown = undefined, ctx: RelationEditContext = context): unknown[] {
	const result = checkEditedRelations(sent, stored, ctx);
	assert.equal(result.ok, true, JSON.stringify(result));
	assert.ok(result.ok && result.changed, 'the relations changed');
	return result.changed ? result.relations : [];
}

function refusal(sent: unknown, stored: unknown = undefined, ctx: RelationEditContext = context) {
	const result = checkEditedRelations(sent, stored, ctx);
	assert.equal(result.ok, false, JSON.stringify(result));
	return result.ok ? null : result.error;
}

describe('splitStoredRelations', () => {
	it('shows nothing and keeps nothing for a missing value', () => {
		for (const value of [undefined, null]) {
			assert.deepEqual(splitStoredRelations(value), { edited: [], kept: [], unreadable: false });
		}
	});

	it('marks a value that is not a list as unreadable', () => {
		for (const value of ['alternative_to', 42, { type: 'alternative_to', item: 'taskmill' }]) {
			assert.equal(splitStoredRelations(value).unreadable, true, JSON.stringify(value));
		}
	});

	it('shows the entries it can write back and keeps every other entry as written', () => {
		const custom = { type: 'sponsored_by', name: 'Relaybox' };
		const withNote = { type: 'alternative_to', item: 'taskmill', note: 'since 2024' };
		const both = { type: 'replaces', item: 'taskmill', name: 'Taskmill' };
		const badUrl = { type: 'built_on', name: 'Corekit', url: 'ftp://corekit.example.com' };
		const notMapping = 'alternative_to';
		const split = splitStoredRelations([
			{ type: 'Alternative To', item: 'taskmill' },
			custom,
			{ type: 'integrates-with', name: ' Relaybox  Cloud ', url: ' https://relaybox.example.com ' },
			withNote,
			both,
			badUrl,
			notMapping,
			{ type: 'fork_of', name: 'Corekit', url: '' }
		]);
		assert.deepEqual(split.edited, [
			{ type: 'alternative_to', item: 'taskmill' },
			{ type: 'integrates_with', name: 'Relaybox Cloud', url: 'https://relaybox.example.com' },
			{ type: 'fork_of', name: 'Corekit' }
		]);
		assert.deepEqual(split.kept, [custom, withNote, both, badUrl, notMapping]);
		assert.equal(split.unreadable, false);
	});
});

describe('checkEditedRelations', () => {
	it('leaves the stored value untouched when the list sent is the one shown', () => {
		const stored = [
			{ type: 'Alternative To', item: 'taskmill' },
			{ type: 'sponsored_by', name: 'Relaybox' }
		];
		const shown = splitStoredRelations(stored).edited;
		assert.deepEqual(checkEditedRelations(shown, stored, context), { ok: true, changed: false });
		assert.deepEqual(checkEditedRelations([], undefined, context), { ok: true, changed: false });
	});

	it('leaves the stored value untouched when it is sent back as read', () => {
		const stored = [
			{ type: 'alternative_to', item: 'taskmill' },
			{ type: 'integrates_with', name: 'Acme Chat', note: 'kept' },
			{ type: 'sponsored_by', name: 'Relaybox' }
		];
		const echoed = JSON.parse(JSON.stringify(stored));
		assert.deepEqual(checkEditedRelations(echoed, stored, context), { ok: true, changed: false });
		const notAList = { type: 'alternative_to', item: 'taskmill' };
		const echoedInAnotherOrder = { item: 'taskmill', type: 'alternative_to' };
		assert.deepEqual(checkEditedRelations(echoedInAnotherOrder, notAList, context), { ok: true, changed: false });
	});

	it('writes a kept entry sent back with the list once, after the edited entries', () => {
		const withNote = { type: 'integrates_with', name: 'Acme Chat', note: 'kept' };
		const custom = { type: 'sponsored_by', name: 'Relaybox' };
		const relations = changedRelations(
			[withNote, { type: 'alternative_to', item: 'taskmill' }, custom, { type: 'replaces', name: 'Corekit' }],
			[{ type: 'alternative_to', item: 'taskmill' }, withNote, custom]
		);
		assert.deepEqual(relations, [
			{ type: 'alternative_to', item: 'taskmill' },
			{ type: 'replaces', name: 'Corekit' },
			withNote,
			custom
		]);
	});

	it('points a refusal at the entry as placed in the list sent, kept entries included', () => {
		const custom = { type: 'sponsored_by', name: 'Relaybox' };
		const error = refusal([custom, { type: 'alternative_to', item: 'draft-item' }], [custom]);
		assert.deepEqual(error, { code: 'UNKNOWN_ITEM', index: 1 });
		const unreadable = refusal([custom, { type: 'alternative_to' }], [custom]);
		assert.equal(unreadable?.index, 1);
	});

	it('writes the new list first and every kept entry after it, unchanged', () => {
		const kept = { type: 'sponsored_by', name: 'Relaybox', note: 'kept' };
		const relations = changedRelations(
			[
				{ type: 'alternative_to', item: 'TASKMILL' },
				{ type: 'built_on', name: 'Corekit', url: 'https://corekit.example.com' }
			],
			[kept]
		);
		assert.deepEqual(relations, [
			{ type: 'alternative_to', item: 'taskmill' },
			{ type: 'built_on', name: 'Corekit', url: 'https://corekit.example.com' },
			kept
		]);
	});

	it('drops an entry the editor removed and keeps the others', () => {
		const stored = [
			{ type: 'alternative_to', item: 'taskmill' },
			{ type: 'integrates_with', item: 'acme-chat' },
			{ type: 'sponsored_by', name: 'Relaybox' }
		];
		const relations = changedRelations([{ type: 'integrates_with', item: 'acme-chat' }], stored);
		assert.deepEqual(relations, [
			{ type: 'integrates_with', item: 'acme-chat' },
			{ type: 'sponsored_by', name: 'Relaybox' }
		]);
		assert.deepEqual(changedRelations([], [{ type: 'replaces', name: 'Corekit' }]), []);
	});

	it('refuses a new relation to an item that is not public, but keeps one already stored', () => {
		assert.deepEqual(refusal([{ type: 'alternative_to', item: 'draft-item' }]), { code: 'UNKNOWN_ITEM', index: 0 });
		const stored = [{ type: 'alternative_to', item: 'deleted-item' }];
		const relations = changedRelations(
			[
				{ type: 'alternative_to', item: 'deleted-item' },
				{ type: 'replaces', name: 'Corekit' }
			],
			stored
		);
		assert.deepEqual(relations, [
			{ type: 'alternative_to', item: 'deleted-item' },
			{ type: 'replaces', name: 'Corekit' }
		]);
	});

	it('refuses a relation to the item itself, by slug or by a name with its slug', () => {
		const editing: RelationEditContext = { items, selfSlugs: ['taskmill'] };
		assert.deepEqual(refusal([{ type: 'alternative_to', item: 'taskmill' }], undefined, editing), {
			code: 'SELF',
			index: 0
		});
		assert.deepEqual(refusal([{ type: 'alternative_to', name: 'TaskMill' }], undefined, editing), {
			code: 'SELF',
			index: 0
		});
		assert.deepEqual(refusal([{ type: 'competitor_of', name: 'Flowpilot' }]), { code: 'SELF', index: 0 });
	});

	it('refuses the same type and target twice, a name with an item slug counting as that item', () => {
		assert.deepEqual(
			refusal([
				{ type: 'alternative_to', item: 'relaybox' },
				{ type: 'alternative_to', name: 'Relaybox' }
			]),
			{ code: 'DUPLICATE', index: 1 }
		);
		assert.deepEqual(
			refusal([
				{ type: 'built_on', name: 'Corekit' },
				{ type: 'built_on', name: 'corekit', url: 'https://corekit.example.com' }
			]),
			{ code: 'DUPLICATE', index: 1 }
		);
		const relations = changedRelations([
			{ type: 'alternative_to', item: 'taskmill' },
			{ type: 'competitor_of', item: 'taskmill' }
		]);
		assert.equal(relations.length, 2, 'another type to the same target is a new relation');
	});

	it('refuses a new relation that repeats a kept entry, and keeps a kept entry the list already repeats', () => {
		const withNote = { type: 'integrates_with', name: 'Acme Chat', note: 'kept' };
		const custom = { type: 'sponsored_by', name: 'Relaybox' };
		const repeat = [{ type: 'integrates_with', item: 'acme-chat' }];
		assert.deepEqual(refusal(repeat, [withNote, custom]), { code: 'DUPLICATE', index: 0 });
		const stored = [{ type: 'integrates_with', item: 'acme-chat' }, withNote];
		const added = { type: 'replaces', name: 'Corekit' };
		assert.deepEqual(changedRelations([...repeat, added], stored), [...repeat, added, withNote]);
		assert.deepEqual(changedRelations([{ type: 'integrates_with', item: 'relaybox' }], [custom]), [
			{ type: 'integrates_with', item: 'Relaybox' },
			custom
		]);
	});

	it('refuses a stored relation sent twice, and keeps a stored list that already repeats one', () => {
		const stored = { type: 'alternative_to', item: 'taskmill' };
		assert.deepEqual(refusal([stored, { ...stored }, { ...stored }], [stored]), { code: 'DUPLICATE', index: 1 });
		const added = { type: 'replaces', name: 'Corekit' };
		assert.deepEqual(changedRelations([stored, stored, added], [stored, stored]), [stored, stored, added]);
	});

	it('refuses an entry the renderer would drop', () => {
		const cases: Array<[unknown, string]> = [
			['alternative_to', 'INVALID_ENTRY'],
			[{ type: 'sponsored_by', name: 'Relaybox' }, 'UNKNOWN_TYPE'],
			[{ type: '???', name: 'Relaybox' }, 'UNKNOWN_TYPE'],
			[{ type: 'alternative_to' }, 'INVALID_TARGET'],
			[{ type: 'alternative_to', item: 'taskmill', name: 'Taskmill' }, 'INVALID_TARGET'],
			[{ type: 'alternative_to', name: 'x'.repeat(201) }, 'INVALID_TARGET'],
			[{ type: 'alternative_to', name: 'Relaybox Two', url: 'javascript:alert(1)' }, 'INVALID_URL'],
			[{ type: 'alternative_to', name: 'Relaybox Two', url: 'relaybox.example.com' }, 'INVALID_URL'],
			[{ type: 'alternative_to', name: 'Relaybox Two', url: `https://a.example.com/${'x'.repeat(2048)}` }, 'INVALID_URL']
		];
		for (const [entry, code] of cases) {
			assert.deepEqual(refusal([entry]), { code, index: 0 }, JSON.stringify(entry));
		}
		assert.deepEqual(refusal({ type: 'alternative_to', item: 'taskmill' }), { code: 'NOT_A_LIST' });
	});

	it('refuses a list that grows past the limit, and lets a longer stored list shrink', () => {
		const tooMany = Array.from({ length: MAX_EDITED_RELATIONS + 1 }, (_, index) => ({
			type: 'integrates_with',
			name: `Tool ${index}`
		}));
		assert.deepEqual(refusal(tooMany), { code: 'TOO_MANY' });
		const stored = [...tooMany, { type: 'integrates_with', name: 'Tool extra' }];
		const relations = changedRelations(tooMany, stored);
		assert.equal(relations.length, MAX_EDITED_RELATIONS + 1);
	});

	it('reads null as no relations: nothing is written on a create, the shown entries go on an update', () => {
		const kept = { type: 'sponsored_by', name: 'Relaybox' };
		assert.deepEqual(checkEditedRelations(null, undefined, context), { ok: true, changed: false });
		assert.deepEqual(changedRelations(null, [{ type: 'alternative_to', item: 'taskmill' }, kept]), [kept]);
	});

	it('refuses to change relations stored as something other than a list', () => {
		const stored = { type: 'alternative_to', item: 'taskmill' };
		assert.deepEqual(refusal([{ type: 'replaces', name: 'Corekit' }], stored), { code: 'UNREADABLE_STORED' });
		assert.deepEqual(checkEditedRelations([], stored, context), { ok: true, changed: false });
	});

	it('only writes relations the renderer reads back the same', () => {
		const relations = changedRelations([
			{ type: 'open_source_alternative_to', name: 'Relaybox Cloud', url: 'https://relaybox.example.com' },
			{ type: 'fork_of', item: 'acme-chat' },
			{ type: 'replaces', name: '1984' }
		]);
		assert.deepEqual(readItemRelations(relations), [
			{ type: 'open_source_alternative_to', name: 'Relaybox Cloud', url: 'https://relaybox.example.com/' },
			{ type: 'fork_of', item: 'acme-chat' },
			{ type: 'replaces', name: '1984' }
		]);
	});
});

describe('checkRelationToAdd', () => {
	it('gives the relation to add with the item slug as the directory spells it', () => {
		assert.deepEqual(checkRelationToAdd({ type: 'integrates_with', item: 'relaybox' }, [], context), {
			ok: true,
			relation: { type: 'integrates_with', item: 'Relaybox' }
		});
	});

	it('gives the reason a relation cannot be added', () => {
		const current = [{ type: 'alternative_to' as const, item: 'taskmill' }];
		assert.deepEqual(checkRelationToAdd({ type: 'alternative_to', name: 'Taskmill' }, current, context), {
			ok: false,
			code: 'DUPLICATE'
		});
		assert.deepEqual(checkRelationToAdd({ type: 'alternative_to', name: '' }, current, context), {
			ok: false,
			code: 'INVALID_TARGET'
		});
		const full = Array.from({ length: MAX_EDITED_RELATIONS }, (_, index) => ({
			type: 'integrates_with' as const,
			name: `Tool ${index}`
		}));
		assert.deepEqual(checkRelationToAdd({ type: 'replaces', name: 'Corekit' }, full, context), {
			ok: false,
			code: 'TOO_MANY'
		});
	});

	it('refuses a relation a kept entry already holds', () => {
		const kept = [{ type: 'integrates_with', name: 'Acme Chat', note: 'kept' }];
		assert.deepEqual(checkRelationToAdd({ type: 'integrates_with', item: 'acme-chat' }, [], context, kept), {
			ok: false,
			code: 'DUPLICATE'
		});
		assert.equal(checkRelationToAdd({ type: 'replaces', item: 'acme-chat' }, [], context, kept).ok, true);
	});
});

describe('relationEditErrorMessage', () => {
	it('names the entry at fault', () => {
		assert.equal(
			relationEditErrorMessage({ code: 'INVALID_URL', index: 2 }),
			'relations[2]: The website of a relation must be an http or https URL'
		);
		assert.equal(relationEditErrorMessage({ code: 'NOT_A_LIST' }), 'relations must be a list');
	});
});

describe('submissionSelfSlugs', () => {
	const published = toRelationTargetOptions([
		{ slug: 'taskmill', name: 'Taskmill' },
		{ slug: 'Relaybox', name: 'Relaybox' }
	]);

	it('takes the slug of the typed name as the new item itself', () => {
		assert.deepEqual(submissionSelfSlugs('Flow Pilot', published), ['flow-pilot']);
	});

	it('leaves a published item with the same slug pickable, since the submission gets a numbered slug', () => {
		assert.deepEqual(submissionSelfSlugs('TaskMill', published), []);
	});

	it('matches the published slug exactly, as the server does when it numbers a slug', () => {
		assert.deepEqual(submissionSelfSlugs('Relaybox', published), ['relaybox']);
	});

	it('has no self slug before a name is typed', () => {
		assert.deepEqual(submissionSelfSlugs('  ', published), []);
	});
});

describe('toRelationTargetOptions', () => {
	it('gives every item with a slug its name, by name', () => {
		const options = toRelationTargetOptions([
			{ slug: 'taskmill', name: ' Taskmill ' },
			{ slug: 'year-tool', name: 1984 },
			{ slug: 'nameless' },
			{ name: 'No slug' },
			{ slug: 'acme-chat', name: 'Acme Chat' }
		]);
		assert.deepEqual(options, [
			{ slug: 'year-tool', name: '1984' },
			{ slug: 'acme-chat', name: 'Acme Chat' },
			{ slug: 'nameless', name: 'nameless' },
			{ slug: 'taskmill', name: 'Taskmill' }
		]);
	});
});
