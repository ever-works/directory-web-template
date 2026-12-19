import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import { join, relative } from 'node:path';
import { describe, it } from 'node:test';

/**
 * A card prints `engagement?.views ?? 0`, so a page that draws cards without asking for their counts
 * says 0 views, votes and comments for every item, and nothing fails. The collection, favorites,
 * alternatives and item pages did. Every file that draws an item card has to ask for the counts, or be
 * listed here with the reason it does not.
 */
const WEB_ROOT = join(__dirname, '..', '..');

/** The card is `components/item.tsx`, imported by alias or by relative path, at once or on demand. */
const IMPORTS_CARD = /(from |import\()['"](@\/components|\.\.?)\/item['"]/;

const DRAWS_CARDS_WITHOUT_ASKING = [
	// Draws what the listing hands it: globals-client, collection-detail and useServerInfiniteLoading ask.
	'components/shared-card/shared-card-grid.tsx',
	// Not used by any page.
	'components/item-detail/similar-items-section.tsx'
];

function componentFiles(dir: string): string[] {
	return readdirSync(join(WEB_ROOT, dir), { recursive: true, encoding: 'utf8' })
		.filter((file) => file.endsWith('.tsx'))
		.map((file) => join(WEB_ROOT, dir, file));
}

describe('item cards and their engagement counts (spec 020)', () => {
	it('every file that draws an item card asks for the counts', () => {
		const drawing = [...componentFiles('app'), ...componentFiles('components')].filter((file) =>
			IMPORTS_CARD.test(readFileSync(file, 'utf8'))
		);
		const paths = drawing.map((file) => relative(WEB_ROOT, file).replaceAll('\\', '/'));
		const withoutCounts = paths.filter(
			(path) => !/\buseItemEngagement\(/.test(readFileSync(join(WEB_ROOT, path), 'utf8'))
		);
		assert.deepEqual(withoutCounts.sort(), [...DRAWS_CARDS_WITHOUT_ASKING].sort());
	});

	it('a collection asks for the counts of its items before it sorts them', () => {
		const source = readFileSync(join(WEB_ROOT, 'components/collections/collection-detail.tsx'), 'utf8');
		const asks = source.indexOf('useItemEngagement(props.items)');
		assert.notEqual(asks, -1);
		assert.ok(asks < source.indexOf('sortItems(filtered, sortBy)'));
	});

	it('the favorites page asks for no counts without a signed-in user, whose favorites can still be cached', () => {
		const source = readFileSync(join(WEB_ROOT, 'components/favorites/favorites-client.tsx'), 'utf8');
		const conditions = [...source.matchAll(/useItemEngagement\(\w+(?:, \{\s*enabled: ([^}]*?)\s*\})?\)/g)].map(
			(call) => call[1]
		);
		assert.deepEqual(conditions, ['isSignedIn', 'isSignedIn && favoriteItems.length > 0', 'showsPopularItems']);
		assert.match(source, /const isSignedIn = Boolean\(user\?\.id\);/);
		assert.match(source, /const showsPopularItems = isSignedIn && /);
	});
});
