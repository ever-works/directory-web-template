import type { ItemData } from '@/lib/content';
import type { ItemEngagementMetrics } from '@/lib/db/queries/engagement.queries';
import { itemDateMs } from '@/lib/item-updated-at';

/**
 * The "Popularity" order (Spec 020): featured items first, then new items and the ones people use,
 * mixed. The server's listings and the grids sorted in the browser both order by this module, so
 * a list keeps its order when the browser takes over.
 *
 * Each item has a place by date (newest first) and a place by activity (most active first), and
 * the two are added up as `1 / (PLACE_OFFSET + place)` (reciprocal rank fusion). Places work the
 * same on a site with ten views and on one with a million, and where most items share one date:
 * adding raw counts to an age let the counts bury every new item on a busy site, and changed
 * nothing on a quiet one. Without any activity the order is the date order.
 *
 * Among the featured items the admin's "Display Order" goes first, and this decides the rest.
 */

/** What people did with an item. The counts may be fractions: the server lets old activity fade. */
export type ItemSignals = {
	views: number;
	/** Upvotes less downvotes. */
	votes: number;
	favorites: number;
	/** Comments, each weighted by its rating: see `commentWeight`. */
	comments: number;
};

/**
 * How fast a place loses weight: the first place is worth twice the place `PLACE_OFFSET + 2`.
 * About one page of cards, so the most active items reach the first page next to the newest.
 */
const PLACE_OFFSET = 10;

/** Below this average, views are compared with it instead: on a new site one view proves little. */
const MIN_AVERAGE_VIEWS = 10;

/** Views are anonymous, so they count half as much as what a signed-in person did. */
const VIEW_WEIGHT = 0.5;

/** A comment counts by its stars: five 1, one 0, and half for one without a rating (0). */
export function commentWeight(rating: number): number {
	return rating > 0 ? (rating - 1) / 4 : 0.5;
}

const doublings = (count: number) => Math.log2(1 + Math.max(count, 0));

/**
 * The activity of each item as one number, 0 for none. Every doubling adds the same amount, so a
 * count in the thousands does not drown the rest. Views are measured against the average of the
 * viewed items: crawlers open every page of a catalogue, which says nothing about one item.
 */
export function activityScores(signals: Iterable<readonly [string, ItemSignals]>): Map<string, number> {
	const entries = [...signals];
	const viewed = entries.filter(([, signal]) => signal.views > 0);
	const totalViews = viewed.reduce((sum, [, signal]) => sum + signal.views, 0);
	const averageViews = Math.max(MIN_AVERAGE_VIEWS, viewed.length > 0 ? totalViews / viewed.length : 0);

	return new Map(
		entries.map(([slug, { views, votes, favorites, comments }]) => [
			slug,
			VIEW_WEIGHT * doublings(views / averageViews) +
				doublings(votes) +
				doublings(favorites) +
				doublings(comments)
		])
	);
}

/** An item as the grids hold it: the counts its card shows are attached in the browser. */
type RankableItem = ItemData & { engagement?: ItemEngagementMetrics };

export type PopularityPlace<T> = {
	item: T;
	/** Higher comes first, within the featured items of one "Display Order" and within the rest. */
	score: number;
	activity: number;
	/** 1 for the newest. Items with the same date share a place. */
	datePlace: number;
	/** 1 for the most active. Items with the same activity share a place. */
	activityPlace: number;
};

/** The place of each value, 1 for the highest. Equal values share a place. */
function placesOf(values: number[]): number[] {
	const order = values.map((_, index) => index).sort((a, b) => values[b] - values[a]);
	const places = new Array<number>(values.length);
	order.forEach((index, position) => {
		const previous = order[position - 1];
		places[index] = position > 0 && values[previous] === values[index] ? places[previous] : position + 1;
	});
	return places;
}

function rankGroup<T extends RankableItem>(items: T[], activityOf: (item: T) => number): PopularityPlace<T>[] {
	const dates = items.map((item) => itemDateMs(item.updatedAt));
	const activities = items.map(activityOf);
	const datePlaces = placesOf(dates);
	const activityPlaces = placesOf(activities);

	return items
		.map((item, index) => {
			const activity = activities[index];
			// A single view is no proof of interest, so the place by activity counts in full only
			// with enough of it: half at 1 (one vote), three quarters at 3.
			const proof = activity / (activity + 1);
			return {
				item,
				score: 1 / (PLACE_OFFSET + datePlaces[index]) + proof / (PLACE_OFFSET + activityPlaces[index]),
				activity,
				datePlace: datePlaces[index],
				activityPlace: activityPlaces[index]
			};
		})
		.sort((a, b) => b.score - a.score || a.datePlace - b.datePlace);
}

/** The "Display Order" an admin gave a featured item. One only its file features comes after those. */
const displayOrderOf = (item: RankableItem) => item.featuredOrder ?? Number.MAX_SAFE_INTEGER;

/**
 * `items` in the "Popularity" order, with the places behind it. The activity is the server's
 * (`item.popularityActivity`, see `withActivity`), else it comes from the counts the browser loaded for the
 * cards, else there is none. Items that tie keep the order they came in.
 */
export function rankByPopularity<T extends RankableItem>(items: T[]): PopularityPlace<T>[] {
	const fromCounts = activityScores(
		items.flatMap((item) => {
			if (item.popularityActivity !== undefined || !item.engagement) return [];
			const { views, votes, favorites, comments, avgRating } = item.engagement;
			return [[item.slug, { views, votes, favorites, comments: comments * commentWeight(avgRating) }] as const];
		})
	);
	const activityOf = (item: T) => item.popularityActivity ?? fromCounts.get(item.slug) ?? 0;

	return [
		...rankGroup(
			items.filter((item) => item.featured),
			activityOf
		).sort((a, b) => displayOrderOf(a.item) - displayOrderOf(b.item)),
		...rankGroup(
			items.filter((item) => !item.featured),
			activityOf
		)
	];
}

export function sortByPopularity<T extends RankableItem>(items: T[]): T[] {
	return rankByPopularity(items).map(({ item }) => item);
}

/**
 * The items with their activity, 0 for an item `activity` does not list. Without `activity` (no
 * database, or the counts could not be read) they stay as they are.
 */
export function attachActivity<T extends ItemData>(items: T[], activity: Record<string, number> | undefined): T[] {
	if (!activity) return items;
	// Own entries only: `constructor` is a valid slug, and every object inherits one.
	return items.map((item) => ({
		...item,
		popularityActivity: Object.hasOwn(activity, item.slug) ? activity[item.slug] : 0
	}));
}

/**
 * The part of `activity` that belongs to `items`, for a page that sends it to the browser. The whole
 * map also names items that are hidden or deleted by now, as their votes and views are kept.
 */
export function activityOfItems(
	items: Pick<ItemData, 'slug'>[],
	activity: Record<string, number> | undefined
): Record<string, number> | undefined {
	if (!activity) return undefined;
	return Object.fromEntries(
		items.filter(({ slug }) => Object.hasOwn(activity, slug)).map(({ slug }) => [slug, activity[slug]])
	);
}
