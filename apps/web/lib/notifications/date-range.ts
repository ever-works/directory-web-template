/**
 * Spec 027 — the `dateFrom` / `dateTo` filter of the notification lists
 * (`GET /api/client/notifications` and `GET /api/admin/notifications`).
 *
 * The filter UI sends the value of an `<input type="date">`, a calendar day such as `2026-11-30`.
 * `new Date('2026-11-30')` is the first instant of that day (00:00 UTC), so `createdAt <= dateTo`
 * left out everything created on the To day after midnight, and an unparsable value became an
 * Invalid Date that threw when the query was sent, so the route answered 500 (T-3049).
 *
 * A day is a UTC day. `dateFrom` starts at its first instant; `dateTo` takes in the whole day, as an
 * exclusive bound at the first instant of the next UTC day. A full ISO 8601 date-time (with `Z` or
 * an offset) is an instant, and `dateTo` takes it in: the bound is 1 ms later, the precision a
 * client can send. Days and instants must fall in years 0001-9999 (UTC), the range the database
 * reads. An empty value sets no bound. Anything else is refused, so the route answers 400.
 */

const DAY_MS = 24 * 60 * 60 * 1000;
const DATE_ONLY = /^\d{4}-\d{2}-\d{2}$/;
const DATE_TIME = /^(\d{4}-\d{2}-\d{2})T\d{2}:\d{2}(?::\d{2}(?:\.\d{1,9})?)?(?:Z|[+-]\d{2}:?\d{2})$/;
const ACCEPTED = 'YYYY-MM-DD or an ISO 8601 date-time with a time zone, such as 2026-11-30T15:00:00Z';

export type NotificationDateRange =
	| { ok: true; from: Date | null; toExclusive: Date | null }
	| { ok: false; error: string };

interface Bound {
	kind: 'day' | 'instant';
	at: Date;
}

/** A real calendar day from year 0001 to 9999 (`Date` rolls 2026-02-30 over to March 2). */
function isCalendarDay(day: string): boolean {
	if (day.startsWith('0000')) return false;
	const start = new Date(`${day}T00:00:00.000Z`);
	return !Number.isNaN(start.getTime()) && start.toISOString().slice(0, 10) === day;
}

/** `null` when the value is absent or empty, `undefined` when it is not a valid date. */
function parseBound(raw: string | null | undefined): Bound | null | undefined {
	const value = raw?.trim() ?? '';
	if (!value) return null;
	if (DATE_ONLY.test(value)) {
		return isCalendarDay(value) ? { kind: 'day', at: new Date(`${value}T00:00:00.000Z`) } : undefined;
	}
	const dateTime = DATE_TIME.exec(value);
	if (!dateTime || !isCalendarDay(dateTime[1])) return undefined;
	const at = new Date(value);
	if (Number.isNaN(at.getTime())) return undefined;
	// An offset can move a time on 0001-01-01 or 9999-12-31 into year 0 or 10000 in UTC, which the
	// database refuses (the route would answer 500), so the instant itself must be in 0001-9999.
	const year = at.getUTCFullYear();
	return year >= 1 && year <= 9999 ? { kind: 'instant', at } : undefined;
}

/**
 * Reads the `dateFrom` / `dateTo` query values of a notification list. The route filters with
 * `createdAt >= from` and `createdAt < toExclusive`; a `null` bound means no filter on that side.
 */
export function parseNotificationDateRange(
	dateFrom: string | null | undefined,
	dateTo: string | null | undefined
): NotificationDateRange {
	const from = parseBound(dateFrom);
	if (from === undefined) return { ok: false, error: `Invalid dateFrom: use ${ACCEPTED}` };
	const to = parseBound(dateTo);
	if (to === undefined) return { ok: false, error: `Invalid dateTo: use ${ACCEPTED}` };

	const end = to ? new Date(to.at.getTime() + (to.kind === 'day' ? DAY_MS : 1)) : null;
	return {
		ok: true,
		from: from?.at ?? null,
		// Past 9999-12-31 nothing is excluded, and the database would not read a five-digit year.
		toExclusive: end && end.getUTCFullYear() <= 9999 ? end : null
	};
}
