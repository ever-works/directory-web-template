/**
 * Hands the listing search box's focus and caret to the search box that replaces it in the
 * same React commit.
 *
 * `/` is served by the cached listing (`discover/1/cached`, Spec 061) and `/?q=…` by the
 * dynamic one (`discover/1`). Those are different route segments, so when the first search
 * edit's URL write lands, everything below `discover/[page]/layout.tsx` remounts, the search
 * box included. The filter state lives in that layout and survives; the box is a new DOM
 * element, and the old one took the focus with it to `<body>`: the next keystrokes were lost.
 *
 * The old box releases (records) its focus and caret while it unmounts, and the new box claims
 * them when it mounts. React runs layout-effect cleanups of a removed subtree before it removes
 * the DOM nodes, and the new subtree's layout effects in the same synchronous commit, so the old
 * box is still the active element when it releases and no keystroke can arrive in between. A
 * release that no box claims in that commit is dropped (microtask), so a box mounted later, on
 * another page or after a layout change, never takes the focus.
 */

/** The caret of a released search box. */
export interface ReleasedCaret {
	start: number | null;
	end: number | null;
	direction: 'forward' | 'backward' | 'none' | null;
}

/** One per filter scope (`FilterProvider`): the release waiting for a claim, if any. */
export interface SearchFocusHandoff {
	pending: ReleasedCaret | null;
}

/** The parts of an `<input>` the handoff reads and writes (a fake one in unit tests). */
export type HandoffInput = Pick<
	HTMLInputElement,
	| 'focus'
	| 'getClientRects'
	| 'selectionDirection'
	| 'selectionEnd'
	| 'selectionStart'
	| 'setSelectionRange'
	| 'value'
> & { ownerDocument: Pick<Document, 'activeElement' | 'body'> };

export function createSearchFocusHandoff(): SearchFocusHandoff {
	return { pending: null };
}

/**
 * Call while the search box unmounts (layout-effect cleanup). Records its caret when it has the
 * focus; the record lasts until the current task's microtasks run.
 */
export function releaseSearchFocus(
	handoff: SearchFocusHandoff,
	input: HandoffInput,
	schedule: (callback: () => void) => void = queueMicrotask
): void {
	if (input.ownerDocument.activeElement !== (input as unknown as Element)) return;
	const caret: ReleasedCaret = {
		start: input.selectionStart,
		end: input.selectionEnd,
		direction: input.selectionDirection
	};
	handoff.pending = caret;
	schedule(() => {
		if (handoff.pending === caret) handoff.pending = null;
	});
}

/**
 * Call when a search box mounts (layout effect). Takes a pending release if this box is shown
 * (a layout can render one box per breakpoint and hide the others) and nothing else took the
 * focus meanwhile. Returns whether it took it.
 */
export function claimSearchFocus(handoff: SearchFocusHandoff, input: HandoffInput): boolean {
	const caret = handoff.pending;
	if (!caret) return false;
	const { activeElement, body } = input.ownerDocument;
	if (activeElement && activeElement !== body) return false;
	if (input.getClientRects().length === 0) return false;
	handoff.pending = null;
	input.focus({ preventScroll: true });
	if (caret.start !== null && caret.end !== null) {
		const length = input.value.length;
		input.setSelectionRange(
			Math.min(caret.start, length),
			Math.min(caret.end, length),
			caret.direction ?? undefined
		);
	}
	return true;
}
