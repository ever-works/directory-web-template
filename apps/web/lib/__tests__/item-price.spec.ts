import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, it } from 'node:test';

import { ITEM_PRICE_MAX_LENGTH, itemPriceFullText, itemPriceText } from '../item-price';

/**
 * Run with: `pnpm --filter @ever-works/web test:unit`
 *
 * Spec 064: an item's optional `price` is display text. The rule that decides
 * what is shown is pure and tested directly; the card and the item page import
 * the UI kit and cannot be loaded under `tsx --test`, so their guards read the
 * source (same approach as `cacheable-public-pages.spec.ts`).
 */

const read = (relative: string) => readFileSync(join(__dirname, '../..', relative), 'utf8');

describe('itemPriceText', () => {
	it('returns the price as the data states it', () => {
		assert.equal(itemPriceText('$24.00'), '$24.00');
		assert.equal(itemPriceText('Price on request'), 'Price on request');
		assert.equal(itemPriceText('From €9 a month'), 'From €9 a month');
	});

	it('trims and collapses whitespace, including line breaks from a YAML block', () => {
		assert.equal(itemPriceText('  $24.00 \n'), '$24.00');
		assert.equal(itemPriceText('From\n€9   a month'), 'From €9 a month');
	});

	it('reads an unquoted YAML number', () => {
		assert.equal(itemPriceText(24), '24');
		assert.equal(itemPriceText(24.5), '24.5');
		assert.equal(itemPriceText(0), '0');
	});

	it('is no price for a missing, empty or non-text value', () => {
		for (const value of [undefined, null, '', '   ', '\n', Number.NaN, Infinity, true, {}, [], ['$24']]) {
			assert.equal(itemPriceText(value), null, `${JSON.stringify(value)} is no price`);
		}
	});

	it(`cuts a value longer than ${ITEM_PRICE_MAX_LENGTH} characters with an ellipsis`, () => {
		const long = `${'9'.repeat(60)} USD`;
		const shown = itemPriceText(long);
		assert.ok(shown);
		assert.equal(Array.from(shown).length, ITEM_PRICE_MAX_LENGTH);
		assert.ok(shown.endsWith('…'));
		const exact = 'x'.repeat(ITEM_PRICE_MAX_LENGTH);
		assert.equal(itemPriceText(exact), exact);
	});

	it('counts code points, not UTF-16 units, so a cut never splits a surrogate pair', () => {
		// U+1F4B6 is two UTF-16 units: a `.slice` on the string would leave half of one.
		const shown = itemPriceText('\u{1F4B6}'.repeat(ITEM_PRICE_MAX_LENGTH + 5));
		assert.ok(shown);
		assert.equal(Array.from(shown).length, ITEM_PRICE_MAX_LENGTH);
		assert.doesNotMatch(shown, /[\uD800-\uDBFF](?![\uDC00-\uDFFF])/);
	});
});

describe('itemPriceFullText', () => {
	it('collapses whitespace and never cuts, for the card title', () => {
		const long = 'From €9 a month, billed yearly, or €12 a month billed monthly';
		assert.ok(Array.from(long).length > ITEM_PRICE_MAX_LENGTH);
		assert.equal(itemPriceFullText(`  ${long.replace(/ /g, '\n')} `), long);
		assert.equal(itemPriceFullText(24), '24');
	});

	it('is no price exactly where itemPriceText is none', () => {
		for (const value of [undefined, null, '', '   ', Number.NaN, true, {}, ['$24']]) {
			assert.equal(itemPriceFullText(value), null);
		}
	});
});

describe('the card and the item page show a price only when the item has one', () => {
	const card = read('components/item.tsx');
	const page = read('components/item-detail/item-detail.tsx');

	it('the card reads the cut price and the page the whole one', () => {
		assert.match(card, /const price = itemPriceText\(props\.price\);/);
		assert.match(page, /const price = itemPriceFullText\(meta\.price\);/);
		assert.match(page, /break-words/);
		assert.match(card, /title=\{priceTitle\}/);
		assert.match(card, /const priceTitle = itemPriceFullText\(props\.price\)/);
	});

	it('both render it behind a check, so an item without a price renders as before', () => {
		assert.match(card, /\{price && \(/);
		assert.match(page, /\{price && \(/);
		// The raw field is never rendered directly.
		assert.doesNotMatch(card, /\{props\.price\}/);
		assert.doesNotMatch(page, /\{meta\.price\}/);
	});

	it('publishes no Offer in the Product JSON-LD (the price has no amount or currency)', () => {
		assert.doesNotMatch(page, /offers\s*:/);
		// The JSON-LD itself is built here (`generateProductSchema`).
		assert.doesNotMatch(read('lib/seo/schema.ts'), /offers/);
	});
});
