import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { filterBySearch } from '../../../components/shared-card/utils/filter-utils';
import type { ItemData } from '../../content';
import { filterItems } from '../../utils';
import { MAX_SEARCH_TERMS, itemMatchesSearch, parseSearchTerms, type SearchableItem } from '../item-search';

/** Run with: `npx tsx --test apps/web/lib/utils/__tests__/item-search.spec.ts` */
const item: SearchableItem = {
	name: 'Café Timer',
	description: 'Track the time you spend on projects',
	category: [{ id: 'productivity-tools', name: 'Productivity Tools' }],
	tags: [
		{ id: 'open-source', name: 'Open Source' },
		{ id: 'cli', name: 'CLI' }
	]
};

const matches = (searchTerm: string, target: SearchableItem = item) =>
	itemMatchesSearch(target, parseSearchTerms(searchTerm));

describe('parseSearchTerms', () => {
	it('lowercases, strips accents and splits on whitespace only', () => {
		assert.deepEqual(parseSearchTerms('  Café   NODE.js c++ '), ['cafe', 'node.js', 'c++']);
	});

	it('drops repeated words and empty input', () => {
		assert.deepEqual(parseSearchTerms('time Time TIME'), ['time']);
		assert.deepEqual(parseSearchTerms('   '), []);
		assert.deepEqual(parseSearchTerms(undefined), []);
		assert.deepEqual(parseSearchTerms(null), []);
	});

	it('keeps at most MAX_SEARCH_TERMS words', () => {
		const words = Array.from({ length: 30 }, (_, i) => `w${i}`).join(' ');
		assert.equal(parseSearchTerms(words).length, MAX_SEARCH_TERMS);
	});

	it('ignores text past the length limit', () => {
		assert.deepEqual(parseSearchTerms(`a ${'x'.repeat(500)}`).length, 2);
		assert.ok(parseSearchTerms(`${'x'.repeat(500)}`)[0].length <= 200);
	});
});

describe('itemMatchesSearch: results that must keep matching', () => {
	it('matches a phrase found in the name', () => {
		assert.equal(matches('cafe timer'), true);
		assert.equal(matches('Timer'), true);
	});

	it('matches a phrase found in the description', () => {
		assert.equal(matches('time you spend'), true);
	});

	it('matches every item for an empty search', () => {
		assert.equal(matches(''), true);
		assert.equal(matches('   '), true);
	});

	it('does not match text that is nowhere in the item', () => {
		assert.equal(matches('spreadsheet'), false);
	});

	it('keeps punctuation inside a word: c++ does not match every item with a c', () => {
		assert.equal(matches('c++'), false);
		assert.equal(matches('c++', { ...item, name: 'C++ Profiler' }), true);
	});
});

describe('itemMatchesSearch: new matches', () => {
	it('ignores accents on either side', () => {
		assert.equal(matches('cafe'), true);
		assert.equal(matches('café'), true);
		assert.equal(matches('timer', { ...item, name: 'TÍMER' }), true);
	});

	it('matches words that are not next to each other', () => {
		assert.equal(matches('timer projects'), true);
		assert.equal(matches('projects timer'), true);
	});

	it('needs every word to match', () => {
		assert.equal(matches('timer spreadsheet'), false);
	});

	it('matches tag and category names, including object and string forms', () => {
		assert.equal(matches('open source'), true);
		assert.equal(matches('cli'), true);
		assert.equal(matches('productivity'), true);
		assert.equal(matches('timer cli'), true);
		assert.equal(matches('rust', { ...item, tags: ['rust', 'cli'] }), true);
		assert.equal(matches('rust', { ...item, tags: ['go'] }), false);
		assert.equal(matches('tools', { ...item, category: 'dev-tools' }), true);
	});

	it('does not fail on missing or malformed fields', () => {
		assert.equal(matches('timer', { name: 'Timer' }), true);
		assert.equal(matches('timer', { name: undefined, description: undefined }), false);
		assert.equal(matches('x', { name: 'x', tags: [{}] as SearchableItem['tags'] }), true);
	});

	it('folds ASCII and non-ASCII fields the same way', () => {
		assert.equal(matches('kafe', { name: 'KAFE' }), true);
		assert.equal(matches('cafe', { name: 'CAFÉ' }), true);
		assert.equal(matches('file', { name: 'ﬁle manager' }), true);
		assert.equal(matches('abc', { name: 'ＡＢＣ' }), true);
		assert.equal(matches('istanbul', { name: 'İstanbul guide' }), true);
	});
});

describe('the card grid client filter uses the same matcher', () => {
	// SharedCard runs `filterBySearch` again on the items a page already passed through
	// `filterItems`; with the old phrase-only rule it hid every item found by a tag, a category
	// or words in another order.
	const items = [
		{ ...item, id: '1', slug: 'cafe-timer' },
		{ ...item, id: '2', slug: 'other', name: 'Other', description: 'Nothing here', tags: [], category: [] }
	] as unknown as ItemData[];

	it('keeps what filterItems found', () => {
		for (const q of ['open source', 'projects timer', 'cafe', 'productivity cli']) {
			assert.deepEqual(
				filterBySearch(items, q).map((it) => it.slug),
				filterItems(items, { searchTerm: q }).map((it) => it.slug),
				q
			);
			assert.deepEqual(
				filterBySearch(items, q).map((it) => it.slug),
				['cafe-timer'],
				q
			);
		}
	});

	it('leaves the list alone for an empty search', () => {
		assert.equal(filterBySearch(items, '').length, 2);
		assert.equal(filterBySearch(items, '   ').length, 2);
	});
});
