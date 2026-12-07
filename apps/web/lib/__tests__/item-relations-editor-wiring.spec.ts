import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { describe, it } from 'node:test';

import { KNOWN_RELATION_TYPES } from '../item-relations';
import {
	RELATION_TYPE_LABEL_KEYS,
	createRelationNameReader,
	optionMatches,
	sharedOptionNames
} from '../../components/item-relations-editor/relation-labels';

/**
 * The relations editor (spec 072) is wired into the submit wizard and the admin item editor: both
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

describe('submit wizard', () => {
	it('shows the editor in step 1, fed with the published items the page already loads', () => {
		const form = read('components/directory/details-form.tsx');
		assert.match(form, /toRelationTargetOptions\(listedItems \?\? \[\]\)/);
		assert.equal(form.match(/relationTargets=\{relationTargets\}/g)?.length, 2, 'step 1 and the review step');
		const step = read('components/directory/details-form/steps/basic-info-step.tsx');
		assert.match(step, /<RelationsFields\s+relations=\{formData\.relations\}\s+itemName=\{formData\.name\}/);
		assert.match(step, /setFormData\(\(prev\) => \(\{ \.\.\.prev, relations \}\)\)/);
		const fields = read('components/directory/details-form/components/relations-fields.tsx');
		assert.match(fields, /splitStoredRelations\(relations\)\.edited/);
		assert.match(fields, /useMemo\(\(\) => submissionSelfSlugs\(itemName, options\), \[itemName, options\]\)/);
		assert.match(fields, /selfSlugs=\{selfSlugs\}/);
	});

	it('sends the listed relations with the submission, and nothing when there are none', () => {
		const client = read('components/submit/submit-form-client.tsx');
		assert.match(client, /const relations = splitStoredRelations\(data\.relations\)\.edited;/);
		assert.match(client, /if \(relations\.length > 0\) \{\s*payload\.relations = relations;\s*\}/);
		const sent = client.indexOf('payload.relations = relations');
		const posted = client.indexOf("fetch('/api/client/items'");
		assert.ok(sent > 0 && sent < posted, 'the relations are added before the request is sent');
	});

	it('lists the relations on the review step', () => {
		const review = read('components/directory/details-form/steps/review-step.tsx');
		assert.match(review, /<RelationSummary relations=\{relations\} options=\{relationTargets\} \/>/);
	});

	it('opens the item list over the navigation buttons under the step card', () => {
		const classes = read('components/directory/details-form/validation/form-validators.ts');
		const wrapper = classes.match(/STEP_CARD_CLASSES = \{[\s\S]*?wrapper: '([^']*)'/)?.[1] ?? '';
		const navigation = classes.match(/NAVIGATION_CLASSES = \{[\s\S]*?container: '([^']*)'/)?.[1] ?? '';
		assert.match(navigation, /animate-fade-in-up/, 'the navigation is its own layer once its animation ends');
		assert.match(wrapper, /(^| )z-\d+( |$)/, 'the step card stacks above the navigation that follows it');
	});
});

describe('admin item editor', () => {
	it('starts from the stored relations the editor can show, in create and edit mode', () => {
		const form = read('components/admin/items/multi-step-item-form.tsx');
		assert.match(form, /relations: splitStoredRelations\(item\?\.relations\)\.edited/);
		assert.match(form, /relations: splitStoredRelations\(item\.relations\)\.edited/);
		assert.match(form, /return \{ kept: split\.kept, unreadable: split\.unreadable \};/);
		assert.match(form, /itemSlugs=\{itemSlugs\}\s*storedRelations=\{storedRelations\}/);
		const step = read('components/admin/items/form-steps/classification-step.tsx');
		assert.match(step, /selfSlugs=\{itemSlugs\}/);
	});

	it('treats the stored slug and the slug being typed as the item itself', () => {
		const form = read('components/admin/items/multi-step-item-form.tsx');
		const memo = form.slice(form.indexOf('const itemSlugs = useMemo'), form.indexOf('[itemSlug, storedSlug]);'));
		assert.match(form, /const itemSlug = formData\.basicInfo\.slug;/);
		assert.match(form, /const storedSlug = item\?\.slug;/);
		assert.match(memo, /const slugs = \[itemSlug\];/);
		assert.match(memo, /if \(storedSlug\) \{\s*slugs\.push\(storedSlug\);\s*\}/);
	});

	it('sends the relations on a create, and on an edit only when the editor changed them', () => {
		const form = read('components/admin/items/multi-step-item-form.tsx');
		const submit = form.slice(form.indexOf('function handleFormSubmit'), form.indexOf('onSubmit(combinedData)'));
		assert.match(submit, /const \{ relations, \.\.\.classification \} = formData\.classification;/);
		assert.match(submit, /\.\.\.classification,/);
		assert.doesNotMatch(submit, /\.\.\.formData\.classification/, 'an unchanged list is not sent on an edit');
		assert.match(submit, /const shownRelations = splitStoredRelations\(item\?\.relations\)\.edited;/);
		assert.match(submit, /mode === 'edit' && sameRelations\(relations, shownRelations\)/);
		assert.match(submit, /if \(!relationsUnchanged\) \{\s*combinedData\.relations = relations;\s*\}/);
		const step = read('components/admin/items/form-steps/classification-step.tsx');
		assert.match(step, /relations: EditedRelation\[\];/);
		assert.match(step, /onChange=\{\(relations\) => onChange\(\{ \.\.\.data, relations \}\)\}/);
	});

	it('reads the picker items from the public route, with loading and error states', () => {
		const step = read('components/admin/items/form-steps/classification-step.tsx');
		assert.match(step, /const relationTargets = useRelationTargetOptions\(\);/);
		assert.match(step, /relationTargets\.isPending[\s\S]*relationTargetsStatus = 'loading'/);
		assert.match(step, /relationTargets\.isError[\s\S]*relationTargetsStatus = 'error'/);
		const hook = read('hooks/use-relation-target-options.ts');
		assert.match(hook, /\/api\/items\/relation-targets\?/);
	});

	it('keeps the item dialog open when Escape only closes the picker list', () => {
		const picker = read('components/item-relations-editor/relation-item-picker.tsx');
		assert.match(picker, /if \(event\.key === 'Escape' && open\) \{\s*event\.preventDefault\(\);\s*closeList\(\);/);
		const page = read('app/[locale]/admin/items/page.tsx');
		const handler = page.slice(page.indexOf('const handleKeyDown = (event: KeyboardEvent)'));
		const handled = handler.indexOf('if (event.defaultPrevented) return;');
		const closes = handler.indexOf('closeModal()');
		assert.ok(handled > 0 && handled < closes, 'an Escape a field already handled does not close the dialog');
	});

	it('lists the relations on the review step', () => {
		const review = read('components/admin/items/form-steps/review-step.tsx');
		assert.match(review, /<RelationSummary relations=\{relations\} options=\{relationTargets\.data \?\? \[\]\} \/>/);
	});
});

describe('relations editor', () => {
	const editor = read('components/item-relations-editor/item-relations-editor.tsx');
	const picker = read('components/item-relations-editor/relation-item-picker.tsx');

	it('checks each addition with the rules the routes apply', () => {
		assert.match(editor, /checkRelationToAdd\(candidate, value, \{ items: lookup, selfSlugs \}, kept\)/);
		assert.match(editor, /<option key=\{type\} value=\{type\}>/);
		assert.match(editor, /KNOWN_RELATION_TYPES\.map\(/);
	});

	it('leaves Enter and the arrows to an input method while it composes', () => {
		const enterStart = editor.indexOf('const addOnEnter');
		const enterEnd = editor.indexOf('addDraft();', enterStart);
		const addOnEnter = editor.slice(enterStart, enterEnd);
		assert.match(addOnEnter, /if \(event\.nativeEvent\.isComposing\) return;\s*event\.preventDefault\(\);/);
		const keyDown = picker.slice(picker.indexOf('const handleKeyDown'));
		const firstCheck = keyDown.indexOf('if (event.nativeEvent.isComposing) return;');
		const firstKey = keyDown.indexOf("if (event.key === 'ArrowDown')");
		assert.ok(firstCheck > 0 && firstCheck < firstKey, 'the picker checks composition before any key');
	});

	it('never lets Enter submit the form around it', () => {
		assert.match(editor, /if \(event\.key !== 'Enter'\) return;[\s\S]{0,200}?event\.preventDefault\(\);/);
		assert.match(picker, /if \(event\.key === 'Enter'\) \{\s*event\.preventDefault\(\);/);
		const buttons = editor.match(/<button\s+type="button"/g) ?? [];
		assert.equal(buttons.length, 2, 'remove and add are plain buttons');
	});

	it('adds the picked item on Enter, like the name and website fields', () => {
		assert.match(picker, /if \(open && activeOption\) \{\s*pick\(activeOption\);\s*return;\s*\}/);
		assert.match(picker, /if \(!open\) \{\s*onCommit\?\.\(\);\s*\}/);
		assert.match(editor, /onCommit=\{addDraft\}/);
	});

	it('marks the field at fault: the website for a website error, the name for any other', () => {
		assert.match(editor, /const urlInvalid = error === 'ERROR_INVALID_URL';/);
		assert.match(editor, /const nameInvalid = error !== null && !urlInvalid;/);
		assert.match(editor, /aria-invalid=\{nameInvalid \|\| undefined\}\s*aria-describedby=\{nameDescribedBy\}/);
		assert.match(editor, /aria-invalid=\{urlInvalid \|\| undefined\}\s*aria-describedby=\{urlDescribedBy\}/);
	});

	it('keeps the item highlighted with the arrows in view', () => {
		assert.match(picker, /useEffect\(\(\) => \{\s*if \(!activeDescendant\) return;/);
		assert.match(picker, /option\?\.scrollIntoView\(\{ block: 'nearest' \}\);\s*\}, \[activeDescendant\]\);/);
	});

	it('names the target switch and says which side is on', () => {
		assert.match(editor, /<span id=\{ids\.targetLabel\} className=\{FORM_FIELD_CLASSES\.label\}>/);
		assert.match(editor, /<SegmentedToggle\s+labelledBy=\{ids\.targetLabel\}/);
		const toggle = read('components/ui/segmented-toggle.tsx');
		assert.match(toggle, /role="group"\s+aria-labelledby=\{labelledBy\}/);
		assert.match(toggle, /onChange\(false\)\}\s+disabled=\{disabled\}\s+aria-pressed=\{!value\}/);
		assert.match(toggle, /onChange\(true\)\}\s+disabled=\{disabled\}\s+aria-pressed=\{value\}/);
	});

	it('slides the switch indicator under the pressed side on a right-to-left page too', () => {
		const toggle = read('components/ui/segmented-toggle.tsx');
		assert.match(toggle, /let indicatorOffset = 'start-\[0\.125rem\]';/);
		assert.match(toggle, /if \(value\) \{\s*indicatorOffset = 'start-\[calc\(50%\+0\.125rem\)\]';\s*\}/);
		assert.doesNotMatch(toggle, /'left-\[/);
	});

	it('names every remove button after the relation it removes', () => {
		assert.match(editor, /aria-label=\{t\('REMOVE', \{ name \}\)\}/);
	});

	it('keeps an outside product being typed when the list of items comes back', () => {
		assert.match(editor, /updateDraft\(\{ \.\.\.change, target: 'outside' \}\)/);
		assert.match(editor, /onChange=\{\(event\) => updateOutsideDraft\(\{ name: event\.target\.value \}\)\}/);
		assert.match(editor, /onChange=\{\(event\) => updateOutsideDraft\(\{ url: event\.target\.value \}\)\}/);
	});

	it('shows the kept and unreadable notices and leaves an unreadable value alone', () => {
		assert.match(editor, /if \(unreadable\) \{\s*return \(/);
		assert.match(editor, /const keptCount = kept\.length;/);
		assert.match(editor, /t\('KEPT', \{ count: keptCount \}\)/);
		const step = read('components/admin/items/form-steps/classification-step.tsx');
		assert.match(step, /kept=\{storedRelations\?\.kept\}/);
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

	it('names an item by its exact slug before one that differs only in case, as the server finds it', () => {
		const readName = createRelationNameReader([
			{ slug: 'Relaybox', name: 'Relaybox Cloud' },
			{ slug: 'relaybox', name: 'Relaybox Classic' },
			{ slug: 'RELAYBOX', name: 'Relaybox Archive' }
		]);
		assert.equal(readName({ type: 'alternative_to', item: 'relaybox' }), 'Relaybox Classic');
		assert.equal(readName({ type: 'alternative_to', item: 'Relaybox' }), 'Relaybox Cloud');
		assert.equal(readName({ type: 'alternative_to', item: 'RelayBox' }), 'Relaybox Cloud');
	});
});

describe('relation item picker', () => {
	const options = [
		{ slug: 'taskmill', name: 'Taskmill' },
		{ slug: 'taskmill-cloud', name: 'taskmill' },
		{ slug: 'relaybox', name: 'Relaybox' }
	];

	it('finds an item by its name or its slug', () => {
		assert.equal(optionMatches(options[2], 'relay'), true);
		assert.equal(optionMatches(options[1], 'cloud'), true);
		assert.equal(optionMatches(options[2], 'cloud'), false);
	});

	it('shows the slug of the items that share a name', () => {
		assert.deepEqual([...sharedOptionNames(options)], ['taskmill']);
		const picker = read('components/item-relations-editor/relation-item-picker.tsx');
		assert.match(picker, /options\.filter\(\(option\) => optionMatches\(option, needle\)\)/);
		assert.match(picker, /sharedNames\.has\(option\.name\.toLowerCase\(\)\) && \(\s*<span[^>]*>\{option\.slug\}<\/span>/);
	});
});

describe('itemRelationsEditor strings', () => {
	const english = messages('en').itemRelationsEditor;
	const used = [
		read('components/item-relations-editor/item-relations-editor.tsx'),
		read('components/item-relations-editor/relation-item-picker.tsx'),
		read('components/directory/details-form/components/relations-fields.tsx')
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
