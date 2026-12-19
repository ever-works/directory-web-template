import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import {
	claimSearchFocus,
	createSearchFocusHandoff,
	releaseSearchFocus,
	type HandoffInput
} from '../search-focus-handoff';

/**
 * Run with: `pnpm --filter @ever-works/web test:unit`
 *
 * `/` is served by the cached listing (`discover/1/cached`, Spec 061) and `/?q=…` by
 * `discover/1`, so the first search edit's URL write replaced the whole listing: the search box
 * lost the focus to `<body>` and the next keystrokes went nowhere. The filter state now lives in
 * `discover/[page]/layout.tsx`, and a search box replaced in the same commit hands its focus and
 * caret to the new one. The components import Next.js, so the wiring guards read the sources.
 */

const body = { tagName: 'BODY' } as unknown as Element;

function fakeDocument(activeElement: Element | null = body) {
	return { activeElement, body: body as HTMLElement };
}

type FakeInput = HandoffInput & { focused: number; selection: unknown[] | null };

function fakeInput(doc: ReturnType<typeof fakeDocument>, options: { value?: string; visible?: boolean } = {}) {
	const input: FakeInput = {
		ownerDocument: doc,
		value: options.value ?? 'tes',
		selectionStart: 3,
		selectionEnd: 3,
		selectionDirection: 'none',
		focused: 0,
		selection: null,
		focus() {
			input.focused += 1;
			doc.activeElement = input as unknown as Element;
		},
		setSelectionRange(...args: unknown[]) {
			input.selection = args;
		},
		getClientRects() {
			return { length: options.visible === false ? 0 : 1 } as DOMRectList;
		}
	};
	return input;
}

/** A `schedule` that runs its callbacks only when `flush` is called (the end of the task). */
function manualMicrotasks() {
	const queue: Array<() => void> = [];
	return {
		schedule: (callback: () => void) => queue.push(callback),
		flush: () => queue.splice(0).forEach((cb) => cb())
	};
}

describe('search focus handoff', () => {
	it('the box that replaces a focused box in the same commit takes its focus and caret', () => {
		const doc = fakeDocument();
		const handoff = createSearchFocusHandoff();
		const old = fakeInput(doc);
		doc.activeElement = old as unknown as Element;
		old.selectionStart = 1;
		old.selectionEnd = 2;
		old.selectionDirection = 'backward';
		const tasks = manualMicrotasks();

		releaseSearchFocus(handoff, old, tasks.schedule);
		// React removes the old element: the focus falls back to <body>.
		doc.activeElement = body;
		const replacement = fakeInput(doc);
		assert.equal(claimSearchFocus(handoff, replacement), true);
		tasks.flush();

		assert.equal(replacement.focused, 1);
		assert.equal(doc.activeElement, replacement);
		assert.deepEqual(replacement.selection, [1, 2, 'backward']);
		assert.equal(handoff.pending, null);
	});

	it('a box that did not have the focus hands nothing over', () => {
		const doc = fakeDocument();
		const handoff = createSearchFocusHandoff();
		releaseSearchFocus(handoff, fakeInput(doc), manualMicrotasks().schedule);
		const replacement = fakeInput(doc);
		assert.equal(claimSearchFocus(handoff, replacement), false);
		assert.equal(replacement.focused, 0);
	});

	it('a release nobody claims in the same task is dropped', () => {
		const doc = fakeDocument();
		const handoff = createSearchFocusHandoff();
		const old = fakeInput(doc);
		doc.activeElement = old as unknown as Element;
		const tasks = manualMicrotasks();
		releaseSearchFocus(handoff, old, tasks.schedule);
		tasks.flush();
		doc.activeElement = body;
		const later = fakeInput(doc);
		assert.equal(claimSearchFocus(handoff, later), false);
		assert.equal(later.focused, 0);
	});

	it('a hidden box (another breakpoint) leaves the focus to the shown one', () => {
		const doc = fakeDocument();
		const handoff = createSearchFocusHandoff();
		const old = fakeInput(doc);
		doc.activeElement = old as unknown as Element;
		releaseSearchFocus(handoff, old, manualMicrotasks().schedule);
		doc.activeElement = body;
		const hidden = fakeInput(doc, { visible: false });
		const shown = fakeInput(doc);
		assert.equal(claimSearchFocus(handoff, hidden), false);
		assert.equal(claimSearchFocus(handoff, shown), true);
		assert.equal(hidden.focused, 0);
		assert.equal(shown.focused, 1);
	});

	it('only one box takes the focus, and not from an element that has it', () => {
		const doc = fakeDocument();
		const handoff = createSearchFocusHandoff();
		const old = fakeInput(doc);
		doc.activeElement = old as unknown as Element;
		releaseSearchFocus(handoff, old, manualMicrotasks().schedule);
		const other = { tagName: 'BUTTON' } as unknown as Element;
		doc.activeElement = other;
		const replacement = fakeInput(doc);
		assert.equal(claimSearchFocus(handoff, replacement), false);
		doc.activeElement = body;
		assert.equal(claimSearchFocus(handoff, replacement), true);
		assert.equal(claimSearchFocus(handoff, fakeInput(doc)), false);
	});

	it('the caret is kept inside a shorter value', () => {
		const doc = fakeDocument();
		const handoff = createSearchFocusHandoff();
		const old = fakeInput(doc, { value: 'test' });
		doc.activeElement = old as unknown as Element;
		old.selectionStart = 4;
		old.selectionEnd = 4;
		releaseSearchFocus(handoff, old, manualMicrotasks().schedule);
		doc.activeElement = body;
		const replacement = fakeInput(doc, { value: 'te' });
		claimSearchFocus(handoff, replacement);
		assert.deepEqual(replacement.selection, [2, 2, 'none']);
	});
});

const read = (relative: string) =>
	readFileSync(join(__dirname, '../../..', relative), 'utf8')
		.replace(/\/\*[\s\S]*?\*\//g, '')
		.replace(/(^|[^:])\/\/[^\n]*/g, '$1')
		.replace(/\s+/g, ' ');

describe('search focus handoff wiring', () => {
	it('the discover layout holds the filter scope that both twins render inside', () => {
		assert.ok(
			read('app/[locale]/(listing)/discover/[page]/layout.tsx').includes(
				'return <ListingFilterScope>{children}</ListingFilterScope>;'
			)
		);
		// The cached twin renders the dynamic page component, so both pass the flag.
		assert.ok(read('app/[locale]/(listing)/discover/[page]/cached/page.tsx').includes('return DiscoverListing({'));
		assert.ok(read('app/[locale]/(listing)/discover/[page]/page.tsx').includes('filterScopeInLayout />'));
		const listing = read('app/[locale]/(listing)/listing.tsx');
		assert.ok(listing.includes('if (props.filterScopeInLayout) { return listing; }'));
		assert.ok(listing.includes('<ListingFilterScope key={filterProviderKey}'));
		assert.doesNotMatch(listing, /<FilterProvider|<FilterURLParser/);
		const scope = read('app/[locale]/(listing)/listing-filter-scope.tsx');
		assert.ok(scope.includes('<FilterURLParser /> {children}'));
	});

	it('the layout reads nothing per request, so the cached twin stays cacheable', () => {
		const layout = read('app/[locale]/(listing)/discover/[page]/layout.tsx');
		assert.doesNotMatch(layout, /searchParams|headers\(|cookies\(|getLocale|force-dynamic/);
	});

	it('every filter scope gets its own handoff, and the search box releases and claims it in a layout effect', () => {
		const context = read('components/filters/context/filter-context.tsx');
		assert.ok(context.includes('const [searchFocusHandoff] = useState(createSearchFocusHandoff);'));
		assert.ok(context.includes('<SearchFocusHandoffContext.Provider value={searchFocusHandoff}>'));
		const input = read('components/ui/search-input.tsx');
		assert.ok(
			input.includes(
				'useLayoutEffect(() => { const input = inputRef.current; if (!input || !focusHandoff) return; claimSearchFocus(focusHandoff, input); return () => releaseSearchFocus(focusHandoff, input); }, [focusHandoff]);'
			)
		);
		assert.ok(input.includes('ref={inputRef}'));
	});
});

describe('the kept filter scope follows the URL', () => {
	it('the filter setters compute the new value before the URL write reads it', () => {
		const state = read('components/filters/hooks/use-filter-state.ts');
		assert.ok(
			state.includes("const computedTags = typeof tags === 'function' ? tags(selectedTagsRef.current) : tags;")
		);
		assert.ok(
			state.includes(
				"const computedCategories = typeof categories === 'function' ? categories(selectedCategoriesRef.current) : categories;"
			)
		);
		assert.ok(state.includes('(next as (p: SortOption) => SortOption)(sortByRef.current) : next;'));
		// A state updater runs at React's next render, after `syncFilterURL` read the ref.
		assert.doesNotMatch(state, /set(SelectedTags|SelectedCategories|SortBy)Internal\(\(?prev/);
	});

	it('a URL without sort= restores the configured default without a write of its own', () => {
		const state = read('components/filters/hooks/use-filter-state.ts');
		// Nothing to restore when the sort already is the default. The replacing write carries
		// the default, which `buildFilterSearch` leaves out of the URL like every write does.
		assert.ok(
			state.includes(
				'(rewritePending = false) => { if (sortByRef.current === defaultSortBy) return; sortByRef.current = defaultSortBy; setSortByInternal(defaultSortBy); if (rewritePending) { syncFilterURL({ tags: selectedTagsRef.current, categories: selectedCategoriesRef.current, ...getExtraFilterStateFields(), }); }'
			)
		);
		assert.ok(!state.includes('delete fields.sort'), 'one rule for the sort in the URL, not a second one here');
		assert.ok(state.includes('setSortByInternal(defaultSortBy); sortByRef.current = defaultSortBy;'));
		const parser = read('components/filters/filter-url-parser.tsx');
		assert.doesNotMatch(parser, /setSortBy\(SORT_OPTIONS\.POPULARITY\)/);
		// A tag or search cleared on the same URL change scheduled a write with the old sort:
		// the restore replaces it. Every writing setter in the parse marks it.
		assert.ok(parser.includes('restoreDefaultSort(wroteURL);'));
		for (const setter of [
			'setSelectedTags(urlTags);',
			'setSelectedCategories(urlCategories);',
			'setNearMe({ latitude: lat, longitude: lng, radius });',
			'setLocationCity(cityParam);',
			'setLocationCountry(countryParam);',
			'clearLocationFilter();',
			'setSearchTerm(trimmedQuery);',
			"setSearchTerm('');"
		]) {
			assert.ok(parser.includes(`${setter} wroteURL = true;`), setter);
		}
		assert.ok(parser.includes('let wroteURL = editedAnySinceSkip;'));
		assert.ok(parser.indexOf('let wroteURL = editedAnySinceSkip;') < parser.indexOf('setSelectedTags(urlTags);'));
		assert.ok(parser.indexOf("setSearchTerm('');") < parser.indexOf('restoreDefaultSort(wroteURL);'));
	});

	it('a location pick keeps the sort: every setter write carries the other filters from the refs', () => {
		const state = read('components/filters/hooks/use-filter-state.ts');
		// Every write carries the sort from the ref; `buildFilterSearch` leaves the listing's
		// default out of the URL (the one sort rule, see filter-url-writes.spec.ts).
		assert.ok(state.includes('if (searchTermRef.current) fields.q = searchTermRef.current; fields.sort = sortByRef.current;'));
		assert.doesNotMatch(state, /SORT_OPTIONS\.POPULARITY/);
		// The location helper sets the ref the fields read, then writes them all: on
		// `/?sort=name-desc`, picking a city wrote `/?city=x` and the listing lost its sort.
		assert.ok(
			state.includes(
				'locationFilterRef.current = newFilter; syncFilterURL({ tags: selectedTagsRef.current, categories: selectedCategoriesRef.current, ...getExtraFilterStateFields(), }); }, [syncFilterURL, getExtraFilterStateFields]);'
			)
		);
		// Every location setter writes through that helper.
		for (const setter of [
			'setNearMe',
			'setLocationRadius',
			'setLocationCity',
			'setLocationCountry',
			'clearLocationFilter'
		]) {
			const start = state.indexOf(`const ${setter} = useCallback(`);
			assert.ok(start > 0, setter);
			const body = state.slice(start, state.indexOf('}, [updateLocationFilter]);', start));
			assert.ok(body.includes('updateLocationFilter('), setter);
			assert.ok(!body.includes('syncFilterURL('), setter);
		}
		// No write builds its own field list: each one spreads the shared fields.
		const writes = state.split('syncFilterURL({').slice(1);
		assert.ok(writes.length >= 6);
		for (const write of writes) {
			const payload = write.slice(0, write.indexOf('});'));
			assert.match(payload, /\.\.\.getExtraFilterStateFields\(\),/, payload);
		}
		// The parser's sort block still runs after the location block, so a sort restore
		// replaces the write a location setter scheduled with the old sort.
		const parser = read('components/filters/filter-url-parser.tsx');
		assert.ok(
			parser.indexOf('clearLocationFilter(); wroteURL = true;') < parser.indexOf('restoreDefaultSort(wroteURL);')
		);
	});

	it('a URL that lands while the previous one is applied is parsed afterwards, not dropped', () => {
		const parser = read('components/filters/filter-url-parser.tsx');
		assert.ok(parser.includes('if (isUpdatingRef.current && !replaying) { skippedUrlRef.current = currentUrl;'));
		assert.ok(parser.includes('if (skippedUrlRef.current) setReplayTick((tick) => tick + 1);'));
		assert.ok(parser.includes('}, [pathname, searchParams, replayTick]);'));
		// `acceptURLChange` consumes the writes on their way: a replay must not ask it again.
		assert.ok(parser.includes('if (!replaying && !acceptURLChange(searchParams.toString())) {'));
	});

	it('a replay leaves alone every filter the user changed after the skipped URL landed', () => {
		const parser = read('components/filters/filter-url-parser.tsx');
		assert.ok(
			parser.includes(
				'if (isUpdatingRef.current && !replaying) { skippedUrlRef.current = currentUrl; skippedStateRef.current = filterState; return; }'
			)
		);
		assert.ok(parser.includes('const stateAtSkip = replaying ? skippedStateRef.current : null;'));
		assert.ok(parser.includes("const tagsChanged = !editedSinceSkip('tags') &&"));
		assert.ok(parser.includes("const categoriesChanged = !editedSinceSkip('categories') &&"));
		for (const filter of ['location', 'search', 'sort']) {
			assert.ok(parser.includes(`if (editedSinceSkip('${filter}')) { }`), filter);
		}
		// The user's edit scheduled a write with the old sort: a sort restore replaces it.
		assert.ok(parser.includes('let wroteURL = editedAnySinceSkip;'));
		// An edit brings the replay forward, so its own write is built on the replayed URL; the
		// old "still updating" exit for `/` must not swallow that replay.
		assert.ok(parser.includes('if (wasOnFilteredPage && isUpdatingRef.current && !replaying) {'));
		assert.ok(
			parser.includes(
				'useEffect(() => { if (skippedUrlRef.current) setReplayTick((tick) => tick + 1); }, [selectedTags, selectedCategories, searchTerm, sortBy, locationFilter]);'
			)
		);
	});
});
