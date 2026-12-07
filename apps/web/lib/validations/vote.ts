export type VoteDirection = 'up' | 'down';

export type VoteInputResult = { ok: true; value: VoteDirection } | { ok: false; error: string };

/** The 400 message for a body that does not carry a usable vote type. */
export const INVALID_VOTE_TYPE_ERROR = "Invalid vote type. Must be 'up' or 'down'";

/**
 * Validates the parsed JSON body of `POST /api/items/[slug]/votes`.
 *
 * Only `{ "type": "up" | "down" }` is accepted. Any other body (`null`, an array, a number, a missing
 * or unknown `type`) is a client error, where destructuring `null` used to surface as a 500.
 * Returns the vote direction, or the message for a 400 response.
 */
export function validateVoteInput(body: unknown): VoteInputResult {
	if (typeof body !== 'object' || body === null || Array.isArray(body)) {
		return { ok: false, error: INVALID_VOTE_TYPE_ERROR };
	}
	const type = (body as Record<string, unknown>).type;
	if (type !== 'up' && type !== 'down') {
		return { ok: false, error: INVALID_VOTE_TYPE_ERROR };
	}
	return { ok: true, value: type };
}
