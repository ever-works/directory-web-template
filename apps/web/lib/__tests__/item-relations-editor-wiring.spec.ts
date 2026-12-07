import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { describe, it } from 'node:test';

import { KNOWN_RELATION_TYPES } from '../item-relations';
import {
	RELATION_TYPE_LABEL_KEYS,
	createRelationNameReader
} from '../../components/item-relations-editor/relation-labels';

/**
 * The relations editor (spec 071) is wired into the submit wizard and the admin item editor: both
 * show the relations the editor can write back, send the edited list with the item, and keep the
 * other stored entries out of reach. Every string it uses exists in all 21 locales.
 *
 * Run with: `pnpm --filter @ever-works/web test:unit`
 */

const WEB_ROOT = path.resolve(__dirname, '../..');

function read(relativePath: string): string {
	return fs.readFileSync(path.join(WEB_ROOT, relativePath), 'utf8');
}

function messages(locale: string): Record<string, Record<string, string>> {
	return JSON.parse(read(`messages/${locale}.json`));
}

describe('relations editor', () => {
	const editor = read('components/item-relations-editor/item-relations-editor.tsx');
	const picker = read('components/item-relations-editor/relation-item-picker.tsx');

	it('checks each addition with the rules the routes apply', () => {
		assert.match(editor, /checkRelationToAdd\(candidate, value, \{ items: lookup, selfSlug \}\)/);
		assert.match(editor, /<option key=\{type\} value=\{type\}>/);
		assert.match(editor, /KNOWN_RELATION_TYPES\.map\(/);
	});

	it('never lets Enter submit the form around it', () => {
		assert.match(editor, /if \(event\.key !== 'Enter'\) return;\s*event\.preventDefault\(\);/);
		assert.match(picker, /if \(event\.key === 'Enter'\) \{\s*event\.preventDefault\(\);/);
		const buttons = editor.match(/<button\s+type="button"/g) ?? [];
		assert.equal(buttons.length, 2, 'remove and add are plain buttons');
	});

	it('names every remove button after the relation it removes', () => {
		assert.match(editor, /aria-label=\{t\('REMOVE', \{ name \}\)\}/);
	});

	it('shows the kept and unreadable notices and leaves an unreadable value alone', () => {
		assert.match(editor, /if \(unreadable\) \{\s*return \(/);
		assert.match(editor, /t\('KEPT', \{ count: keptCount \}\)/);
	});
});

describe('relation labels', () => {
	it('has a label for every relation type the renderer reads', () => {
		assert.deepEqual(Object.keys(RELATION_TYPE_LABEL_KEYS).sort(), [...KNOWN_RELATION_TYPES].sort());
		const english = messages('en').itemRelations;
		for (const key of Object.values(RELATION_TYPE_LABEL_KEYS)) {
			assert.ok(english[key], key);
		}
	});

	it("names an item by the directory's name for it, and an outside product by the name written", () => {
		const readName = createRelationNameReader([{ slug: 'Relaybox', name: 'Relaybox Cloud' }]);
		assert.equal(readName({ type: 'alternative_to', item: 'relaybox' }), 'Relaybox Cloud');
		assert.equal(readName({ type: 'alternative_to', item: 'taskmill' }), 'taskmill');
		assert.equal(readName({ type: 'built_on', name: 'Corekit', url: 'https://corekit.example.com' }), 'Corekit');
	});
});

describe('itemRelationsEditor strings', () => {
	const english = messages('en').itemRelationsEditor;
	const used = [
		read('components/item-relations-editor/item-relations-editor.tsx'),
		read('components/item-relations-editor/relation-item-picker.tsx')
	].join('\n');

	it('has every key the editor uses', () => {
		const keys = new Set([...used.matchAll(/\bt\('([A-Z_]+)'/g), ...used.matchAll(/: '(ERROR_[A-Z_]+)'/g)].map((match) => match[1]));
		for (const key of ['ERROR_PICK_ITEM', 'ERROR_NAME_REQUIRED']) keys.add(key);
		assert.ok(keys.size >= 20, `${keys.size} keys found`);
		for (const key of keys) {
			assert.ok(english[key], key);
		}
	});

	it('translates every key in each of the 21 locales with the same placeholders', () => {
		const locales = fs.readdirSync(path.join(WEB_ROOT, 'messages')).filter((file) => file.endsWith('.json'));
		assert.equal(locales.length, 21);
		for (const file of locales) {
			const locale = path.basename(file, '.json');
			const strings = messages(locale).itemRelationsEditor ?? {};
			assert.deepEqual(Object.keys(strings).sort(), Object.keys(english).sort(), locale);
			for (const key of Object.keys(english)) {
				assert.ok(typeof strings[key] === 'string' && strings[key].trim(), `${locale}: ${key}`);
				const placeholders = (english[key].match(/\{\w+\}/g) ?? []).sort();
				const translated = (strings[key].match(/\{\w+\}/g) ?? []).sort();
				assert.deepEqual(translated, placeholders, `${locale}: ${key} placeholders`);
			}
		}
	});
});
