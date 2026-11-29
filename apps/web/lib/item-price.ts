/**
 * An item's price, as the data repository states it (spec 064).
 *
 * `price` in an item's YAML is display text, written as its seller writes it
 * ("$24.00", "From €9 a month", "Price on request"): the directory shows it, it
 * never computes with it, and it carries no currency of its own. A directory
 * with no `price` in its items renders exactly as before.
 *
 * Only a string or a finite number is a price (an unquoted `price: 24` parses
 * as a number). Whitespace is collapsed, an empty value is no price, and a
 * value longer than {@link ITEM_PRICE_MAX_LENGTH} characters is cut with an
 * ellipsis, so a wrong field cannot stretch a card.
 */
export const ITEM_PRICE_MAX_LENGTH = 40;

/**
 * The price with whitespace collapsed and no length cut, or `null` when the
 * value is no price. The card puts it in its `title`, so a hover shows the
 * whole text where the card shows it cut.
 */
export function itemPriceFullText(value: unknown): string | null {
	let text: string;
	if (typeof value === 'string') {
		text = value;
	} else if (typeof value === 'number' && Number.isFinite(value)) {
		text = String(value);
	} else {
		return null;
	}
	text = text.replace(/\s+/g, ' ').trim();
	return text || null;
}

export function itemPriceText(value: unknown): string | null {
	const text = itemPriceFullText(value);
	if (!text) return null;
	const chars = Array.from(text);
	return chars.length > ITEM_PRICE_MAX_LENGTH
		? `${chars
				.slice(0, ITEM_PRICE_MAX_LENGTH - 1)
				.join('')
				.trimEnd()}…`
		: text;
}
