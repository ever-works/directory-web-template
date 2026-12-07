import {
	ReportContentType,
	ReportReason,
	type ReportContentTypeValues,
	type ReportReasonValues
} from '@/lib/db/schema';
import { MAX_ITEM_SLUG_LENGTH } from '@/lib/item-slug';

/**
 * Longest content id (item slug or comment id) the reports API stores, in characters after trimming.
 * The item page serves every slug up to {@link MAX_ITEM_SLUG_LENGTH}, and its Report button sends that
 * slug, so a lower cap would refuse reports on items people can open.
 */
export const REPORT_CONTENT_ID_MAX_LENGTH = MAX_ITEM_SLUG_LENGTH;
/** Longest free-text detail the reports API stores, in characters after trimming. */
export const REPORT_DETAILS_MAX_LENGTH = 2000;

const VALID_CONTENT_TYPES: string[] = Object.values(ReportContentType);
const VALID_REASONS: string[] = Object.values(ReportReason);

export interface ReportInput {
	contentType: ReportContentTypeValues;
	/** Trimmed, 1 to {@link REPORT_CONTENT_ID_MAX_LENGTH} characters. */
	contentId: string;
	reason: ReportReasonValues;
	/** Trimmed, at most {@link REPORT_DETAILS_MAX_LENGTH} characters; left out when absent, not a string or blank. */
	details?: string;
}

export type ReportInputResult = { ok: true; value: ReportInput } | { ok: false; error: string };

/**
 * Validates the parsed JSON body of `POST /api/reports`.
 *
 * Any body that is not an object (`null`, an array, a number) is a client error, where destructuring
 * `null` used to surface as a 500. `contentId` and `details` are trimmed and bounded, and may not
 * hold U+0000, which Postgres `text` refuses (the insert failed with a 500). A `details` value that
 * is not a string is ignored, as before. Returns the cleaned values, or the message for a 400.
 */
export function validateReportInput(body: unknown): ReportInputResult {
	if (typeof body !== 'object' || body === null || Array.isArray(body)) {
		return { ok: false, error: 'Request body must be a JSON object' };
	}
	const { contentType, contentId, reason, details } = body as Record<string, unknown>;

	if (typeof contentType !== 'string' || !VALID_CONTENT_TYPES.includes(contentType)) {
		return { ok: false, error: `Invalid content type. Must be one of: ${VALID_CONTENT_TYPES.join(', ')}` };
	}

	if (typeof contentId !== 'string' || !contentId.trim()) {
		return { ok: false, error: 'Content ID is required' };
	}
	const trimmedId = contentId.trim();
	if (trimmedId.length > REPORT_CONTENT_ID_MAX_LENGTH) {
		return { ok: false, error: `Content ID must be at most ${REPORT_CONTENT_ID_MAX_LENGTH} characters` };
	}
	if (trimmedId.includes('\u0000')) {
		return { ok: false, error: 'Content ID must not contain NUL characters' };
	}

	if (typeof reason !== 'string' || !VALID_REASONS.includes(reason)) {
		return { ok: false, error: `Invalid reason. Must be one of: ${VALID_REASONS.join(', ')}` };
	}

	const value: ReportInput = {
		contentType: contentType as ReportContentTypeValues,
		contentId: trimmedId,
		reason: reason as ReportReasonValues
	};

	if (typeof details === 'string') {
		const trimmedDetails = details.trim();
		if (trimmedDetails.length > REPORT_DETAILS_MAX_LENGTH) {
			return { ok: false, error: `Details must be at most ${REPORT_DETAILS_MAX_LENGTH} characters` };
		}
		if (trimmedDetails.includes('\u0000')) {
			return { ok: false, error: 'Details must not contain NUL characters' };
		}
		if (trimmedDetails) value.details = trimmedDetails;
	}

	return { ok: true, value };
}
